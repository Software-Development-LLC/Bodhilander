/**
 * PtyManager launch-failure detection + install-pty lifecycle tests.
 *
 * node-pty and every DB-backed dependency are mocked; the pty is a hand-fed
 * fake whose onData/onExit callbacks the tests drive directly. Covers:
 * - the one-shot providerHint gate and its 15s window cutoff,
 * - failure signatures surviving a chatty startup (dedicated launch buffer)
 *   and pty chunk splits,
 * - createInstallSession's deferred emission, prime flush, and
 *   exit-before-prime flush,
 * - pty identity (#164): a superseded pty's late exit/output must not touch
 *   the replacement bound to its id, kill() settles off the real exit and
 *   coalesces per id, and the silent resume-failure respawn inherits the last
 *   known size instead of dropping back to 80x24,
 * - the kill force path, on an injectable grace: a pty trapping the graceful
 *   signal is reaped by SIGKILL, and a graceful kill that throws rejects the
 *   caller while the armed reaper still escalates,
 * - live-account publication (#165) for a provider without account support.
 *
 * Run with: bun test src/main/__tests__
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Database } from 'bun:sqlite';
import { ProviderInstallHint } from '../../shared/types';
import { freshDb } from '../transfer/__tests__/db-fixture';

interface FakePty {
  pid: number;
  spawnFile: string;
  spawnArgs: string[];
  /** Options node-pty was spawned with — the initial cols/rows live here (#164). */
  spawnOpts: { cols: number; rows: number; env?: Record<string, string> };
  dataCb: ((data: string) => void) | null;
  exitCb: ((event: { exitCode: number; signal?: number }) => void) | null;
  /** Signals delivered through the handle; undefined is the default kill(). */
  killSignals: (string | undefined)[];
  destroyed: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (event: { exitCode: number; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  destroy(): void;
}

const spawned: FakePty[] = [];

function fakeSpawn(file: string, args: string[], opts: FakePty['spawnOpts']): FakePty {
  const p: FakePty = {
    pid: 1000 + spawned.length,
    spawnFile: file,
    spawnArgs: args,
    spawnOpts: opts,
    dataCb: null,
    exitCb: null,
    killSignals: [],
    destroyed: 0,
    destroy() { p.destroyed++; },
    onData(cb) { p.dataCb = cb; },
    onExit(cb) { p.exitCb = cb; },
    write() {},
    resize() {},
    kill(signal?: string) {
      p.killSignals.push(signal);
      p.exitCb?.({ exitCode: 0 });
    },
  };
  spawned.push(p);
  return p;
}

// Mock discipline: bun's mock.module patches a specifier for the whole test
// process, so ONLY mock modules that no other test file exercises for real
// (node-pty, electron-log) or that are mocked with a compatible shape
// elsewhere (electron, preferences, shell-detector). The provider registry,
// sessions repository, accounts repository, account resolver, and key-vault
// are used REAL — resolve.test/sessions.test/accounts.test/key-vault.test
// cover them — which works because these tests run codex, a passthrough
// provider whose capabilities are all false, so no DB-backed function is ever
// called. The accounts repository in particular must NOT be mocked here:
// repositories/__tests__/accounts.test.ts tests it for real, and a mock
// registered by this file would silently become that file's subject.
mock.module('node-pty', () => ({ spawn: fakeSpawn }));
mock.module('electron-log', () => ({
  default: { info() {}, warn() {}, error() {} },
}));
// Only the claude spawn below writes under userData (its hook script).
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'bodhi-pty-userdata-'));
mock.module('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: { isEncryptionAvailable: () => false },
}));
// codex never reaches the database; the claude resume spec seeds its own.
let db: Database = freshDb();
mock.module('../database', () => ({ getDatabase: () => db }));
// null (not '') so the real key-vault sees "no key stored / opt-in off".
mock.module('../repositories/preferences', () => ({
  getPreference: () => null,
  setPreference: () => {},
  deletePreference: () => {},
}));
// Any real, existing executable path works — the pty spawn is mocked.
const defaultShellInfo = { shell: process.execPath, args: ['-l', '-i'], isWSL: false };
let shellInfoStub = defaultShellInfo;
mock.module('../shell-detector', () => ({
  detectShell: () => shellInfoStub,
}));

const realPlatform = process.platform;
const realSystemRoot = process.env.SystemRoot;
function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

const { PtyManager } = await import('../pty-manager');
const { getProvider } = await import('../providers');
const codexProvider = getProvider('codex');

const realDateNow = Date.now;
const cwd = os.homedir();

beforeEach(() => {
  spawned.length = 0;
});

afterEach(() => {
  Date.now = realDateNow;
  setPlatform(realPlatform);
  shellInfoStub = defaultShellInfo;
  if (realSystemRoot === undefined) delete process.env.SystemRoot;
  else process.env.SystemRoot = realSystemRoot;
});

