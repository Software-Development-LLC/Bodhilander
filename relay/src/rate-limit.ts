/**
 * Fixed-window rate limiting, plus the proxy-aware client-IP resolution it
 * depends on.
 *
 * The relay's abuse-sensitive routes are the ones that accept a secret: `/link`
 * mints link codes for anyone holding a keypair, and `/link/claim` is where a
 * code is guessed at. Both were previously unbounded.
 */
import { isIP } from 'node:net';

export interface RateLimiter {
  /**
   * Record a hit against `key` and report whether it is allowed. Returns the
   * seconds until the window resets when it is not, for `Retry-After`.
   */
  check(key: string, limit: number, windowMs: number): { allowed: true } | { allowed: false; retryAfter: number };
  /** Drop expired windows. Cheap; call from the periodic reaper. */
  sweep(): void;
  /** Windows currently tracked. Bounded by `MAX_WINDOWS`. */
  size(): number;
  /**
   * Refusals caused by the limiter being saturated, since the last call.
   * Reads and resets. Non-zero means someone is deliberately holding
   * `MAX_WINDOWS` distinct buckets at their limit, which is worth an ops
   * signal — otherwise that branch is silent.
   */
  drainSaturationRefusals(): number;
}

interface Window {
  count: number;
  /** The limit this window was last checked against, so eviction can tell a
   *  throttling window from an idle one without the caller's help. */
  limit: number;
  resetAt: number;
}

/**
 * Hard ceiling on tracked windows.
 *
 * Without one the map grows once per distinct key until the next `sweep()`,
 * ten minutes away. The keys include the client address, and an attacker with
 * an IPv6 /64 has effectively unlimited distinct addresses, so that is a
 * memory-exhaustion path on a public route.
 */
export const MAX_WINDOWS = 50_000;

/**
 * Windows dropped per eviction pass, so the O(n) scan is amortised across many
 * requests rather than paid on each one. This holds while there is anything
 * idle to evict; the fully-saturated case is handled by `saturatedUntil`
 * below, which skips the scan entirely instead of repeating it.
 */
const EVICT_BATCH = Math.ceil(MAX_WINDOWS / 10);

export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, Window>();

  /**
   * While the map is full of throttling windows, the timestamp at which the
   * first of them frees up — before then, `makeRoom` cannot possibly succeed
   * and is skipped.
   *
   * This is sound rather than a guess: `count` only ever increases and
   * `resetAt` never moves, so a throttling window cannot become evictable, and
   * no window is added while we are refusing. The earliest `resetAt` is
   * therefore exactly the first moment the answer can change. Zero when not
   * saturated.
   */
  let saturatedUntil = 0;

  /** Refusals caused by saturation, drained by the reaper for logging. */
  let saturationRefusals = 0;

  /**
   * Try to get below `MAX_WINDOWS`. Returns whether there is now room.
   *
   * Note what this deliberately is **not**: an LRU. Evicting the oldest entry
   * would bound memory by handing an attacker a rate-limit reset — flood
   * distinct keys until the window that is throttling *you* falls out, then
   * start over with a clean bucket. So eviction is count-aware: a window that
   * has not reached its limit is free to drop, because its holder was going to
   * be allowed through anyway, and a window that is actively throttling
   * someone is never dropped to make room.
   */
  function makeRoom(ts: number): boolean {
    // Saturated and nothing has expired yet: refuse without touching the map.
    // Without this, every request for an unseen key would re-scan the whole
    // map twice and evict nothing, letting an attacker who reaches saturation
    // also burn CPU on the route for as long as they hold it there.
    if (ts < saturatedUntil) return false;

    let earliest = Infinity;
    for (const [key, window] of windows) {
      if (window.resetAt <= ts) windows.delete(key);
      else if (window.resetAt < earliest) earliest = window.resetAt;
    }
    if (windows.size < MAX_WINDOWS) {
      saturatedUntil = 0;
      return true;
    }

    let evicted = 0;
    for (const [key, window] of windows) {
      if (window.count >= window.limit) continue; // throttling someone — keep
      windows.delete(key);
      if (++evicted >= EVICT_BATCH) break;
    }
    if (windows.size < MAX_WINDOWS) {
      saturatedUntil = 0;
      return true;
    }

    saturatedUntil = earliest;
    return false;
  }

  return {
    check(key, limit, windowMs) {
      const ts = now();
      const existing = windows.get(key);

      if (existing && existing.resetAt > ts) {
        existing.limit = limit;
        if (existing.count >= limit) {
          return { allowed: false, retryAfter: Math.max(1, Math.ceil((existing.resetAt - ts) / 1000)) };
        }
        existing.count += 1;
        return { allowed: true };
      }

      // A fresh key needs a slot; replacing an expired window does not.
      if (!existing && windows.size >= MAX_WINDOWS && !makeRoom(ts)) {
        // Every tracked window is currently throttling someone, which takes a
        // distributed flood to reach. Refusing is the right answer here:
        // forgetting a window instead would reset a limit that is doing its
        // job, and this clears itself at the next window boundary.
        saturationRefusals += 1;
        return { allowed: false, retryAfter: Math.max(1, Math.ceil(windowMs / 1000)) };
      }

      windows.set(key, { count: 1, limit, resetAt: ts + windowMs });
      return { allowed: true };
    },

    sweep() {
      const ts = now();
      for (const [key, window] of windows) {
        if (window.resetAt <= ts) windows.delete(key);
      }
    },

    size() {
      return windows.size;
    },

    drainSaturationRefusals() {
      const n = saturationRefusals;
      saturationRefusals = 0;
      return n;
    },
  };
}

