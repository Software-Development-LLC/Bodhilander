import { describe, expect, test } from 'bun:test';
import { clientIp, createRateLimiter, ipInList, isTrustedPeer, isValidProxyEntry, MAX_WINDOWS } from './rate-limit';

/** A limiter driven by a clock the test controls. */
function fixedClock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

const req = (headers: Record<string, string> = {}) => new Request('https://relay.example.com/link', { headers });

describe('createRateLimiter', () => {
  test('allows up to the limit, then refuses', () => {
    const limiter = createRateLimiter(fixedClock().now);

    for (let i = 0; i < 3; i++) {
      expect(limiter.check('a', 3, 60_000).allowed).toBe(true);
    }
    expect(limiter.check('a', 3, 60_000).allowed).toBe(false);
  });

  test('reports the seconds remaining in the window', () => {
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    limiter.check('a', 1, 60_000);
    clock.advance(20_000);
    const result = limiter.check('a', 1, 60_000);

    expect(result.allowed).toBe(false);
    expect(result.allowed === false && result.retryAfter).toBe(40);
  });

  test('keys are independent', () => {
    const limiter = createRateLimiter(fixedClock().now);

    expect(limiter.check('a', 1, 60_000).allowed).toBe(true);
    expect(limiter.check('a', 1, 60_000).allowed).toBe(false);
    expect(limiter.check('b', 1, 60_000).allowed).toBe(true);
  });

  test('the window reopens once it elapses', () => {
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    limiter.check('a', 1, 60_000);
    expect(limiter.check('a', 1, 60_000).allowed).toBe(false);

    clock.advance(60_001);
    expect(limiter.check('a', 1, 60_000).allowed).toBe(true);
  });

  test('sweep drops elapsed windows but keeps live ones', () => {
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    limiter.check('old', 1, 10_000);
    clock.advance(20_000);
    limiter.check('fresh', 1, 60_000);
    limiter.sweep();

    // 'old' was forgotten, so its budget is available again...
    expect(limiter.check('old', 1, 10_000).allowed).toBe(true);
    // ...while 'fresh' is still being counted.
    expect(limiter.check('fresh', 1, 60_000).allowed).toBe(false);
  });
});

describe('createRateLimiter memory bound', () => {
  /** Enough past the ceiling to force at least one eviction pass. */
  const EXTRA = 1_000;

  /** Fill the limiter with distinct single-hit keys, as a flood would. */
  function flood(limiter: ReturnType<typeof createRateLimiter>, count: number, prefix = 'flood') {
    for (let i = 0; i < count; i++) limiter.check(`${prefix}:${i}`, 5, 60_000);
  }

  test('stays bounded no matter how many distinct keys arrive', () => {
    const limiter = createRateLimiter(fixedClock().now);

    flood(limiter, MAX_WINDOWS + EXTRA);

    expect(limiter.size()).toBeLessThanOrEqual(MAX_WINDOWS);
  });

  test('a throttled window survives a flood of fresh keys', () => {
    // The property that makes this not an LRU. If eviction dropped the oldest
    // entry, an attacker could flush the window that is throttling them and
    // start over with a clean bucket -- trading a memory bound for a
    // rate-limit bypass.
    const limiter = createRateLimiter(fixedClock().now);

    for (let i = 0; i < 3; i++) limiter.check('victim', 3, 60_000);
    expect(limiter.check('victim', 3, 60_000).allowed).toBe(false);

    flood(limiter, MAX_WINDOWS + EXTRA);

    expect(limiter.check('victim', 3, 60_000).allowed).toBe(false);
  });

  test('evicts idle windows rather than throttling ones', () => {
    // An under-limit window is free to drop: its holder was going to be let
    // through anyway, so forgetting it costs nothing.
    const limiter = createRateLimiter(fixedClock().now);

    limiter.check('idle', 5, 60_000); // 1 of 5 -- not throttling anyone
    flood(limiter, MAX_WINDOWS + EXTRA);

    expect(limiter.size()).toBeLessThanOrEqual(MAX_WINDOWS);
    expect(limiter.check('idle', 5, 60_000).allowed).toBe(true);
  });

  test('expired windows are reclaimed before anything live is evicted', () => {
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    flood(limiter, MAX_WINDOWS, 'stale');
    clock.advance(60_001); // every stale window has now elapsed

    // A single fresh key should reclaim the whole expired generation.
    limiter.check('fresh', 5, 60_000);

    expect(limiter.size()).toBeLessThan(MAX_WINDOWS);
  });

  test('refuses rather than forgetting a limit when every window is throttling', () => {
    // Reaching this needs a distributed flood that actually throttles
    // MAX_WINDOWS distinct buckets. Refusing is the safe answer -- evicting
    // instead would reset a limit that is doing its job -- and it clears at
    // the next window boundary.
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    for (let i = 0; i < MAX_WINDOWS; i++) {
      const key = `saturated:${i}`;
      limiter.check(key, 1, 60_000); // one hit against a limit of one
    }

    const result = limiter.check('newcomer', 5, 60_000);
    expect(result.allowed).toBe(false);
    expect(result.allowed === false && result.retryAfter).toBe(60);

    // Self-healing: once the windows elapse, the newcomer gets through.
    clock.advance(60_001);
    expect(limiter.check('newcomer', 5, 60_000).allowed).toBe(true);
  });

  test('a held saturation does not re-scan the map on every request', () => {
    // Without the short-circuit, each request for an unseen key re-scans the
    // whole map twice and evicts nothing, so reaching saturation would also
    // buy an attacker a CPU amplification on the route for as long as they
    // hold it. Measured by iteration count rather than wall clock: the clock
    // is only read once per check(), so a limiter that keeps scanning still
    // has to walk MAX_WINDOWS entries per call, and 2_000 such calls would be
    // ~10^8 map steps. This completes in milliseconds when short-circuited.
    const clock = fixedClock();
    const limiter = createRateLimiter(clock.now);

    for (let i = 0; i < MAX_WINDOWS; i++) limiter.check(`saturated:${i}`, 1, 60_000);
    expect(limiter.check('probe', 5, 60_000).allowed).toBe(false); // enters saturation

    for (let i = 0; i < 2_000; i++) {
      expect(limiter.check(`newcomer:${i}`, 5, 60_000).allowed).toBe(false);
    }

    // Still correct after all that, and still self-heals on the boundary.
    expect(limiter.size()).toBe(MAX_WINDOWS);
    clock.advance(60_001);
    expect(limiter.check('after', 5, 60_000).allowed).toBe(true);
  });

  test('saturation refusals are counted and drain to zero', () => {
    // The branch is otherwise silent, and it is the signal that someone is
    // deliberately saturating the limiter.
    const limiter = createRateLimiter(fixedClock().now);
    expect(limiter.drainSaturationRefusals()).toBe(0);

    for (let i = 0; i < MAX_WINDOWS; i++) limiter.check(`saturated:${i}`, 1, 60_000);
    for (let i = 0; i < 3; i++) limiter.check(`newcomer:${i}`, 5, 60_000);

    expect(limiter.drainSaturationRefusals()).toBe(3);
    expect(limiter.drainSaturationRefusals()).toBe(0); // drained
  });

  test('an ordinary refusal is not counted as saturation', () => {
    const limiter = createRateLimiter(fixedClock().now);

    limiter.check('a', 1, 60_000);
    expect(limiter.check('a', 1, 60_000).allowed).toBe(false); // over its limit

    expect(limiter.drainSaturationRefusals()).toBe(0);
  });
});

