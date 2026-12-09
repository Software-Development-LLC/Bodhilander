import { describe, expect, mock, test } from 'bun:test';
import net from 'node:net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
const { crewTools } = await import('../server');
const { screenshotRequest, macScreenshotter, wslScreenshotScript, PINNING_PROXY_PY, SCREENSHOT_PY } = await import('../screenshot');
const { liveSettings } = await import('../../live-settings');
const { runtimePaths } = await import('../../run/runtime');
const { WSL_RUNTIME_DIR } = await import('../../run/sandbox-settings');
import { posix } from 'path';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { isTainted, markTainted } from '../../taint';
import { buildServerPort, serverPortEnv } from '../../run/scope';
import type { ScreenshotRequest } from '../screenshot';

const posixOnly = test.skipIf(process.platform === 'win32');
const PINS = { python: { playwright: '1.65.3' }, chromium: { revision: '1255', version: '159', files: {} }, lock: '' };

describe('screenshot arguments', () => {
  test('a full http(s) address with the default viewport, local or not', () => {
    expect(screenshotRequest({ url: 'https://example.com' })).toEqual({ url: 'https://example.com/', width: 1280, height: 800, local: false });
    expect(screenshotRequest({ url: 'http://localhost:5173/app', viewport: { width: 390, height: 844 } })).toEqual({ url: 'http://localhost:5173/app', width: 390, height: 844, local: true });
    expect(screenshotRequest({ url: 'http://127.0.0.1:3000' })).toMatchObject({ local: true });
  });

  test('refuses other schemes, credentials, garbage and out-of-range viewports', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'example.com', 'https://u:p@example.com', `https://example.com/${'a'.repeat(2000)}`, 42]) {
      expect(typeof screenshotRequest({ url })).toBe('string');
    }
    expect(screenshotRequest({ url: 'https://example.com', viewport: { width: 100 } })).toContain('viewport.width');
    expect(screenshotRequest({ url: 'https://example.com', viewport: { height: 1.5 } })).toContain('viewport.height');
  });

  test('the browser goes through the pinning proxy, loopback included, with no direct UDP', () => {
    expect(SCREENSHOT_PY.startsWith(PINNING_PROXY_PY)).toBe(true);
    expect(SCREENSHOT_PY).toContain("proxy={'server'");
    expect(SCREENSHOT_PY).toContain('--proxy-bypass-list=<-loopback>');
    expect(SCREENSHOT_PY).toContain('disable_non_proxied_udp');
  });
});