afterAll(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

function createAgentSession(manager: InstanceType<typeof PtyManager>, id = 'session-1') {
  const hints: ProviderInstallHint[] = [];
  manager.on('providerHint', (hint: ProviderInstallHint) => hints.push(hint));
  manager.createSession(id, cwd, true, 'codex');
  const ptyProc = spawned[spawned.length - 1];
  return { hints, ptyProc };
}

describe('checkSpawnFailure (via session data flow)', () => {
  test('emits providerHint once for a broken-install signature, then never again', () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    ptyProc.dataCb!('Error: spawn /opt/homebrew/lib/node_modules/@openai/codex/vendor/codex ENOENT\n');
    expect(hints.length).toBe(1);
    expect(hints[0]).toMatchObject({
      sessionId: 'session-1',
      providerId: 'codex',
      command: 'codex',
      kind: 'broken',
      installCommand: codexProvider.setup.installCommand!,
    });

    // Same signature again — the one-shot gate holds.
    ptyProc.dataCb!('Error: spawn /x/y ENOENT\n');
    ptyProc.dataCb!('zsh: command not found: codex\n');
    expect(hints.length).toBe(1);
  });

  test("classifies 'missing' from shell command-not-found output", () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    ptyProc.dataCb!('zsh: command not found: codex\n');
    expect(hints.length).toBe(1);
    expect(hints[0].kind).toBe('missing');
  });

  test('matches a signature split across pty data chunks', () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    ptyProc.dataCb!('zsh: command not fo');
    expect(hints.length).toBe(0);
    ptyProc.dataCb!('und: codex\n');
    expect(hints.length).toBe(1);
  });

  test('still fires when a chatty startup precedes the failure line (larger than the 100KB scrollback trim)', () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    // 150KB of benign output — enough that scrollbackBuffer's tail trim has
    // discarded the head. The dedicated launch buffer must still catch the
    // failure line that follows.
    const chunk = 'installing dependencies .'.repeat(41); // ~1KB
    for (let i = 0; i < 150; i++) {
      ptyProc.dataCb!(chunk);
    }
    expect(hints.length).toBe(0);

    ptyProc.dataCb!('\nError: spawn /opt/homebrew/lib/node_modules/@openai/codex/vendor/codex ENOENT\n');
    expect(hints.length).toBe(1);
    expect(hints[0].kind).toBe('broken');
  });

  test('ignores failure signatures after the 15s window (agent output, not a launch failure)', () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    Date.now = () => realDateNow() + 20_000;
    ptyProc.dataCb!('Error: spawn /some/tool ENOENT\n');
    expect(hints.length).toBe(0);
  });

  test('resolves the hint against the current shell: native Windows gets the PowerShell installer', () => {
    setPlatform('win32');
    const manager = new PtyManager();
    const hints: ProviderInstallHint[] = [];
    manager.on('providerHint', (hint: ProviderInstallHint) => hints.push(hint));
    manager.createSession('session-kimi', cwd, true, 'kimi');
    const ptyProc = spawned[spawned.length - 1];

    ptyProc.dataCb!("'kimi' is not recognized as an internal or external command\n");
    expect(hints.length).toBe(1);
    expect(hints[0].installHint).toBe('irm https://code.kimi.com/kimi-code/install.ps1 | iex');
    expect(hints[0].installCommand).toBe('irm https://code.kimi.com/kimi-code/install.ps1 | iex');
  });

  test('resolves the hint to the POSIX installer under WSL', () => {
    setPlatform('win32');
    shellInfoStub = { ...defaultShellInfo, isWSL: true };
    const manager = new PtyManager();
    const hints: ProviderInstallHint[] = [];
    manager.on('providerHint', (hint: ProviderInstallHint) => hints.push(hint));
    manager.createSession('session-kimi', cwd, true, 'kimi');
    const ptyProc = spawned[spawned.length - 1];

    ptyProc.dataCb!('bash: kimi: command not found\n');
    expect(hints.length).toBe(1);
    expect(hints[0].installCommand).toBe('curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash');
  });

  test('normal startup output emits nothing', () => {
    const manager = new PtyManager();
    const { hints, ptyProc } = createAgentSession(manager);

    ptyProc.dataCb!('OpenAI Codex v0.48.2\nHow can I help?\n');
    expect(hints.length).toBe(0);
  });
});

