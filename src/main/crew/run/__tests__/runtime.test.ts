import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { INSTALL_CHROMIUM_PY, MacRuntime, RUNTIME_RETRY_MS, RuntimeUnavailable, chromiumPlatform, findPython, importCheck, pipArgs, type RuntimeExec } from '../runtime';

const posixOnly = test.skipIf(process.platform === 'win32');
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const PINS = {
  python: { openpyxl: '3.1.5', 'python-docx': '1.2.0', 'python-pptx': '1.0.2', pypdf: '7.3.1' },
  lock: `openpyxl==3.1.5 --hash=sha256:${'a'.repeat(64)}\n`,
  chromium: { revision: '1255', version: '159.0.8154.6', files: { 'mac-arm64': { url: 'https://cdn.example/mac-arm64.zip', sha256: 'b'.repeat(64) } } },
};

/** An exec that plays python: `-m venv` makes the venv, the Chromium script makes its folder. */
function fakeExec(o: { fail?: string; pythonOk?: boolean } = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const exec: RuntimeExec = async (cmd, args) => {
    calls.push({ cmd, args });
    const line = [cmd, ...args].join(' ');
    if (o.fail && line.includes(o.fail)) return { code: 1, stdout: '', stderr: 'ERROR: no matching distribution\n' };
    if (args[0] === '-c') return { code: o.pythonOk === false ? 1 : 0, stdout: '', stderr: '' };
    if (args[1] === 'venv') {
      fs.mkdirSync(path.join(args[2], 'bin'), { recursive: true });
      fs.writeFileSync(path.join(args[2], 'bin', 'python'), '');
    }
    if (args[0] === '-I' && args[1] === '-c' && args.length === 6) fs.mkdirSync(args[5], { recursive: true });
    return { code: 0, stdout: '', stderr: '' };
  };
  return { exec, calls };
}

function runtime(o: Parameters<typeof fakeExec>[0] = {}, pythons?: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-rt-'));
  roots.push(root);
  const py = path.join(root, 'python3');
  fs.writeFileSync(py, '');
  const f = fakeExec(o);
  return { ...f, root, py, rt: new MacRuntime({ root: path.join(root, 'crew-runtime'), pins: PINS, exec: f.exec, platform: 'darwin', arch: 'arm64', pythons: pythons ?? [path.join(root, 'absent'), py] }) };
}

describe('the pins as commands', () => {
  test('pip installs only the hash-pinned lock, from wheels, and the check imports each by module name', () => {
    expect(pipArgs('/rt/requirements.txt')).toEqual(['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-q', '--require-hashes', '--no-deps', '--only-binary', ':all:', '-r', '/rt/requirements.txt']);
    expect(importCheck(PINS)).toBe('import openpyxl, docx, pptx, pypdf');
    expect(chromiumPlatform('darwin', 'arm64')).toBe('mac-arm64');
    expect(chromiumPlatform('linux', 'x64')).toBe('linux64');
    expect(chromiumPlatform('win32', 'x64')).toBeNull();
  });

  test('the system python stub counts only when the developer tools are installed', async () => {
    const calls: string[] = [];
    const exec: RuntimeExec = async (cmd) => (calls.push(cmd), { code: cmd.includes('xcode-select') ? 2 : 0, stdout: '', stderr: '' });
    expect(await findPython(exec, ['/usr/bin/python3'], () => true)).toBeNull();
    expect(calls).toEqual(['/usr/bin/xcode-select']);
  });
});