describe('the pinning proxy', () => {
  const ask = (port: number, text: string) =>
    new Promise<string>((resolve) => {
      let got = '';
      const c = net.createConnection(port, '127.0.0.1', () => c.write(text));
      c.setEncoding('utf8');
      c.on('data', (d: string) => {
        got += d;
        if (got.includes('\r\n\r\n') && !got.startsWith('HTTP/1.1 200 Connection')) c.end();
      });
      c.on('close', () => resolve(got));
      c.on('error', () => resolve(got));
    });
  const withProxy = async (local: boolean, body: (port: number, site: number, other: number) => Promise<void>) => {
    const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('page', { headers: { connection: 'close' } }) });
    const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('secret', { headers: { connection: 'close' } }) });
    const proc = Bun.spawn(['python3', '-c', `${PINNING_PROXY_PY}\nimport sys, time\nprint(serve(${local ? `True, ${site.port}` : 'False'}), flush=True)\ntime.sleep(60)`], { stdout: 'pipe', stderr: 'ignore' });
    const reader = proc.stdout.getReader();
    const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
    try {
      await body(port, site.port, other.port);
    } finally {
      proc.kill();
      site.stop(true);
      other.stop(true);
    }
  };

  posixOnly('a public page cannot reach loopback, or a private address, by request, CONNECT or WebSocket upgrade', async () => {
    await withProxy(false, async (port, site) => {
      for (const req of [
        `GET http://127.0.0.1:${site}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
        `GET http://localhost:${site}/ HTTP/1.1\r\nHost: localhost\r\n\r\n`,
        `CONNECT 127.0.0.1:${site} HTTP/1.1\r\n\r\n`,
        `CONNECT [::1]:${site} HTTP/1.1\r\n\r\n`,
        'CONNECT 169.254.169.254:80 HTTP/1.1\r\n\r\n',
        'GET ws://10.0.0.1/socket HTTP/1.1\r\nUpgrade: websocket\r\n\r\n',
      ]) {
        expect((await ask(port, req)).split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
      }
    });
  }, 30_000);

  posixOnly('a localhost page reaches loopback through it, and never a private or public address, so it stays untainted', async () => {
    await withProxy(true, async (port, site) => {
      const page = await ask(port, `GET http://127.0.0.1:${site}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      expect(page.split('\r\n')[0]).toBe('HTTP/1.1 200 OK');
      expect(page.endsWith('page')).toBe(true);
      expect((await ask(port, 'GET http://10.0.0.1/ HTTP/1.1\r\nHost: 10.0.0.1\r\n\r\n')).split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
      expect((await ask(port, 'CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n')).split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
    });
  }, 30_000);

  posixOnly("a localhost page reaches only its own port: a redirect, iframe or fetch to another loopback port, or the proxy's, is refused", async () => {
    await withProxy(true, async (port, site, other) => {
      expect((await ask(port, `GET http://127.0.0.1:${site}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).split('\r\n')[0]).toBe('HTTP/1.1 200 OK');
      for (const req of [
        `GET http://127.0.0.1:${other}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
        `GET http://localhost:${other}/api HTTP/1.1\r\nHost: localhost\r\n\r\n`,
        `CONNECT 127.0.0.1:${other} HTTP/1.1\r\n\r\n`,
        `GET ws://127.0.0.1:${other}/socket HTTP/1.1\r\nUpgrade: websocket\r\n\r\n`,
        `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
        'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
      ]) {
        const got = await ask(port, req);
        expect([req, got.split('\r\n')[0], got.includes('secret')]).toEqual([req, 'HTTP/1.1 403 Forbidden', false]);
      }
    });
  }, 30_000);

  test("the screenshot script gives the proxy the page's own port as the only one a local page may load", () => {
    expect(SCREENSHOT_PY).toContain('allowed = page_port if local else None');
    expect(SCREENSHOT_PY).toContain('port = serve(local, allowed)');
  });
});

function setup(shot: (req: ScreenshotRequest) => { ok: true; path: string } | { ok: false; reason: string }, kind?: string) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
  const asked: ScreenshotRequest[] = [];
  const tools = crewTools(
    { db, raiseCard: () => true, sendMessage: () => true, writeNote: () => true, screenshot: async (_job, req) => (asked.push(req), shot(req)) },
    { id: uuid(1), hireId: HIRE, scope: 'owner', ...(kind ? { kind } : {}) },
    'chat:owner',
  );
  return { db, tools, asked };
}

describe('the screenshot tool', () => {
  test('returns the saved path for send_file, and a public page taints the run', async () => {
    const t = setup(() => ({ ok: true, path: '/ud/crew/h/owner/screenshots/a.png' }));
    const r = await t.tools.call('screenshot', { url: 'https://example.com', viewport: { width: 800, height: 600 } });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe('Saved /ud/crew/h/owner/screenshots/a.png. Send it with send_file.');
    expect(t.asked).toEqual([{ url: 'https://example.com/', width: 800, height: 600, local: false }]);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
  });

  test('a chat run never screenshots this machine', async () => {
    const t = setup(() => ({ ok: true, path: '/x.png' }));
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:5432', 'http://[::1]:8080', `http://localhost:${buildServerPort(uuid(1))}/`]) expect([url, (await t.tools.call('screenshot', { url })).isError]).toEqual([url, true]);
    expect(t.asked).toEqual([]);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
  });

  test("a build run screenshots its own server port on this machine, untainted, and no other port", async () => {
    const port = buildServerPort(uuid(1));
    const t = setup(() => ({ ok: true, path: '/x.png' }), 'build');
    expect((await t.tools.call('screenshot', { url: `http://localhost:${port}/app` })).isError).toBeFalsy();
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    const other = await t.tools.call('screenshot', { url: `http://127.0.0.1:${port + 1}/` });
    expect(other).toMatchObject({ isError: true, content: [{ text: `A build run screenshots only its own server, at http://localhost:${port}.` }] });
    expect((await t.tools.call('screenshot', { url: 'http://localhost/' })).isError).toBe(true);
    expect(t.asked.map((r) => r.url)).toEqual([`http://localhost:${port}/app`]);
  });

  test('a tainted build thread never screenshots this machine', async () => {
    const t = setup(() => ({ ok: true, path: '/x.png' }), 'build');
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch:https://example.com/');
    const r = await t.tools.call('screenshot', { url: `http://localhost:${buildServerPort(uuid(1))}/` });
    expect(r).toMatchObject({ isError: true, content: [{ text: 'This thread read outside content, so it cannot screenshot a page on this machine.' }] });
    expect(t.asked).toEqual([]);
  });

  test('a build run gets its server port in its env, and no other run does', () => {
    const port = String(buildServerPort(uuid(1)));
    expect(serverPortEnv({ id: uuid(1), kind: 'build' })).toEqual({ CREW_SERVER_PORT: port, PORT: port });
    expect(serverPortEnv({ id: uuid(1), kind: 'message' })).toEqual({});
    expect(Number(port)).toBeGreaterThanOrEqual(20_000);
    expect(Number(port)).toBeLessThan(40_000);
  });

  test('bad arguments never reach the browser, and a failure is an error result', async () => {
    const t = setup(() => ({ ok: false, reason: 'The screenshot failed: timeout' }));
    expect((await t.tools.call('screenshot', { url: 'file:///etc/passwd' })).isError).toBe(true);
    expect(t.asked).toEqual([]);
    const r = await t.tools.call('screenshot', { url: 'https://example.com' });
    expect(r).toMatchObject({ isError: true, content: [{ text: 'The screenshot failed: timeout' }] });
  });

  test('is refused where the machine has no screenshotter', async () => {
    const { raw, db } = crewDb();
    raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    const tools = crewTools({ db, raiseCard: () => true, sendMessage: () => true, writeNote: () => true }, { id: uuid(1), hireId: HIRE, scope: 'owner' }, 'chat:owner');
    expect((await tools.call('screenshot', { url: 'http://localhost' })).isError).toBe(true);
  });
});

describe('taking the screenshot', () => {
  posixOnly('on a Mac it runs the runtime python into the run folder with the pinned browsers', async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-shot-'));
    const rt = runtimePaths(path.join(userData, 'crew-runtime'));
    fs.mkdirSync(path.join(rt.browsers, 'chromium_headless_shell-1255'), { recursive: true });
    const calls: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    const shooter = macScreenshotter({
      userData, pins: PINS, runtime: async () => rt, now: () => new Date('2026-12-08T10:00:00Z'),
      exec: async (cmd, args, env) => (calls.push({ cmd, args, env }), fs.writeFileSync(args[4], 'png'), { code: 0, stdout: '', stderr: '' }),
    });
    const r = await shooter({ hireId: HIRE, scope: 'owner' }, { url: 'https://example.com/', width: 1280, height: 800, local: false });
    expect(r.ok).toBe(true);
    const out = (r as { path: string }).path;
    expect(path.dirname(out)).toBe(path.join(userData, 'crew', HIRE, 'owner', 'screenshots'));
    expect(calls[0]).toMatchObject({ cmd: rt.python, env: { PLAYWRIGHT_BROWSERS_PATH: rt.browsers } });
    expect(calls[0].args.slice(3)).toEqual(['https://example.com/', out, '1280', '800', '0', '30000', String(8 * 1024 * 1024)]);
    const missing = macScreenshotter({ userData, pins: PINS, runtime: async () => { throw new Error('python3 is not installed'); }, exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
    expect(await missing({ hireId: HIRE, scope: 'owner' }, { url: 'https://example.com/', width: 1, height: 1, local: false })).toMatchObject({ ok: false, reason: expect.stringContaining('python3') });
    fs.rmSync(userData, { recursive: true, force: true });
  });

  test("each hire's screenshot timeout and size limit are its own, over the org's", () => {
    const setting = (scope: string, key: string, value: number) => ({ scope, key, value, defaultValue: 0, updatedBy: 'x', updatedAt: 1 });
    liveSettings.apply({ at: 1, entries: [setting('org', 'screenshot.timeoutMs', 40_000), setting('org', 'screenshot.maxBytes', 2_000_000), setting(HIRE, 'screenshot.timeoutMs', 12_345), setting(HIRE, 'screenshot.maxBytes', 3_456_789)] as never });
    try {
      const rt = runtimePaths(WSL_RUNTIME_DIR, posix.join);
      const req = { url: 'https://example.com/', width: 1280, height: 800, local: false };
      const tail = (hireId: string) => wslScreenshotScript(rt, hireId, 'owner', req, new Date('2026-12-08T10:00:00Z')).script.split(' && ')[1];
      expect(tail(HIRE)).toContain(" '0' '12345' '3456789'");
      expect(tail('another-hire')).toContain(" '0' '40000' '2000000'");
    } finally {
      liveSettings.clear();
    }
  });

  posixOnly("on a Mac the screenshot limits are the hire's own too", async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-shot-'));
    const rt = runtimePaths(path.join(userData, 'crew-runtime'));
    fs.mkdirSync(path.join(rt.browsers, 'chromium_headless_shell-1255'), { recursive: true });
    const args: string[][] = [];
    const shooter = macScreenshotter({ userData, pins: PINS, runtime: async () => rt, exec: async (_cmd, a) => (args.push(a), fs.writeFileSync(a[4], 'png'), { code: 0, stdout: '', stderr: '' }) });
    const setting = (scope: string, key: string, value: number) => ({ scope, key, value, defaultValue: 0, updatedBy: 'x', updatedAt: 1 });
    liveSettings.apply({ at: 1, entries: [setting(HIRE, 'screenshot.timeoutMs', 12_345), setting(HIRE, 'screenshot.maxBytes', 3_456_789)] as never });
    try {
      await shooter({ hireId: HIRE, scope: 'owner' }, { url: 'https://example.com/', width: 1280, height: 800, local: false });
      expect(args[0].slice(-2)).toEqual(['12345', '3456789']);
    } finally {
      liveSettings.clear();
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  test('in BodhiCrew it runs as crew with the image runtime, and the URL is quoted', () => {
    const rt = runtimePaths(WSL_RUNTIME_DIR, posix.join);
    const { script, path: out } = wslScreenshotScript(rt, HIRE, 'circle', { url: "https://x.example/'; rm -rf ~", width: 1280, height: 800, local: false }, new Date('2026-12-08T10:00:00Z'));
    expect(out.startsWith(`/home/crew/.bodhilander/crew/hires/${HIRE}/circle/screenshots/`)).toBe(true);
    expect(script).toContain(`PLAYWRIGHT_BROWSERS_PATH='${rt.browsers}'`);
    expect(script).toContain(String.raw`'https://x.example/'\''; rm -rf ~'`);
  });
});