describe('createInstallSession', () => {
  test('wraps the install command in the user shell', () => {
    const manager = new PtyManager();
    manager.createInstallSession('__install-codex', 'npm install -g --force @openai/codex');

    const ptyProc = spawned[0];
    expect(ptyProc.spawnFile).toBe(process.execPath);
    expect(ptyProc.spawnArgs[ptyProc.spawnArgs.length - 1]).toBe('npm install -g --force @openai/codex');
  });

  test('a powershell command runs in a configured PowerShell as-is', () => {
    setPlatform('win32');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bodhi-pwsh-'));
    const pwsh = path.join(dir, 'PowerShell', 'pwsh.exe');
    fs.mkdirSync(path.dirname(pwsh));
    fs.writeFileSync(pwsh, '');
    shellInfoStub = { shell: pwsh, args: [], isWSL: false };
    try {
      new PtyManager().createInstallSession('__install-kimi', 'irm x | iex', { powershell: true });
      expect(spawned[0].spawnFile).toBe(pwsh);
      expect(spawned[0].spawnArgs).toEqual(['-NoLogo', '-Command', 'irm x | iex']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a powershell command from a non-PowerShell shell spawns Windows PowerShell directly', () => {
    setPlatform('win32');
    const systemRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bodhi-sysroot-'));
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    fs.mkdirSync(path.dirname(powershell), { recursive: true });
    fs.writeFileSync(powershell, '');
    process.env.SystemRoot = systemRoot;
    try {
      new PtyManager().createInstallSession('__install-kimi', 'irm x | iex', { powershell: true });
      expect(spawned[0].spawnFile).toBe(powershell);
      expect(spawned[0].spawnArgs).toEqual(['-NoLogo', '-Command', 'irm x | iex']);
    } finally {
      fs.rmSync(systemRoot, { recursive: true, force: true });
    }
  });

  test('a missing Windows PowerShell throws before any install session exists', () => {
    setPlatform('win32');
    process.env.SystemRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bodhi-empty-sysroot-'));
    const manager = new PtyManager();
    try {
      expect(() => manager.createInstallSession('__install-kimi', 'irm x | iex', { powershell: true }))
        .toThrow(/PowerShell not found/);
      expect(spawned.length).toBe(0);
      expect(manager.getSession('__install-kimi')).toBeUndefined();
    } finally {
      fs.rmSync(process.env.SystemRoot, { recursive: true, force: true });
    }
  });

  test('a WSL shell never hands a command to PowerShell', () => {
    setPlatform('win32');
    shellInfoStub = { ...defaultShellInfo, args: ['-d', 'Ubuntu'], isWSL: true };
    new PtyManager().createInstallSession('__install-kimi', 'curl x | bash', { powershell: true });
    expect(spawned[0].spawnFile).toBe('wsl.exe');
    expect(spawned[0].spawnArgs).toEqual(['-d', 'Ubuntu', '--', 'bash', '-c', 'curl x | bash']);
  });

  test('defers output until primed, then streams live', () => {
    const manager = new PtyManager();
    const events: Array<{ id: string; data: string }> = [];
    manager.on('data', (e: { id: string; data: string }) => events.push(e));

    manager.createInstallSession('__install-codex', 'npm install -g x');
    const ptyProc = spawned[0];

    ptyProc.dataCb!('resolving packages...\n');
    expect(events.length).toBe(0); // held until prime

    manager.primePty('__install-codex');
    expect(events).toEqual([{ id: '__install-codex', data: 'resolving packages...\n' }]);

    ptyProc.dataCb!('added 1 package\n');
    expect(events.length).toBe(2);
    expect(events[1].data).toBe('added 1 package\n');
  });

  test('flushes buffered output when the pty exits before being primed', () => {
    const manager = new PtyManager();
    const events: Array<{ id: string; data: string }> = [];
    const exits: Array<{ id: string; exitCode: number }> = [];
    manager.on('data', (e: { id: string; data: string }) => events.push(e));
    manager.on('exit', (e: { id: string; exitCode: number }) => exits.push(e));

    manager.createInstallSession('__install-codex', 'npm install -g x');
    const ptyProc = spawned[0];

    ptyProc.dataCb!('npm ERR! network unreachable\n');
    ptyProc.exitCb!({ exitCode: 1 });

    // The fast failure is not a blank box: buffered output flushes first.
    expect(events).toEqual([{ id: '__install-codex', data: 'npm ERR! network unreachable\n' }]);
    expect(exits).toEqual([{ id: '__install-codex', exitCode: 1 }]);
    expect(manager.getSession('__install-codex')).toBeUndefined();
  });
});

describe('resize (dynamic sizing)', () => {
  test('drives the pty and fans out a resize event; skips no-op resizes', () => {
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    const calls: Array<[number, number]> = [];
    ptyProc.resize = (c: number, r: number) => calls.push([c, r]);
    const events: Array<{ id: string; cols: number; rows: number }> = [];
    manager.on('resize', (e: { id: string; cols: number; rows: number }) => events.push(e));

    manager.resize('session-1', 100, 40);
    expect(calls).toEqual([[100, 40]]);
    expect(events).toEqual([{ id: 'session-1', cols: 100, rows: 40 }]);

    // A no-op resize (same dimensions) must not churn the pty or re-emit — other
    // viewers shouldn't get a redundant terminal:size.
    manager.resize('session-1', 100, 40);
    expect(calls.length).toBe(1);
    expect(events.length).toBe(1);

    manager.resize('session-1', 80, 24);
    expect(events.length).toBe(2);
    expect(events[1]).toEqual({ id: 'session-1', cols: 80, rows: 24 });
  });

  test('resizing an unknown session is a no-op (no throw, no event)', () => {
    const manager = new PtyManager();
    const events: unknown[] = [];
    manager.on('resize', (e) => events.push(e));
    manager.resize('does-not-exist', 100, 40);
    expect(events).toEqual([]);
  });
});

describe('pty identity (#164)', () => {
  /**
   * The restart shape that lost conversations: kill the pty, spawn a
   * replacement under the SAME id, and only then let the old process die.
   * `neutraliseKill` stops the fake dying synchronously so the test controls
   * when the late exit lands — which is the whole point of the scenario.
   */
  function killThenRespawn(manager: InstanceType<typeof PtyManager>, id = 'session-1') {
    createAgentSession(manager, id);
    const first = spawned[0];
    first.kill = () => {};
    const killed = manager.kill(id);
    manager.createSession(id, cwd, true, 'codex');
    return { first, second: spawned[1], killed };
  }

  test('a late zero-code exit from a killed pty leaves its replacement alone', async () => {
    const manager = new PtyManager();
    const exits: Array<{ id: string; exitCode: number }> = [];
    manager.on('exit', (e: { id: string; exitCode: number }) => exits.push(e));

    const { first, second, killed } = killThenRespawn(manager);
    first.exitCb!({ exitCode: 0 });

    const live = manager.getSession('session-1');
    expect(live).toBeDefined();
    expect(live!.pty).toBe(second as unknown as typeof live.pty);
    expect(exits).toEqual([]);
    expect(spawned.length).toBe(2);
    // Resolves off the real exit, not a timer — no clock is advanced here.
    await killed;
  });

  test('a late non-zero exit from a killed pty neither respawns nor emits exit', async () => {
    const manager = new PtyManager();
    const exits: Array<{ id: string; exitCode: number }> = [];
    manager.on('exit', (e: { id: string; exitCode: number }) => exits.push(e));

    const { first, second, killed } = killThenRespawn(manager);
    // Non-zero inside the resume-failure window is the branch that used to
    // clear the replacement's conversation UUID and spawn a third pty.
    first.exitCb!({ exitCode: 1 });

    expect(spawned.length).toBe(2);
    expect(manager.getSession('session-1')!.pty).toBe(second as unknown as never);
    expect(exits).toEqual([]);
    await killed;
  });

  test('stale output from a superseded pty never reaches its replacement', async () => {
    const manager = new PtyManager();
    const events: Array<{ id: string; data: string }> = [];
    manager.on('data', (e: { id: string; data: string }) => events.push(e));

    const { first, killed } = killThenRespawn(manager);
    first.dataCb!('STALE-BYTES');

    expect(events.some(e => e.data.includes('STALE-BYTES'))).toBe(false);
    expect(manager.getBuffer('session-1')).not.toContain('STALE-BYTES');

    first.exitCb!({ exitCode: 0 });
    await killed;
  });

  test('kill() coalesces so a second caller waits on the same exit', async () => {
    const manager = new PtyManager();
    createAgentSession(manager);
    const first = spawned[0];
    first.kill = () => {};

    // The renderer's restart kills from both the effect cleanup and the
    // restart effect; the second caller must join the first teardown rather
    // than see an empty map and conclude the process is already gone.
    const a = manager.kill('session-1');
    const b = manager.kill('session-1');

    let settled = 0;
    const aSettled = a.then(() => { settled++; });
    const bSettled = b.then(() => { settled++; });

    first.exitCb!({ exitCode: 0 });
    await Promise.all([aSettled, bSettled]);
    expect(settled).toBe(2);
  });

  test('the resume-failure respawn keeps the last known size', () => {
    const manager = new PtyManager();
    const exits: unknown[] = [];
    manager.on('exit', (e) => exits.push(e));
    createAgentSession(manager);
    manager.resize('session-1', 120, 40);

    // Only claude declares capabilities.resume, and reaching for it here would
    // drag in the real sessions repo + account resolver this file may not mock.
    // Flipping the flag on the live session reaches the same branch.
    const live = manager.getSession('session-1')! as unknown as { resumeAttempted: boolean };
    live.resumeAttempted = true;

    spawned[0].exitCb!({ exitCode: 1 });

    expect(spawned.length).toBe(2);
    expect(spawned[1].spawnOpts.cols).toBe(120);
    expect(spawned[1].spawnOpts.rows).toBe(40);
    expect(manager.getSize('session-1')).toEqual({ cols: 120, rows: 40 });
    // The fallback is deliberately silent — the renderer must not see a stop.
    expect(exits).toEqual([]);
  });

  test('a second create for a live session id is refused instead of orphaning the first pty', () => {
    const manager = new PtyManager();
    createAgentSession(manager);

    // Overwriting the map entry left the displaced Claude Code running with
    // nothing holding a handle to it: the identity guard swallows its exit and
    // drops its output, so it would leak silently for the life of the app.
    expect(() => manager.createSession('session-1', cwd, true, 'codex')).toThrow(/already has a running pty/);
    expect(spawned.length).toBe(1);
    expect(manager.getSession('session-1')!.pty).toBe(spawned[0] as unknown as never);
  });

  test('a resume failure keeps the conversation when its transcript was staged', () => {
    const manager = new PtyManager();
    const exits: Array<{ id: string; exitCode: number }> = [];
    manager.on('exit', (e: { id: string; exitCode: number }) => exits.push(e));
    createAgentSession(manager);

    // Same reach-in as the size test above: only claude declares
    // capabilities.accounts, and launching it here would drag in the real
    // sessions repo and account resolver this file deliberately does not mock.
    const live = manager.getSession('session-1')! as unknown as {
      resumeAttempted: boolean;
      transcriptStaged: string;
    };
    live.resumeAttempted = true;
    live.transcriptStaged = 'carried';

    spawned[0].exitCb!({ exitCode: 1 });

    // The transcript is demonstrably in the dir this pty launched under, so the
    // non-zero exit is evidence of something else — a bad key, a broken MCP
    // entry, a shell rc — and must not cost the user their conversation id.
    expect(spawned.length).toBe(1);
    expect(exits).toEqual([{ id: 'session-1', exitCode: 1, signal: null, unexpected: true }]);
  });

  test('a resume failure whose transcript is nowhere still respawns fresh', () => {
    const manager = new PtyManager();
    const exits: unknown[] = [];
    manager.on('exit', (e) => exits.push(e));
    createAgentSession(manager);

    const live = manager.getSession('session-1')! as unknown as {
      resumeAttempted: boolean;
      transcriptStaged: string;
    };
    live.resumeAttempted = true;
    live.transcriptStaged = 'missing';

    spawned[0].exitCb!({ exitCode: 1 });

    // Searched every known config dir and found nothing: the stored id really
    // is unusable, and BDHLNDR-9's silent restart is the recovery.
    expect(spawned.length).toBe(2);
    expect(exits).toEqual([]);
  });

  test('a resume failure that starts fresh tells the user in the terminal (#364)', () => {
    const manager = new PtyManager();
    const out: string[] = [];
    manager.on('data', (e: { id: string; data: string }) => out.push(e.data));
    createAgentSession(manager);

    const live = manager.getSession('session-1')! as unknown as {
      resumeAttempted: boolean;
      transcriptStaged: string;
    };
    live.resumeAttempted = true;
    live.transcriptStaged = 'missing';

    spawned[0].exitCb!({ exitCode: 1 });

    expect(spawned.length).toBe(2);
    expect(out.join('')).toMatch(/could not resume the previous conversation.*exit code 1.*new conversation/);
    expect(manager.getSession('session-1')!.scrollbackBuffer).toMatch(/new conversation/);
  });

  test('createSession honours an explicit initial size', () => {
    const manager = new PtyManager();
    manager.createSession('s2', cwd, true, 'codex', { cols: 100, rows: 30 });

    expect(spawned[0].spawnOpts.cols).toBe(100);
    expect(spawned[0].spawnOpts.rows).toBe(30);
    expect(manager.getSize('s2')).toEqual({ cols: 100, rows: 30 });
  });
});

describe('kill() force path (injectable grace)', () => {
  // The escalation branch is POSIX (win32 shells out to taskkill instead).
  const posixTest = process.platform === 'win32' ? test.skip : test;

  posixTest('a pty that traps the graceful signal is SIGKILLed and the waiter still resolves', async () => {
    const manager = new PtyManager({ killGraceMs: 5 });
    createAgentSession(manager);
    const proc = spawned[0];
    // Records the signals but never exits — the timer is the only way out.
    proc.kill = (signal?: string) => { proc.killSignals.push(signal); };

    await manager.kill('session-1');

    expect(proc.killSignals).toEqual([undefined, 'SIGKILL']);
  });

  posixTest('a graceful kill that throws rejects the caller but leaves the reaper armed', async () => {
    const manager = new PtyManager({ killGraceMs: 5 });
    createAgentSession(manager);
    const proc = spawned[0];
    proc.kill = (signal?: string) => {
      if (signal === undefined) throw new Error('native handle already gone');
      proc.killSignals.push(signal);
    };

    await expect(manager.kill('session-1')).rejects.toThrow('native handle already gone');
    // The map slot emptied before the throw, so a caller that catches can
    // retry its own work without tripping over a phantom live session.
    expect(manager.getSession('session-1')).toBeUndefined();

    // The force timer armed ahead of the signal still escalates and reaps.
    await new Promise((r) => setTimeout(r, 20));
    expect(proc.killSignals).toEqual(['SIGKILL']);
    // The drained teardown released its pending entry: a follow-up kill
    // resolves immediately instead of joining a settled waiter.
    await manager.kill('session-1');
  });
});

describe('serialized teardown', () => {
  const posixTest = process.platform === 'win32' ? test.skip : test;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  /** Sessions whose ptys record signals but exit only when the test says so. */
  function createHeld(manager: InstanceType<typeof PtyManager>, ids: string[]): FakePty[] {
    return ids.map((id) => {
      createAgentSession(manager, id);
      const proc = spawned[spawned.length - 1];
      proc.kill = (signal?: string) => { proc.killSignals.push(signal); };
      return proc;
    });
  }

  test.each([['win32', true], ['darwin', false], ['linux', false]])(
    'on %s, serialization defaults to %p',
    async (platform, serialized) => {
      const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        const manager = new PtyManager({ killGraceMs: 10_000 });
        const [p1, p2] = createHeld(manager, ['s1', 's2']);
        const kills = [manager.kill('s1'), manager.kill('s2')];
        await flush();
        expect(p2.killSignals).toStrictEqual(serialized ? [] : [undefined]);
        p1.exitCb!({ exitCode: 0 });
        await flush();
        p2.exitCb!({ exitCode: 0 });
        await Promise.all(kills);
      } finally {
        Object.defineProperty(process, 'platform', realPlatform);
      }
    },
  );

  test('the next pty is not signalled until the previous one exits', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p1, p2] = createHeld(manager, ['s1', 's2']);

    const k1 = manager.kill('s1');
    const k2 = manager.kill('s2');
    await flush();
    expect(p1.killSignals).toStrictEqual([undefined]);
    expect(p2.killSignals).toStrictEqual([]);
    // Both leave the map at once, so nothing writes to a pty queued for death.
    expect(manager.getSession('s2')).toBeUndefined();

    p1.exitCb!({ exitCode: 0 });
    await flush();
    expect(p2.killSignals).toStrictEqual([undefined]);

    p2.exitCb!({ exitCode: 0 });
    await Promise.all([k1, k2]);
  });

  test('a queued pty that exits on its own is never signalled', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p1, p2] = createHeld(manager, ['s1', 's2']);

    const k1 = manager.kill('s1');
    const k2 = manager.kill('s2');
    await flush();
    p2.exitCb!({ exitCode: 0 });
    p1.exitCb!({ exitCode: 0 });
    await Promise.all([k1, k2]);

    expect(p2.killSignals).toStrictEqual([]);
  });

  // A stuck pty reaches the force path, which is taskkill on win32.
  posixTest('a pty that never exits releases the queue after the bound', async () => {
    const manager = new PtyManager({ killGraceMs: 200, serializeTeardown: true });
    const [p1, p2] = createHeld(manager, ['s1', 's2']);

    void manager.kill('s1');
    const k2 = manager.kill('s2');
    await new Promise((r) => setTimeout(r, 300));
    // The force path has fired for p1, but the queue still waits on its exit.
    expect(p1.killSignals).toStrictEqual([undefined, 'SIGKILL']);
    expect(p2.killSignals).toStrictEqual([]);

    await new Promise((r) => setTimeout(r, 300));
    expect(p2.killSignals[0]).toBeUndefined();
    expect(p2.killSignals.length).toBeGreaterThan(0);
    p2.exitCb!({ exitCode: 0 });
    await k2;
  });

  test('a graceful kill that throws rejects its caller only once the queue drains', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p0, p1, p2] = createHeld(manager, ['s0', 's1', 's2']);
    p1.kill = () => { throw new Error('native handle already gone'); };

    void manager.kill('s0');
    let rejection: unknown = null;
    const k1 = manager.kill('s1').catch((err) => { rejection = err; });
    const k2 = manager.kill('s2');

    p0.exitCb!({ exitCode: 0 });
    await flush();
    p1.exitCb!({ exitCode: 0 });
    await flush();
    // The queue moved past the throw, and the caller is still held behind it.
    expect(p2.killSignals).toStrictEqual([undefined]);
    expect(rejection).toBeNull();

    p2.exitCb!({ exitCode: 0 });
    await Promise.all([k1, k2]);
    expect((rejection as Error).message).toBe('native handle already gone');
  });

  test('killing an id with nothing to tear down does not wait on the queue', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p1] = createHeld(manager, ['s1']);
    void manager.kill('s1');

    await manager.kill('never-spawned');
    expect(p1.killSignals).toStrictEqual([undefined]);
    p1.exitCb!({ exitCode: 0 });
  });

  test('killAll signals every pty before any exits, bypassing the queue', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const procs = createHeld(manager, ['s1', 's2', 's3']);

    let done = false;
    const all = manager.killAll().then(() => { done = true; });
    await flush();
    expect(procs.map((p) => p.killSignals)).toStrictEqual([[undefined], [undefined], [undefined]]);
    expect(done).toBe(false);

    for (const p of procs) p.exitCb!({ exitCode: 0 });
    await all;
    expect(done).toBe(true);
  });

  test('killAll signals ptys still waiting in the queue and waits for them', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p1, p2, p3] = createHeld(manager, ['s1', 's2', 's3']);
    void manager.kill('s1');
    void manager.kill('s2');
    await flush();
    expect(p2.killSignals).toStrictEqual([]);

    let done = false;
    const all = manager.killAll().then(() => { done = true; });
    await flush();
    expect([p1, p2, p3].map((p) => p.killSignals)).toStrictEqual([[undefined], [undefined], [undefined]]);

    p1.exitCb!({ exitCode: 0 });
    p3.exitCb!({ exitCode: 0 });
    await flush();
    expect(done).toBe(false);
    p2.exitCb!({ exitCode: 0 });
    await all;
    // Its turn in the queue comes later and must not signal it twice.
    await flush();
    expect(p2.killSignals).toStrictEqual([undefined]);
  });

  test('a kill resolves, and so frees its id to respawn, only once the queue drains', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: true });
    const [p1, p2] = createHeld(manager, ['s1', 's2']);
    const resolved: string[] = [];
    void manager.kill('s1').then(() => resolved.push('first'));
    void manager.kill('s2');
    // The renderer's second, coalesced kill for the same id.
    void manager.kill('s1').then(() => resolved.push('joined'));

    p1.exitCb!({ exitCode: 0 });
    await flush();
    expect(resolved).toStrictEqual([]);

    p2.exitCb!({ exitCode: 0 });
    await flush();
    expect(resolved.sort()).toStrictEqual(['first', 'joined']);
  });

  test('without serialization every pty is signalled at once', async () => {
    const manager = new PtyManager({ killGraceMs: 10_000, serializeTeardown: false });
    const [p1, p2] = createHeld(manager, ['s1', 's2']);

    const kills = [manager.kill('s1'), manager.kill('s2')];
    expect(p1.killSignals).toStrictEqual([undefined]);
    expect(p2.killSignals).toStrictEqual([undefined]);
    p1.exitCb!({ exitCode: 0 });
    p2.exitCb!({ exitCode: 0 });
    await Promise.all(kills);
  });
});