describe('the Mac runtime', () => {
  posixOnly('builds the venv, installs the pins, fetches the pinned Chromium by hash, then marks itself current', async () => {
    const t = runtime();
    const paths = await t.rt.ensure();
    expect(t.calls.filter((c) => c.args[0] !== '-c').map((c) => [c.cmd === t.py ? 'python3' : 'venv', c.args[0], c.args[1]])).toEqual([
      ['python3', '-m', 'venv'], ['venv', '-m', 'pip'], ['venv', '-I', '-c'], ['venv', '-I', '-c'],
    ]);
    const chromium = t.calls.find((c) => c.args.length === 6) as { args: string[] };
    expect(chromium.args.slice(3)).toEqual(['https://cdn.example/mac-arm64.zip', 'b'.repeat(64), path.join(paths.browsers, 'chromium_headless_shell-1255')]);
    expect(t.calls.find((c) => c.args[1] === 'pip')?.args.slice(-2)).toEqual(['-r', paths.requirements]);
    expect(fs.readFileSync(paths.requirements, 'utf8')).toBe(PINS.lock);
    expect(t.rt.current()).toBe(true);
    const before = t.calls.length;
    await t.rt.ensure();
    expect(t.calls.length).toBe(before);
  });

  posixOnly('two callers share one build', async () => {
    const t = runtime();
    await Promise.all([t.rt.ensure(), t.rt.ensure()]);
    expect(t.calls.filter((c) => c.args[1] === 'venv')).toHaveLength(1);
  });

  posixOnly('a Mac without python3 is a setup hold, and a failed install is a repair', async () => {
    const none = runtime({}, ['/nowhere/python3']);
    await expect(none.rt.ensure()).rejects.toMatchObject({ kind: 'python' });
    const old = runtime({ pythonOk: false });
    await expect(old.rt.ensure()).rejects.toMatchObject({ kind: 'python' });
    const pip = runtime({ fail: 'pip install' });
    const err = await pip.rt.ensure().catch((e) => e);
    expect(err).toBeInstanceOf(RuntimeUnavailable);
    expect(err).toMatchObject({ kind: 'repair', message: expect.stringContaining('no matching distribution') });
    expect(pip.rt.current()).toBe(false);
  });

  posixOnly('with a 3.9 python3, ready() answers null at once, reports the failure once, and retries only after the wait', async () => {
    const failures: RuntimeUnavailable[] = [];
    let now = 0;
    const t = runtime({ pythonOk: false });
    const rt = new MacRuntime({ root: t.rt.paths.root, pins: PINS, exec: t.exec, platform: 'darwin', arch: 'arm64', pythons: [t.py], onFailure: (e) => void failures.push(e), now: () => now });
    expect(rt.ready()).toBeNull();
    await Bun.sleep(5);
    expect(failures.map((f) => f.kind)).toEqual(['python']);
    const asked = t.calls.length;
    expect(rt.ready()).toBeNull();
    await Bun.sleep(5);
    expect(t.calls.length).toBe(asked);
    now += RUNTIME_RETRY_MS;
    expect(rt.ready()).toBeNull();
    await Bun.sleep(5);
    expect(t.calls.length).toBeGreaterThan(asked);
    expect(failures).toHaveLength(1);
  });

  posixOnly('ready() hands back a current runtime without building', async () => {
    const t = runtime();
    await t.rt.ensure();
    const before = t.calls.length;
    expect(t.rt.ready()).toEqual(t.rt.paths);
    expect(t.calls.length).toBe(before);
  });

  posixOnly('a changed lock makes a built runtime stale', async () => {
    const t = runtime();
    await t.rt.ensure();
    const relocked = new MacRuntime({ root: t.rt.paths.root, pins: { ...PINS, lock: `openpyxl==3.1.5 --hash=sha256:${'c'.repeat(64)}\n` }, exec: t.exec, platform: 'darwin', arch: 'arm64', pythons: [t.py] });
    expect(t.rt.current()).toBe(true);
    expect(relocked.current()).toBe(false);
  });

  posixOnly('new pins rebuild a runtime marked with the old ones', async () => {
    const t = runtime();
    await t.rt.ensure();
    fs.writeFileSync(t.rt.paths.marker, JSON.stringify({ python: { openpyxl: '3.1.4' }, chromium: '1255' }));
    expect(t.rt.current()).toBe(false);
    await t.rt.ensure();
    expect(t.rt.current()).toBe(true);
  });
});

describe('unpacking the pinned Chromium zip', () => {
  const MAKE_ZIP = `
import sys, zipfile
out, kind = sys.argv[1:3]
with zipfile.ZipFile(out, 'w') as z:
    z.writestr('chrome-headless-shell/shell', 'bin')
    if kind != 'ok':
        info = zipfile.ZipInfo({'up': '../escaped', 'abs': '/tmp/escaped', 'link': 'chrome-headless-shell/out', 'ok': ''}[kind])
        if kind == 'link':
            info.external_attr = 0o120777 << 16
            z.writestr(info, '../../escaped')
        else:
            z.writestr(info, 'x')
`;
  const unpack = (kind: string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-chromium-'));
    roots.push(root);
    const zip = path.join(root, 'in.zip');
    expect(spawnSync('python3', ['-c', MAKE_ZIP, zip, kind]).status).toBe(0);
    const sha = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    const dest = path.join(root, 'browsers', 'shell');
    fs.mkdirSync(path.dirname(dest));
    const r = spawnSync('python3', ['-c', INSTALL_CHROMIUM_PY, `file://${zip}`, sha, dest], { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr, dest, root };
  };

  posixOnly('a clean zip lands whole with its markers', () => {
    const r = unpack('ok');
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(r.dest, 'chrome-headless-shell', 'shell'), 'utf8')).toBe('bin');
    expect(fs.existsSync(path.join(r.dest, 'INSTALLATION_COMPLETE'))).toBe(true);
  });

  posixOnly('an entry or a link that leaves the folder is refused before anything is made outside it', () => {
    for (const kind of ['up', 'abs', 'link']) {
      const r = unpack(kind);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('leaves the folder');
      expect(fs.existsSync(r.dest)).toBe(false);
      expect(fs.existsSync(path.join(r.root, 'browsers', 'escaped'))).toBe(false);
    }
  });
});