/**
 * The client address to bucket a request under.
 *
 * When `trustProxy` is off, the socket peer is the only trustworthy source.
 * When it is on we take the **rightmost** `X-Forwarded-For` entry, not the
 * leftmost: each proxy appends the peer it saw, so the last entry is the one
 * our own trusted proxy wrote. The leftmost is attacker-controlled — a client
 * that sends its own `X-Forwarded-For` gets it preserved ahead of the real
 * address, which would let one caller mint unlimited buckets and evade every
 * limit. This assumes exactly one trusted hop in front of the relay, which is
 * the documented deployment (Caddy → 127.0.0.1:47393).
 *
 * `trustedProxies` (`TRUSTED_PROXY_CIDRS`) narrows that further: when it is
 * non-empty the header is honoured only if the socket peer is on the list, and
 * a request from any other peer (or an unknown one) falls back to its own
 * socket address. Empty keeps the old behaviour of trusting every peer.
 *
 * Returns null when nothing usable is available, and callers should fail open
 * rather than lump every anonymous request into a single bucket.
 */
export function clientIp(
  req: Request,
  peerIp: string | null,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): string | null {
  if (trustProxy && isTrustedPeer(peerIp, trustedProxies)) {
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
      const hops = forwarded
        .split(',')
        .map((hop) => hop.trim())
        .filter((hop) => hop.length > 0);
      const rightmost = hops[hops.length - 1];
      if (rightmost) return rightmost;
    }
  }
  return peerIp;
}

/** True when there is no allowlist (every peer is trusted) or the peer is on it. */
export function isTrustedPeer(peerIp: string | null, trustedProxies: readonly string[]): boolean {
  return trustedProxies.length === 0 || ipInList(peerIp, trustedProxies);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    n = n * 256 + Number(part);
  }
  return n;
}

/**
 * The prefix length of an `a.b.c.d/n` entry, or null when `bitsRaw` is not one
 * or two plain decimal digits no greater than 32. `Number('')` is 0 and
 * `Number('1e1')` is 10, so the digits are checked before the number is read.
 */
function parsePrefix(bitsRaw: string): number | null {
  if (!/^\d{1,2}$/.test(bitsRaw)) return null;
  const bits = Number(bitsRaw);
  return bits <= 32 ? bits : null;
}

/**
 * Whether one `TRUSTED_PROXY_CIDRS` entry is well formed: an IP address
 * (IPv4 or IPv6, matched exactly) or an IPv4 CIDR `a.b.c.d/n`. IPv6 CIDRs are
 * not supported and are rejected rather than skipped.
 */
export function isValidProxyEntry(entry: string): boolean {
  const slash = entry.indexOf('/');
  if (slash === -1) return isIP(entry) !== 0;
  return isIP(entry.slice(0, slash)) === 4 && parsePrefix(entry.slice(slash + 1)) !== null;
}

/**
 * One spelling per address, so an entry matches however it was written: IPv6 is
 * lower-cased and compressed, and an IPv4-mapped address becomes its IPv4 form.
 * Bun reports an IPv4 peer as `::ffff:a.b.c.d` on a dual-stack listener.
 */
function canonicalIp(ip: string): string {
  const cached = canonicalCache.get(ip);
  if (cached !== undefined) return cached;
  const result = canonicalizeIp(ip);
  // Bounded: peers come off the wire, so a scan must not grow it. The list
  // entries are few and fixed, so after a clear they are cached again at once.
  if (canonicalCache.size >= MAX_CANONICAL_CACHE) canonicalCache.clear();
  canonicalCache.set(ip, result);
  return result;
}

const MAX_CANONICAL_CACHE = 1000;
const canonicalCache = new Map<string, string>();

function canonicalizeIp(ip: string): string {
  const lower = ip.toLowerCase();
  if (isIP(lower) !== 6 || lower.includes('%')) return lower;
  const v6 = new URL(`http://[${lower}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (!mapped) return v6;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

/** True when `ip` equals an entry or falls in an IPv4 CIDR entry (`a.b.c.d/n`). */
export function ipInList(ip: string | null, entries: readonly string[]): boolean {
  if (!ip) return false;
  const peer = canonicalIp(ip);
  const value = ipv4ToInt(peer);
  for (const entry of entries) {
    const slash = entry.indexOf('/');
    if (slash === -1) {
      if (canonicalIp(entry) === peer) return true;
      continue;
    }
    const baseInt = ipv4ToInt(entry.slice(0, slash));
    const bits = parsePrefix(entry.slice(slash + 1));
    if (value === null || baseInt === null || bits === null) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((value & mask) >>> 0) === ((baseInt & mask) >>> 0)) return true;
  }
  return false;
}