describe('live account bindings (#165)', () => {
  test('no binding is published for a provider without account support', () => {
    const manager = new PtyManager();
    const bindings: Array<{ id: string; binding: unknown }> = [];
    manager.on('liveAccount', (e: { id: string; binding: unknown }) => bindings.push(e));

    manager.createSession('session-1', cwd, true, 'codex');

    // codex never reads CLAUDE_CONFIG_DIR, so "running under ~/.claude" would
    // be a lie rather than a default.
    expect(manager.getLiveAccounts()).toEqual({});
    expect(bindings).toEqual([{ id: 'session-1', binding: null }]);
  });
});

describe('getSerializedBuffer (rendered-text history)', () => {
  test('returns resolved text of the scrollback, keeping content that scrolled off', async () => {
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    ptyProc.dataCb!('\x1b[32mhello\x1b[0m world\r\n');
    for (let i = 0; i < 40; i++) ptyProc.dataCb!(`line ${i}\r\n`);

    const text = await manager.getSerializedBuffer('session-1');
    expect(text.length).toBeGreaterThan(0);
    expect(text).toContain('hello');
    // "line 5" scrolled off the 24-row screen — it must survive in the serialized
    // scrollback (this is the history a phone reads).
    expect(text).toContain('line 5');
  });

  test('returns empty string for an unknown session', async () => {
    const manager = new PtyManager();
    expect(await manager.getSerializedBuffer('nope')).toBe('');
  });
});

