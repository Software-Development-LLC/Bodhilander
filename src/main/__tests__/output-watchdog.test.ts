import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_CONFIG, KEEP_BYTES, OutputWatchdog, describe as describeStopped, listOutputFiles, outputRoot, readConfig,
  type OutputFile, type Stopped, type WatchdogConfig, type WatchdogDeps,
} from '../output-watchdog';
import { parseHolders, parseLsofWriters, pickHolders, restartManagerCommand } from '../output-writers';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const session = { id: 's1', claudeSessionId: 'c1', name: 'Work', ptyPid: 100 };

function rig(config: Partial<WatchdogConfig> = {}, over: Partial<WatchdogDeps> = {}) {
  const state = { size: 0, now: 0, writers: [200] as number[] };
  const killed: number[] = [];
  const truncated: Array<[string, number]> = [];
  const notices: Stopped[] = [];
  const file = (): OutputFile => ({ file: '/t/a.output', claudeSessionId: 'c1', taskId: 'a', size: state.size, birthMs: 0 });
  const deps: WatchdogDeps = {
    config: () => ({ ...DEFAULT_CONFIG, ...config }),
    sessions: () => [session],
    list: known => (known.has('c1') ? [file()] : []),
    now: () => state.now,
    findWriters: async () => state.writers,
    kill: pid => void killed.push(pid),
    readHead: () => 'Traceback\nOSError: [WinError 123]\n',
    truncate: (f, n) => {
      truncated.push([f, n]);
      state.size = n;
    },
    notify: s => void notices.push(s),
    log: () => undefined,
    ...over,
  };
  return { dog: new OutputWatchdog(deps), state, killed, truncated, notices };
}

describe('output watchdog', () => {
  test('a file over the cap is stopped, trimmed and reported', async () => {
    const r = rig();
    r.state.size = 3 * GB;
    await r.dog.tick();
    expect(r.killed).toEqual([200]);
    expect(r.truncated).toEqual([['/t/a.output', KEEP_BYTES]]);
    expect(r.notices).toHaveLength(1);
    expect(r.notices[0]).toMatchObject({ taskId: 'a', size: 3 * GB, reason: 'cap' });
    expect(r.notices[0].head).toContain('WinError 123');
  });

  test('large output under the cap and the rate is left alone', async () => {
    const r = rig();
    for (let i = 0; i < 20; i++) {
      r.state.size = 1 * GB + i * MB;
      r.state.now = i * 30_000;
      await r.dog.tick();
    }
    expect(r.killed).toEqual([]);
    expect(r.notices).toEqual([]);
  });

  test('fast growth is stopped once it has lasted the window, not before', async () => {
    const r = rig({ windowMs: 60_000, rateBytesPerSec: 1 * MB });
    const step = async (t: number, size: number) => {
      r.state.now = t;
      r.state.size = size;
      await r.dog.tick();
    };
    await step(0, 0);
    await step(30_000, 100 * MB);
    expect(r.killed).toEqual([]);
    await step(60_000, 200 * MB);
    expect(r.killed).toEqual([200]);
    expect(r.notices[0].reason).toBe('rate');
  });

  test('a burst that slows down resets the window', async () => {
    const r = rig({ windowMs: 90_000, rateBytesPerSec: 1 * MB });
    const plan: Array<[number, number]> = [[0, 0], [30_000, 100 * MB], [60_000, 100 * MB], [90_000, 200 * MB], [120_000, 300 * MB]];
    for (const [t, size] of plan) {
      r.state.now = t;
      r.state.size = size;
      await r.dog.tick();
    }
    expect(r.killed).toEqual([]);
  });

  test('one runaway gives one notice while it stays stopped', async () => {
    const r = rig();
    r.state.size = 3 * GB;
    await r.dog.tick();
    await r.dog.tick();
    expect(r.notices).toHaveLength(1);
    r.state.size = 3 * GB + 5 * MB;
    await r.dog.tick();
    expect(r.notices).toHaveLength(2);
  });

  test('a trimmed file that grows again is judged from what was left of it', async () => {
    const r = rig();
    r.state.size = 100 * GB;
    await r.dog.tick();
    r.state.now = 30_000;
    r.state.size = 3 * GB;
    await r.dog.tick();
    expect(r.killed).toEqual([200, 200]);
  });

  test('no writer found and still growing: told again only once it has doubled', async () => {
    const r = rig();
    r.state.writers = [];
    for (let i = 0; i < 20; i++) {
      r.state.now = i * 30_000;
      r.state.size = 3 * GB + i * 200 * MB;
      await r.dog.tick();
    }
    expect(r.notices.map(n => n.size)).toEqual([3 * GB, 3 * GB + 16 * 200 * MB]);
  });

  test('a writer that could not be killed is not reported as stopped', async () => {
    const r = rig({}, { kill: () => Promise.reject(new Error('access denied')) });
    r.state.size = 3 * GB;
    await r.dog.tick();
    expect(r.truncated).toEqual([]);
    expect(r.notices[0]).toMatchObject({ reason: 'writer-unknown', killed: [] });
  });

  test('stopped while a scan runs, it does not start another', async () => {
    let scans = 0;
    const scanning = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<number[]>();
    const r = rig({ intervalMs: 1 }, {
      findWriters: () => {
        scans++;
        scanning.resolve();
        return gate.promise;
      },
    });
    r.state.size = 3 * GB;
    r.dog.start();
    await scanning.promise;
    r.dog.stop();
    gate.resolve([]);
    await new Promise(resolve => setImmediate(resolve));
    expect(r.dog).toMatchObject({ timer: null });
    expect(scans).toBe(1);
  });

  test('no writer found: reported as such, file not trimmed', async () => {
    const r = rig();
    r.state.size = 3 * GB;
    r.state.writers = [];
    await r.dog.tick();
    expect(r.truncated).toEqual([]);
    expect(r.notices[0].reason).toBe('writer-unknown');
    expect(describeStopped(r.notices[0]).body).toContain('delete /t/a.output');
  });

  test('switched off, it does nothing', async () => {
    const r = rig({ enabled: false });
    r.state.size = 3 * GB;
    await r.dog.tick();
    expect(r.notices).toEqual([]);
  });

  test('notice names session, task and size with the head of the file', async () => {
    const r = rig();
    r.state.size = 3 * GB;
    await r.dog.tick();
    const { title, body } = describeStopped(r.notices[0]);
    expect(title).toContain('Work');
    expect(body).toContain('Task a');
    expect(body).toContain('3072.0 MB'.replace('.0', ''));
    expect(body).toContain('Traceback | OSError');
  });
});