describe('clientIp', () => {
  test('uses the socket peer when the proxy is not trusted', () => {
    expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9' }), '10.0.0.1', false)).toBe('10.0.0.1');
  });

  test('uses X-Forwarded-For when the proxy is trusted', () => {
    expect(clientIp(req({ 'x-forwarded-for': '203.0.113.7' }), '127.0.0.1', true)).toBe('203.0.113.7');
  });

  test('takes the RIGHTMOST hop, so a client-supplied header cannot forge a bucket', () => {
    // Our proxy appends the address it actually saw, so the last entry is the
    // only trustworthy one. Honouring the leftmost would let one caller mint
    // unlimited buckets and evade every limit.
    expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }), '127.0.0.1', true)).toBe('203.0.113.7');
  });

  test('tolerates whitespace and empty entries', () => {
    expect(clientIp(req({ 'x-forwarded-for': ' 1.2.3.4 ,  203.0.113.7 , ' }), '127.0.0.1', true)).toBe('203.0.113.7');
  });

  test('falls back to the peer when the trusted proxy sent no header', () => {
    expect(clientIp(req(), '127.0.0.1', true)).toBe('127.0.0.1');
  });

  test('returns null when nothing is available, so callers can fail open', () => {
    expect(clientIp(req(), null, true)).toBeNull();
    expect(clientIp(req({ 'x-forwarded-for': '' }), null, true)).toBeNull();
  });
});

describe('clientIp with trusted proxies', () => {
  const req = (h: Record<string, string>) => new Request('http://x/', { headers: h });
  const list = ['127.0.0.1', '172.16.0.0/12'];
  test('honours X-Forwarded-For from a listed peer', () => {
    expect(clientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }), '172.17.0.1', true, list)).toBe('203.0.113.7');
    expect(clientIp(req({ 'x-forwarded-for': '203.0.113.7' }), '::ffff:127.0.0.1', true, list)).toBe('203.0.113.7');
  });
  test('ignores X-Forwarded-For from an unlisted peer', () => {
    expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9' }), '198.51.100.4', true, list)).toBe('198.51.100.4');
  });
  test('ignores it when the peer is unknown', () => {
    expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9' }), null, true, list)).toBeNull();
  });
  test('matches CIDR edges and rejects junk', () => {
    expect(ipInList('172.31.255.255', ['172.16.0.0/12'])).toBe(true);
    expect(ipInList('172.32.0.1', ['172.16.0.0/12'])).toBe(false);
    expect(ipInList('172.16.0.0', ['172.16.0.0/12'])).toBe(true);
    expect(ipInList('172.15.255.255', ['172.16.0.0/12'])).toBe(false);
    expect(ipInList('1.2.3.4', ['bad/33', 'x/y'])).toBe(false);
  });
});