/**
 * #169. A shared session replays the window since someone was let in — not the
 * whole scrollback, which would hand over what was on screen before the
 * decision to share, and not nothing, which wipes the guest's view every time
 * they come back to it.
 */
describe('getSerializedBufferSince (the window a guest is entitled to)', () => {
  test('replays from the mark onward and nothing before it', async () => {
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    ptyProc.dataCb!('SECRET BEFORE THE SHARE\r\n');

    const mark = manager.scrollbackMark('session-1')!;
    ptyProc.dataCb!('watched output\r\n');

    const text = await manager.getSerializedBufferSince('session-1', mark);
    expect(text).toContain('watched output');
    expect(text).not.toContain('SECRET BEFORE THE SHARE');
  });

  test('a mark taken at the current position replays nothing', async () => {
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    ptyProc.dataCb!('already on screen\r\n');

    const text = await manager.getSerializedBufferSince('session-1', manager.scrollbackMark('session-1')!);
    expect(text).toBe('');
  });

  test('a mark the scrollback cap has evicted yields what survives, never more', async () => {
    // The mark counts characters ever produced, so it stays resolvable after a
    // trim; an index into the buffer would silently point somewhere else and
    // replay content from before the share.
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    ptyProc.dataCb!('EVICTED FIRST LINE\r\n');
    const mark = manager.scrollbackMark('session-1')!;
    // Push past the 2MB cap plus its 25% slack so the trim actually runs.
    for (let i = 0; i < 40; i++) ptyProc.dataCb!('x'.repeat(100 * 1024));
    ptyProc.dataCb!('\r\nlast line\r\n');

    const text = await manager.getSerializedBufferSince('session-1', mark);
    expect(text).toContain('last line');
    expect(text).not.toContain('EVICTED FIRST LINE');
  });

  test('a mark from a previous PTY instance clamps to the end and replays nothing', async () => {
    // A restarted session gets a fresh buffer, so an older instance's mark is
    // larger than everything this one has produced. The grant's ptyEpoch check
    // already refuses a certificate whose sessions have restarted, so such a
    // mark should never reach here — and if one does it must fail closed and
    // empty rather than replaying from a clamped-to-zero start.
    const manager = new PtyManager();
    const { ptyProc } = createAgentSession(manager);
    ptyProc.dataCb!('output from the new instance\r\n');

    expect(await manager.getSerializedBufferSince('session-1', 10_000_000)).toBe('');
  });

  test('returns empty string for an unknown session, and no mark for one', async () => {
    const manager = new PtyManager();
    expect(manager.scrollbackMark('nope')).toBeNull();
    expect(await manager.getSerializedBufferSince('nope', 0)).toBe('');
  });
});