describe('config', () => {
  test('preferences override defaults; junk keeps them', () => {
    const c = readConfig(k => ({ outputWatchdogCapMb: '512', outputWatchdogWindowSec: 'x', outputWatchdogEnabled: 'false' } as Record<string, string>)[k] ?? null);
    expect(c.capBytes).toBe(512 * MB);
    expect(c.windowMs).toBe(DEFAULT_CONFIG.windowMs);
    expect(c.enabled).toBe(false);
  });

  test('the interval stays within what a timer can hold', () => {
    const every = (sec: string) => readConfig(k => (k === 'outputWatchdogIntervalSec' ? sec : null)).intervalMs;
    expect([every('0.001'), every('45'), every('3000000')]).toEqual([5_000, 45_000, 3_600_000]);
  });
});

describe('listing', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test('lists known sessions only and never follows a link', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
    dirs.push(tmp);
    const root = path.join(tmp, 'claude');
    const mk = (hash: string, sid: string, name: string, body: string) => {
      const t = path.join(root, hash, sid, 'tasks');
      fs.mkdirSync(t, { recursive: true });
      fs.writeFileSync(path.join(t, name), body);
    };
    mk('h1', 'c1', 'a.output', 'hello');
    mk('h1', 'c1', 'a.txt', 'ignored');
    mk('h1', 'other', 'b.output', 'not ours');
    // A session folder that is only a link to elsewhere must not be entered.
    const elsewhere = path.join(tmp, 'elsewhere', 'tasks');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'z.output'), 'behind a link');
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(root, 'h1', 'c2'), 'junction');
    // And a file that is a link is not read as output.
    fs.symlinkSync(path.join(elsewhere, 'z.output'), path.join(root, 'h1', 'c1', 'tasks', 'l.output'));

    const found = listOutputFiles(root, new Set(['c1', 'c2']));
    expect(found.map(f => f.taskId)).toEqual(['a']);
    expect(found[0].size).toBe(5);
  });

  test('a tasks folder that is itself a link is not entered', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
    dirs.push(tmp);
    fs.mkdirSync(path.join(tmp, 'claude', 'h1', 'c1'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    fs.writeFileSync(path.join(tmp, 'elsewhere', 'z.output'), 'behind a link');
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(tmp, 'claude', 'h1', 'c1', 'tasks'), 'junction');
    expect(listOutputFiles(path.join(tmp, 'claude'), new Set(['c1']))).toEqual([]);
  });

  test('the root is where Claude Code writes on each platform', () => {
    expect(outputRoot('darwin', {}, 501)).toBe(path.join('/tmp', 'claude-501'));
    expect(outputRoot('linux', { CLAUDE_CODE_TMPDIR: '/work' }, 1000)).toBe(path.join('/work', 'claude-1000'));
    expect(outputRoot('win32', {}, 0)).toBe(path.join(os.tmpdir(), 'claude'));
  });

  test('a missing root is empty', () => {
    expect(listOutputFiles('/nonexistent-wd-root', new Set(['c1']))).toEqual([]);
  });
});

describe('finding the writer', () => {
  test('lsof output keeps only writers', () => {
    expect(parseLsofWriters('p300\nar\np301\nf1\naw\nf2\naw\np302\nau\n')).toEqual([301, 302]);
  });

  test('windows pick: holders born with the file, not the older agent, the pty or the app', () => {
    const holders = [
      { pid: 100, startMs: 0 }, // the pty
      { pid: 110, startMs: 1_000 }, // the agent, reading the file
      { pid: 120, startMs: 500_000 },
      { pid: 130, startMs: 500_900 },
      { pid: 140, startMs: 500_400 }, // the app itself
    ];
    expect(pickHolders(holders, 500_500, [140, 100]).sort()).toEqual([120, 130]);
  });

  test('windows pick: a holder just under the clock slack counts, one long before does not', () => {
    expect(pickHolders([{ pid: 50, startMs: 499_600 }, { pid: 60, startMs: 400_000 }], 500_000, [null])).toEqual([50]);
  });

  test('windows holders parse, ignoring noise; the command is encoded for PowerShell', () => {
    expect(parseHolders('1234 1700000000000\r\nnoise\n5678 1700000000500\n')).toEqual([
      { pid: 1234, startMs: 1700000000000 },
      { pid: 5678, startMs: 1700000000500 },
    ]);
    const script = Buffer.from(restartManagerCommand(), 'base64').toString('utf16le');
    expect(script).toContain('RmGetList');
    // Neither compiles: a line break inside a C# literal, or a FILETIME that two namespaces offer.
    expect(script).toContain(String.raw`.Append('\n')`);
    expect(script).toContain('using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;');
    expect(script).not.toContain('using System.Runtime.InteropServices.ComTypes;');
  });
});