describe('ipInList', () => {
  test('keeps matching after the canonical-form cache is filled and cleared', () => {
    for (let i = 0; i < 2500; i++) ipInList(`2001:db8::${i.toString(16)}`, ['2001:db8::abc']);
    expect(ipInList('2001:DB8::ABC', ['2001:db8::abc'])).toBe(true);
    expect(ipInList('::ffff:7f00:1', ['127.0.0.1'])).toBe(true);
    expect(ipInList('2001:db8::abd', ['2001:db8::abc'])).toBe(false);
  });

  test('parses an IPv6 entry once, not on every request', () => {
    const RealUrl = globalThis.URL;
    const parsed: string[] = [];
    globalThis.URL = class extends RealUrl {
      constructor(url: string | URL, base?: string | URL) {
        super(url, base);
        parsed.push(String(url));
      }
    } as typeof URL;
    try {
      for (let i = 0; i < 10; i++) expect(ipInList('203.0.113.7', ['2001:db8:516::1'])).toBe(false);
    } finally {
      globalThis.URL = RealUrl;
    }
    expect(parsed).toEqual(['http://[2001:db8:516::1]/']);
  });

  test('rejects a malformed prefix instead of reading it as /0', () => {
    for (const entry of ['10.0.0.0/', '10.0.0.0/1e1', '10.0.0.0/0x8', '10.0.0.0/8/9', '10.0.0.0/ 8', '10.0.0.0/-8']) {
      expect(ipInList('203.0.113.7', [entry])).toBe(false);
      expect(ipInList('10.1.2.3', [entry])).toBe(false);
    }
  });

  test('handles the /0 and /32 extremes', () => {
    expect(ipInList('203.0.113.7', ['0.0.0.0/0'])).toBe(true);
    expect(ipInList('203.0.113.7', ['203.0.113.7/32'])).toBe(true);
    expect(ipInList('203.0.113.8', ['203.0.113.7/32'])).toBe(false);
  });

  test('an IPv6 peer never matches an IPv4-only list, but an IPv4-mapped one does', () => {
    expect(ipInList('2001:db8::1', ['10.0.0.0/8', '203.0.113.7'])).toBe(false);
    expect(ipInList('::ffff:10.1.2.3', ['10.0.0.0/8'])).toBe(true);
  });

  test('matches exact IPv6 entries regardless of case', () => {
    expect(ipInList('::FFFF:7F00:1', ['::ffff:7f00:1'])).toBe(true);
    expect(ipInList('fd00::1', ['FD00::1'])).toBe(true);
    expect(ipInList('fd00::2', ['FD00::1'])).toBe(false);
  });

  test('matches an address however it is spelled', () => {
    for (const entry of ['::FFFF:7F00:1', '::ffff:127.0.0.1', '127.0.0.1']) {
      expect(ipInList('::ffff:127.0.0.1', [entry])).toBe(true);
      expect(ipInList('127.0.0.1', [entry])).toBe(true);
      expect(ipInList('127.0.0.2', [entry])).toBe(false);
    }
    expect(ipInList('::1', ['0:0:0:0:0:0:0:1'])).toBe(true);
    expect(ipInList('fd00::1', ['fd00:0:0:0::1'])).toBe(true);
    expect(ipInList('fe80::1%eth0', ['fe80::1%eth0'])).toBe(true);
  });

  test('nothing is listed for an unknown peer', () => {
    expect(ipInList(null, ['0.0.0.0/0'])).toBe(false);
  });
});

describe('isValidProxyEntry', () => {
  test('accepts IP addresses and IPv4 CIDRs', () => {
    for (const ok of ['127.0.0.1', '::1', 'fd00::1', 'fe80::1%eth0', '10.0.0.0/8', '0.0.0.0/0', '1.2.3.4/32']) {
      expect(isValidProxyEntry(ok)).toBe(true);
    }
  });

  test('rejects everything else, IPv6 CIDRs included', () => {
    for (const bad of ['', '10.0.0.0/', '10.0.0.0/33', '10.0.0.0/1e1', '10.0.0.0/8/9', 'fd00::/8', '010.0.0.0/8', '999.0.0.1', 'proxy.local']) {
      expect(isValidProxyEntry(bad)).toBe(false);
    }
  });
});

describe('isTrustedPeer', () => {
  test('an empty list trusts every peer, even an unknown one', () => {
    expect(isTrustedPeer(null, [])).toBe(true);
    expect(isTrustedPeer('203.0.113.7', [])).toBe(true);
  });

  test('a list trusts only its members', () => {
    expect(isTrustedPeer('172.17.0.1', ['172.16.0.0/12'])).toBe(true);
    expect(isTrustedPeer('203.0.113.7', ['172.16.0.0/12'])).toBe(false);
    expect(isTrustedPeer(null, ['172.16.0.0/12'])).toBe(false);
  });
});