describe('agent session env', () => {
  test('carries the port the API server bound, not the default', () => {
    const manager = new PtyManager();
    manager.setApiPortSource(() => 51234);
    const { ptyProc } = createAgentSession(manager);

    expect(ptyProc.spawnOpts.env?.BODHILANDER_API_URL).toBe('http://127.0.0.1:51234');
  });

  test("does not inherit the URL of the app's own launch while the API is down", () => {
    const saved = process.env.BODHILANDER_API_URL;
    process.env.BODHILANDER_API_URL = 'http://127.0.0.1:9999';
    try {
      const { ptyProc } = createAgentSession(new PtyManager());
      expect(ptyProc.spawnOpts.env?.BODHILANDER_API_URL).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.BODHILANDER_API_URL;
      else process.env.BODHILANDER_API_URL = saved;
    }
  });
});

describe('launch-time transcript carry', () => {
  test("a resume finds its transcript in another account's dir and lands it in the effective one", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bodhi-pty-carry-'));
    const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = path.join(tmp, 'home');
    const uuid = '7a3f1c2e-0b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const slug = '-work-repo';
    const otherDir = path.join(tmp, 'acct-a', '.claude');
    const effectiveDir = path.join(tmp, 'acct-b', '.claude');
    try {
      db = freshDb();
      const account = db.prepare(
        'INSERT INTO claude_accounts (id, label, config_dir, is_default) VALUES (?, ?, ?, ?)',
      );
      account.run('acct-a', 'Other', otherDir, 0);
      account.run('acct-b', 'Effective', effectiveDir, 1);
      db.prepare(
        `INSERT INTO sessions (id, name, working_dir, claude_session_id, claude_account_id, provider)
         VALUES ('s-carry', 'carry', ?, ?, 'acct-b', 'claude')`,
      ).run(cwd, uuid);

      const sourceDir = path.join(otherDir, 'projects', slug);
      fs.mkdirSync(path.join(sourceDir, uuid, 'subagents'), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, `${uuid}.jsonl`), '{"type":"user"}\n');
      fs.writeFileSync(path.join(sourceDir, uuid, 'subagents', 'agent-1.jsonl'), '{"type":"user"}\n');

      new PtyManager().createSession('s-carry', cwd, true, 'claude');

      const targetDir = path.join(effectiveDir, 'projects', slug);
      expect(spawned[spawned.length - 1].spawnOpts.env?.CLAUDE_CONFIG_DIR).toBe(effectiveDir);
      expect(fs.readFileSync(path.join(targetDir, `${uuid}.jsonl`), 'utf-8')).toBe('{"type":"user"}\n');
      expect(fs.existsSync(path.join(targetDir, uuid, 'subagents', 'agent-1.jsonl'))).toBe(true);
    } finally {
      db = freshDb();
      for (const [key, value] of Object.entries(savedHome)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// #435: a session's end is recorded, and one nobody asked for is told apart.
describe('how a session ended (#435)', () => {
  type Ending = { id: string; pid: number; exitCode: number | null; signal: number | null; unexpected: boolean; reason: string; lastState: string | null };

  function watch(manager: InstanceType<typeof PtyManager>) {
    const ended: Ending[] = [];
    const exits: Array<Record<string, unknown>> = [];
    manager.on('ended', (e: Ending) => ended.push(e));
    manager.on('exit', (e: Record<string, unknown>) => exits.push(e));
    return { ended, exits };
  }

  test('a process that dies on its own is reported with its exit code and signal', () => {
    const manager = new PtyManager();
    const { ended, exits } = watch(manager);
    createAgentSession(manager);

    spawned[0].exitCb!({ exitCode: 0, signal: 9 });

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: 'session-1', pid: 1000, exitCode: 0, signal: 9, unexpected: true, reason: 'exit', lastState: 'idle' });
    expect(exits[0]).toMatchObject({ id: 'session-1', exitCode: 0, signal: 9, unexpected: true });
  });

  test('an exit the app asked for is not unexpected', async () => {
    const manager = new PtyManager();
    const { ended } = watch(manager);
    createAgentSession(manager);

    await manager.kill('session-1');

    expect(ended).toHaveLength(1);
    expect(ended[0].unexpected).toBe(false);
  });

  test('a process gone with no onExit is found by the liveness check, once', () => {
    let alive = true;
    const manager = new PtyManager({ pidAlive: () => alive });
    const { ended, exits } = watch(manager);
    createAgentSession(manager);

    manager.checkLiveness();
    expect(ended).toHaveLength(0);

    alive = false;
    manager.checkLiveness();
    manager.checkLiveness();
    // The pty found dead is destroyed (once), so nothing keeps holding its fds.
    expect(spawned[0].destroyed).toBe(1);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: 'session-1', exitCode: null, signal: null, unexpected: true, reason: 'vanished' });
    expect(exits).toHaveLength(1);
    expect(manager.getSession('session-1')).toBeUndefined();

    // onExit arriving late must not report the same end again.
    spawned[0].exitCb!({ exitCode: 1 });
    expect(ended).toHaveLength(1);
  });

  test('the liveness check leaves a session being killed alone', () => {
    const manager = new PtyManager({ pidAlive: () => false });
    const { ended } = watch(manager);
    createAgentSession(manager);
    manager.getSession('session-1')!.killing = true;

    manager.checkLiveness();

    expect(ended).toHaveLength(0);
  });
});
