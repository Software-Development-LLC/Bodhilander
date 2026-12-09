import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
const { crewTools } = await import('../server');
const { screenshotRequest, macScreenshotter, wslScreenshotScript, SCREENSHOT_PY } = await import('../screenshot');
const { runtimePaths } = await import('../../run/runtime');
const { WSL_RUNTIME_DIR } = await import('../../run/sandbox-settings');
import { posix } from 'path';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { isTainted } from '../../taint';
import type { ScreenshotRequest } from '../screenshot';

const posixOnly = test.skipIf(process.platform === 'win32');
const PINS = { python: { playwright: '1.65.3' }, chromium: { revision: '1255', version: '159', files: {} } };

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

  test('the browser script refuses private addresses unless the page itself is local', () => {
    expect(SCREENSHOT_PY).toContain('is_global');
    expect(SCREENSHOT_PY).toContain('route');
  });
});

function setup(shot: (req: ScreenshotRequest) => { ok: true; path: string } | { ok: false; reason: string }) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
  const asked: ScreenshotRequest[] = [];
  const tools = crewTools(
    { db, raiseCard: () => true, sendMessage: () => true, writeNote: () => true, screenshot: async (_job, req) => (asked.push(req), shot(req)) },
    { id: uuid(1), hireId: HIRE, scope: 'owner' },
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

  test('a localhost page does not taint', async () => {
    const t = setup(() => ({ ok: true, path: '/x.png' }));
    await t.tools.call('screenshot', { url: 'http://localhost:3000' });
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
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
    expect(calls[0].args.slice(3)).toEqual(['https://example.com/', out, '1280', '800', '0']);
    const missing = macScreenshotter({ userData, pins: PINS, runtime: async () => { throw new Error('python3 is not installed'); }, exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
    expect(await missing({ hireId: HIRE, scope: 'owner' }, { url: 'https://example.com/', width: 1, height: 1, local: false })).toMatchObject({ ok: false, reason: expect.stringContaining('python3') });
    fs.rmSync(userData, { recursive: true, force: true });
  });

  test('in BodhiCrew it runs as crew with the image runtime, and the URL is quoted', () => {
    const rt = runtimePaths(WSL_RUNTIME_DIR, posix.join);
    const { script, path: out } = wslScreenshotScript(rt, HIRE, 'circle', { url: "https://x.example/'; rm -rf ~", width: 1280, height: 800, local: false }, new Date('2026-12-08T10:00:00Z'));
    expect(out.startsWith(`/home/crew/.bodhilander/crew/hires/${HIRE}/circle/screenshots/`)).toBe(true);
    expect(script).toContain(`PLAYWRIGHT_BROWSERS_PATH='${rt.browsers}'`);
    expect(script).toContain(String.raw`'https://x.example/'\''; rm -rf ~'`);
  });
});
