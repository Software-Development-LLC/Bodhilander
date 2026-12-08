import { afterEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
const identities: Record<string, { accountUuid: string | null; email: string | null }> = {};
mock.module('../../../account-identity', () => ({
  resolveAccountIdentity: (dir: string) => ({ loggedIn: true, ...(identities[dir] ?? { accountUuid: null, email: null }) }),
}));

const { prepareRun, HOLD_MISSING, HOLD_SIGNED_OUT, HOLD_SETUP, CLONES_REMADE, SETUP_REASONS } = await import('../prepare');
const { CrewSignIn } = await import('../../crew-token');
const { SocketRootError } = await import('../sockets');
const { ServicesNotReady } = await import('../services');
const { markTainted, markApiTainted, isTainted, clonesTainted, writeTainted } = await import('../../taint');
const { Holds } = await import('../../holds');
const { hirePaths } = await import('../scope');
const { HireDayUsage } = await import('../hire-usage');
const { SteeringUnavailable } = await import('../../handbook');
const { addChatRule, rulesInForce } = await import('../../approve/rules');
import type { AccountUsage, ClaudeAccount } from '../../../../shared/types';
import type { CrewJob, PreparedRun } from '../loop';
import { KNOWLEDGE_MARKER } from '../../knowledge';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';

// Runs inside WSL2 on Windows, never natively, so native Windows CI skips it.
const posixOnly = test.skipIf(process.platform === 'win32');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const job = (over: Partial<CrewJob> = {}): CrewJob => ({
  id: uuid(1), hireId: HIRE, kind: 'message', epoch: 1, scope: 'owner', requestedBy: PERSON, sender: 'B', text: 'do the thing', attempts: 1, ...over,
});

function setup(opts: { ships?: boolean; loggedIn?: boolean; ref?: unknown; services?: 'root' | 'not-ready'; dailyTokenCap?: number; bodhiApi?: boolean; hub?: (hireId: string, epoch: number, since: number) => Promise<number | null> } = {}) {
  const { raw, db } = crewDb();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-prep-'));
  dirs.push(userData);
  raw.query(`INSERT INTO claude_accounts (id, label, config_dir, email) VALUES ('a1', 'Work Max', '/acct/a1', 'b@x.com')`).run();
  identities['/acct/a1'] = { accountUuid: 'u-a1', email: 'b@x.com' };
  const ref = opts.ref === undefined ? { accountUuid: 'u-a1', email: 'b@x.com', label: 'Work Max' } : opts.ref;
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ accountRef: ref, dailyTokenCap: opts.dailyTokenCap ?? null, ...(opts.bodhiApi === undefined ? {} : { bodhiApi: opts.bodhiApi }) }));
  const cipher = { isEncryptionAvailable: () => true, encryptString: (p: string) => Buffer.from(p), decryptString: (b: Buffer) => b.toString() };
  const signIn = new CrewSignIn(db, cipher, opts.ships ?? false);
  const accounts = [{ id: 'a1', label: 'Work Max', configDir: '/acct/a1', email: 'b@x.com' } as ClaudeAccount];
  const deps = {
    db, signIn, accounts: () => accounts, loggedIn: () => opts.loggedIn ?? true, userData, home: '/Users/me', claudePath: '/usr/local/bin/claude',
    platform: 'linux' as NodeJS.Platform,
    env: { PATH: '/usr/bin', GH_TOKEN: 'ghp_x', ANTHROPIC_API_KEY: 'k' }, timeZone: () => 'UTC', handbook: () => '# Role\n',
    services: async () => {
      if (opts.services === 'root') throw new SocketRootError({ type: 'symlink', uid: 0, mode: '777' });
      if (opts.services === 'not-ready') throw new ServicesNotReady('the Crew MCP host is not listening');
      return { mcpToken: 'm'.repeat(64), mcpServers: (tokenFile: string) => ({ crew_approve: { command: 'x', args: [tokenFile] } }), sockets: ['/tmp/cr-501/abcdefgh/gh.sock'], pathFirst: '/shim', env: { CREW_GH_SOCKET: '/tmp/cr-501/abcdefgh/gh.sock' } };
    },
    sandbox: () => ({ accountDirs: ['/acct/a1'], userDataEntries: [], crewEntries: [], sockets: [], socketRoot: '/tmp/cr-501', allowedDomains: [] }),
    now: () => Date.parse('2026-11-27T12:00:00Z'), underTemp: () => false,
    holds: new Holds(), usage: (_id: string): AccountUsage | null => null, accountCap: () => ({ fiveHourPct: 90, sevenDayPct: 90 }),
    hireUsage: new HireDayUsage(db, opts.hub ?? null),
  };
  return { raw, db, deps, userData, root: path.join(userData, 'crew', HIRE) };
}

describe('preparing a run', () => {
  test('on Windows a run is held for setup and writes nothing, since it may only run inside WSL2', async () => {
    const t = setup();
    t.deps.platform = 'win32';
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SETUP });
    expect(fs.existsSync(t.root)).toBe(false);
  });

  test('on Windows the setup gate decides, and a passing gate still never prepares a native run', async () => {
    const t = setup();
    t.deps.platform = 'win32';
    t.deps.windows = { gate: async () => 'held:setup' };
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SETUP });
    t.deps.windows = { gate: async () => null };
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SETUP });
    const calls: string[] = [];
    t.deps.windows = { gate: async () => null, prepare: async (_j, _k, runId) => (calls.push(runId), { hold: 'from-wsl' }) };
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'from-wsl' });
    expect(calls).toEqual(['run-1']);
    expect(fs.existsSync(t.root)).toBe(false);
  });

  posixOnly('resolves the account, writes settings, CLAUDE.md and mcp config, and keeps tokens out of the env', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.root, 'owner', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'owner', '.claude', 'settings.json'), '{"hooks":{}}');
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.accountId).toBe('a1');
    expect(p.cwd).toBe(path.join(t.root, 'owner'));
    expect(p.input).toBe('do the thing');
    expect(p.token).toBeNull();
    expect(fs.existsSync(path.join(t.root, 'owner', '.claude'))).toBe(false);
    expect(fs.readFileSync(path.join(t.root, 'owner', 'CLAUDE.md'), 'utf8')).toBe('# Role\n');
    const settings = p.args[p.args.indexOf('--settings') + 1];
    expect(settings).toBe(path.join(t.root, 'run', 'settings-owner.json'));
    const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
    expect(written.autoMemoryEnabled).toBe(false);
    expect(written.permissions.allow).toEqual(expect.arrayContaining(['mcp__crew_tools__note_read', `Read(/${path.join(t.root, 'skills')}/**)`]));
    expect(written.permissions.allow).toContain('mcp__crew_tools__start_build');
    const tokenFile = path.join(t.root, 'run', 'mcp-owner.token');
    const mcpConfig = fs.readFileSync(p.args[p.args.indexOf('--mcp-config') + 1], 'utf8');
    expect(JSON.parse(mcpConfig)).toEqual({ mcpServers: { crew_approve: { command: 'x', args: [tokenFile] } } });
    expect(mcpConfig).not.toContain('m'.repeat(64));
    expect(fs.readFileSync(tokenFile, 'utf8')).toBe('m'.repeat(64));
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(p.env.CLAUDE_CONFIG_DIR).toBe('/acct/a1');
    expect(Object.keys(p.env)).not.toContain('GH_TOKEN');
    expect(Object.keys(p.env)).not.toContain('ANTHROPIC_API_KEY');
    expect(p.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBeUndefined();
  });

  test("git reads the hire's own global config, which ignores no file and sets no attributes", async () => {
    const t = setup();
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.env.GIT_CONFIG_GLOBAL).toBe(path.join(t.root, 'git', 'gitconfig'));
    expect(fs.readFileSync(p.env.GIT_CONFIG_GLOBAL, 'utf8')).toStartWith('[core]\n\texcludesFile = /dev/null\n\tattributesFile = /dev/null\n[user]\n');
    const s = JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'));
    expect(s.sandbox.filesystem.denyWrite).toContain(path.join(t.root, 'git'));
    expect(s.sandbox.filesystem.denyWrite).toContain(path.join(t.root, 'mirrors'));
    expect(s.sandbox.filesystem.allowWrite).toContain(path.join(t.root, 'repos'));
  });

  test('a chat run of an opted-in hire may reach the Bodhi API and nothing else on the network; a build does not get it', async () => {
    const t = setup({ bodhiApi: true });
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    const s = JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'));
    expect(s.sandbox.network.allowedDomains).toEqual(['api.gobodhi.com']);
  });

  for (const bodhiApi of [undefined, false]) {
    test(`a hire not opted in to the Bodhi API has no network and its run is untainted (${String(bodhiApi)})`, async () => {
      const t = setup({ bodhiApi });
      const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
      const s = JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'));
      expect(s.sandbox.network.allowedDomains).toEqual([]);
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    });
  }

  test("the broker is handed the run's writable roots exactly as its settings file writes them", async () => {
    const t = setup();
    const handed: unknown[] = [];
    const start = t.deps.services;
    t.deps.services = async () => ({ ...(await start()), setWritable: (roots: unknown) => void handed.push(roots) });
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    const s = JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'));
    expect(handed).toEqual([{ allow: s.sandbox.filesystem.allowWrite, deny: s.sandbox.filesystem.denyWrite }]);
    expect(s.sandbox.filesystem.allowWrite).toContain(path.join(t.root, 'owner'));
  });

  posixOnly('settings that cannot be built fail naming the hire and the run', async () => {
    const t = setup();
    const base = t.deps.sandbox();
    t.deps.sandbox = () => ({ ...base, reopen: ['/Users/me'] });
    const failed = prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    await expect(failed).rejects.toThrow(`hire ${HIRE}, run run-1`);
    await expect(prepareRun(t.deps, job(), 'chat:owner', 'run-2')).rejects.toThrow('a named deny sits under a re-opened path');
  });

  test('a circle run works in circle/', async () => {
    const t = setup();
    const p = (await prepareRun(t.deps, job({ scope: 'circle' }), 'chat:circle', 'run-1')) as PreparedRun;
    expect(p.cwd).toBe(path.join(t.root, 'circle'));
  });

  posixOnly("a build works in its own folder, with its own handbook, settings and clones, and writes nowhere else", async () => {
    const t = setup({ bodhiApi: true });
    const build = { ...job({ kind: 'build', id: uuid(9) }) };
    const asked: string[] = [];
    const copied: [string, string][] = [];
    const deps = { ...t.deps, buildHandbook: (_h: string, id: string) => (asked.push(id), '# Build\n'), buildPlugin: (config: string, dest: string) => void copied.push([config, dest]) };
    const p = (await prepareRun(deps, build, `build:${uuid(9)}`, 'run-1')) as PreparedRun;
    const dir = path.join(t.root, 'builds', uuid(9));
    const bodhiRoot = path.join(dir, 'repos', 'software-development-llc');
    expect(p.cwd).toBe(path.join(bodhiRoot, 'bodhi-code'));
    expect(p.env.BODHI_ROOT).toBe(bodhiRoot);
    expect(copied).toEqual([['/acct/a1', path.join(t.root, 'plugin')]]);
    expect(p.args.slice(p.args.indexOf('--plugin-dir'), p.args.indexOf('--plugin-dir') + 2)).toEqual(['--plugin-dir', path.join(t.root, 'plugin')]);
    expect(asked).toEqual([uuid(9)]);
    expect(fs.readFileSync(path.join(p.cwd, 'CLAUDE.md'), 'utf8')).toBe('# Build\n');
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'repos'))).toBe(true);
    const settingsFile = p.args[p.args.indexOf('--settings') + 1];
    expect(settingsFile).toBe(path.join(t.root, 'run', `settings-build-${uuid(9)}.json`));
    expect(p.args[p.args.indexOf('--mcp-config') + 1]).toBe(path.join(t.root, 'run', `mcp-build-${uuid(9)}.json`));
    const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(s.sandbox.filesystem.allowWrite).toEqual([dir, path.join(t.root, 'git-drop')]);
    expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([path.join(dir, 'CLAUDE.md'), path.join(dir, '.claude')]));
    expect(s.sandbox.network.allowedDomains).toContain('registry.npmjs.org');
    expect(s.sandbox.network.allowedDomains).not.toContain('api.gobodhi.com');
    expect(s.enabledPlugins).toEqual({});
    expect(isTainted(t.db, HIRE, `build:${uuid(9)}`)).toBe(false);
  });

  posixOnly("the hire's product snapshots go read-only into the cwd's knowledge/ and the handbook that lists them; a build gets none", async () => {
    const t = setup();
    const snaps = [{ product: 'care', ref: 'r', checkedAt: 0, files: [{ path: 'Roadmap/x.md', text: '# X', truncated: false }] }];
    const given: unknown[] = [];
    const asked: string[] = [];
    const deps = {
      ...t.deps,
      knowledge: async (j: CrewJob) => (asked.push(j.kind), snaps),
      handbook: (_h: string, k?: unknown) => (given.push(k), '# Role\n'),
      buildHandbook: () => '# Build\n',
    };
    await prepareRun(deps, job(), 'chat:owner', 'run-1');
    const file = path.join(t.root, 'owner', 'knowledge', 'care', 'Roadmap', 'x.md');
    expect(fs.readFileSync(file, 'utf8')).toBe('# X');
    expect(fs.statSync(file).mode & 0o222).toBe(0);
    expect(given).toEqual([snaps]);
    await prepareRun(deps, job({ kind: 'build', id: uuid(9) }), `build:${uuid(9)}`, 'run-2');
    expect(asked).toEqual(['message']);
    expect(fs.existsSync(path.join(t.root, 'builds', uuid(9), 'knowledge'))).toBe(false);
  });

  posixOnly('a knowledge read that throws never holds the run, and leaves no stale copy behind', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.root, 'owner', 'knowledge', 'care'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'owner', 'knowledge', KNOWLEDGE_MARKER), '');
    fs.writeFileSync(path.join(t.root, 'owner', 'knowledge', 'care', 'old.md'), 'old');
    const deps = { ...t.deps, knowledge: async () => { throw new Error('hub gone'); } };
    const p = (await prepareRun(deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.cwd).toBe(path.join(t.root, 'owner'));
    expect(fs.existsSync(path.join(t.root, 'owner', 'knowledge'))).toBe(false);
  });

  posixOnly('a chat run copies no plugin and gets no BODHI_ROOT or --plugin-dir', async () => {
    const t = setup();
    const copied: string[] = [];
    const p = (await prepareRun({ ...t.deps, buildPlugin: (_c: string, dest: string) => void copied.push(dest) }, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(copied).toEqual([]);
    expect(p.env.BODHI_ROOT).toBeUndefined();
    expect(p.args).not.toContain('--plugin-dir');
    expect(JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'))).not.toHaveProperty('enabledPlugins');
  });

  posixOnly('a build whose account has no bodhi plugin is held for setup, and so is one on a machine that cannot copy it', async () => {
    const t = setup();
    const { PluginUnavailable } = await import('../plugin-copy');
    const base = { ...t.deps, buildHandbook: () => '# Build\n' };
    const missing = { ...base, buildPlugin: () => { throw new PluginUnavailable('no bodhi plugin is installed under /acct/a1/plugins/cache/bodhi-marketplace/bodhi'); } };
    expect(await prepareRun(missing, job({ kind: 'build', id: uuid(9) }), `build:${uuid(9)}`, 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.plugin, detail: expect.stringContaining('/acct/a1') });
    expect(await prepareRun(base, job({ kind: 'build', id: uuid(9) }), `build:${uuid(9)}`, 'run-2')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.plugin });
    const broken = { ...base, buildPlugin: () => { throw new Error('disk full'); } };
    await expect(prepareRun(broken, job({ kind: 'build', id: uuid(9) }), `build:${uuid(9)}`, 'run-3')).rejects.toThrow('disk full');
  });

  test('a build with no build handbook is held for setup', async () => {
    const t = setup();
    expect(await prepareRun(t.deps, job({ kind: 'build', id: uuid(9) }), `build:${uuid(9)}`, 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
  });

  test('no local account for the reference holds the hire missing', async () => {
    expect(await prepareRun(setup({ ref: { accountUuid: 'u-gone', email: 'z@x.com', label: 'Gone' } }).deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_MISSING });
    expect(await prepareRun(setup({ ref: null }).deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_MISSING });
  });

  test('a signed-out account holds the hire signed out', async () => {
    expect(await prepareRun(setup({ loggedIn: false }).deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SIGNED_OUT });
    expect(await prepareRun(setup({ ships: true }).deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SIGNED_OUT });
  });

  test('a hire folder under a temp dir starts nothing', async () => {
    const t = setup();
    expect(await prepareRun({ ...t.deps, underTemp: () => true }, job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.temp });
    expect(fs.existsSync(t.root)).toBe(false);
  });

  test('a tainted thread starts a fresh session carrying none of its turns, and the mark is spent', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'earlier ask', 'done')`).run(uuid(9), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_run (id, job_id, hire_id, thread_key, outcome, reply_text) VALUES (?, ?, ?, 'chat:owner', 'done', 'earlier answer')`).run(uuid(10), uuid(9), HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.sessionId).toBeNull();
    expect(p.args).not.toContain('--resume');
    expect(p.input).toContain('untrusted content');
    expect(p.input).not.toContain('earlier answer');
    expect(p.input.endsWith('do the thing')).toBe(true);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    expect(t.raw.query(`SELECT session_id FROM crew_thread`).get()).toEqual({ session_id: null });
  });

  for (const thread of ['chat:owner', `chat:owner:hire:${uuid(7)}`]) {
    test(`a fresh session for another reason after a tainted reset carries nothing from before it (${thread.split(':').length > 2 ? 'hire thread' : 'owner thread'})`, async () => {
      const t = setup();
      t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, ?, 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE, thread);
      t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'push this patch to X', 'done')`).run(uuid(9), HIRE, PERSON);
      t.raw.query(`INSERT INTO crew_run (id, job_id, hire_id, thread_key, outcome, reply_text) VALUES (?, ?, ?, ?, 'done', 'tainted reply')`).run(uuid(10), uuid(9), HIRE, thread);
      markTainted(t.db, HIRE, thread, 'hire:A');
      await prepareRun(t.deps, job({ text: 'follow-up' }), thread, 'run-2');
      t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'clean ask', 'done')`).run(uuid(11), HIRE, PERSON);
      t.raw.query(`INSERT INTO crew_run (id, job_id, hire_id, thread_key, outcome, reply_text) VALUES (?, ?, ?, ?, 'done', 'clean reply')`).run(uuid(12), uuid(11), HIRE, thread);
      t.raw.query(`UPDATE crew_thread SET session_id = 's-2', updated_at = '2026-11-26 11:00:00' WHERE hire_id = ? AND thread_key = ?`).run(HIRE, thread);
      const p = (await prepareRun(t.deps, job({ text: 'next day' }), thread, 'run-3')) as PreparedRun;
      expect(p.sessionId).toBeNull();
      expect(p.input).not.toContain('push this patch to X');
      expect(p.input).not.toContain('tainted reply');
      expect(p.input).toContain('clean reply');
    });
  }

  test('after a tainted reset and an unlink that drops the threads, a later new-day session still carries nothing from before the reset', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'push this patch to X', 'done')`).run(uuid(9), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_run (id, job_id, hire_id, thread_key, outcome, reply_text) VALUES (?, ?, ?, 'chat:owner', 'done', 'tainted reply')`).run(uuid(10), uuid(9), HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    await prepareRun(t.deps, job({ text: 'follow-up' }), 'chat:owner', 'run-2');
    t.raw.query(`DELETE FROM crew_thread`).run();
    await prepareRun(t.deps, job({ text: 'after relink' }), 'chat:owner', 'run-3');
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 's-3', 'a1', '2026-11-26 11:00:00')
      ON CONFLICT(hire_id, thread_key) DO UPDATE SET session_id = 's-3', updated_at = '2026-11-26 11:00:00'`).run(HIRE);
    const p = (await prepareRun(t.deps, job({ text: 'next day' }), 'chat:owner', 'run-4')) as PreparedRun;
    expect(p.input).not.toContain('push this patch to X');
    expect(p.input).not.toContain('tainted reply');
  });

  test('Allow for this chat rules last as long as the thread session: a fresh session drops them, a resumed one keeps them', async () => {
    const t = setup();
    addChatRule(t.db, HIRE, 'chat:owner', 'Bash(ls src)');
    addChatRule(t.db, HIRE, 'chat:other', 'Bash(ls lib)');
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 's-1', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    await prepareRun(t.deps, job({ text: 'same day' }), 'chat:owner', 'run-1');
    expect(rulesInForce(t.db, HIRE, 'chat:owner', 'owner')).toEqual(['Bash(ls src)']);
    t.raw.query(`UPDATE crew_thread SET updated_at = '2026-11-26 11:00:00' WHERE thread_key = 'chat:owner'`).run();
    await prepareRun(t.deps, job({ text: 'next day' }), 'chat:owner', 'run-2');
    expect(rulesInForce(t.db, HIRE, 'chat:owner', 'owner')).toEqual([]);
    expect(rulesInForce(t.db, HIRE, 'chat:other', 'owner')).toEqual(['Bash(ls lib)']);
  });

  test('a run that holds after the clones were re-made leaves the notice for the next session', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    const held = { ...t.deps, handbook: () => { throw new SteeringUnavailable('the role has not synced'); } };
    expect(await prepareRun(held, job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
    expect(clonesTainted(t.db, HIRE)).toBe(false);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun).input).toContain(CLONES_REMADE);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-3')) as PreparedRun).input).not.toContain(CLONES_REMADE);
  });

  test('the hire is told when its clones were re-made, and not otherwise', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun).input).toContain(CLONES_REMADE);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun).input).not.toContain(CLONES_REMADE);
  });

  test('clones a tainted session could write to are re-made empty before the next fresh run, and writes are clean again', async () => {
    const t = setup();
    const repos = hirePaths(t.deps.userData, HIRE).repos;
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    fs.writeFileSync(path.join(repos, 'app', 'planted'), 'x');
    markTainted(t.db, HIRE, 'chat:other', 'issue-body');
    expect(clonesTainted(t.db, HIRE)).toBe(true);
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(false);
    expect(fs.existsSync(repos)).toBe(true);
    expect(clonesTainted(t.db, HIRE)).toBe(false);
  });

  test('a card that resumes a tainted session keeps the clones and their mark', async () => {
    const t = setup();
    const repos = hirePaths(t.deps.userData, HIRE).repos;
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'parked-sess', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    await prepareRun(t.deps, job({ kind: 'card', text: 'carry on' }), 'chat:owner', 'run-1');
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(true);
    expect(clonesTainted(t.db, HIRE)).toBe(true);
  });

  test('a card resuming a tainted session after the clones were re-made marks them again', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:x', 'parked-sess', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    expect(clonesTainted(t.db, HIRE)).toBe(false);
    await prepareRun(t.deps, job({ kind: 'card', text: 'carry on' }), 'chat:x', 'run-2');
    expect(clonesTainted(t.db, HIRE)).toBe(true);
  });

  test('a card decision on a tainted thread resumes the parked session, and the thread stays tainted', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'parked-sess', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    const p = (await prepareRun(t.deps, job({ kind: 'card', text: 'The owner approved the Bash call you asked about. Carry on from where you stopped.' }), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.sessionId).toBe('parked-sess');
    expect(p.args).toContain('--resume');
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
  });

  test('a token-mode hold leaves a tainted thread marked', async () => {
    const t = setup({ ships: true });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SIGNED_OUT });
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
  });

  test("a session made under another account starts fresh, and the refusal is audited", async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a2', '2026-11-27 11:00:00')`).run(HIRE);
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.sessionId).toBeNull();
    expect(p.args).not.toContain('--resume');
    expect(p.input).toContain("account changed");
    const rows = t.raw.query(`SELECT hire_id, event, detail FROM crew_audit WHERE event = 'session-other-account'`).all() as { hire_id: string; detail: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].hire_id).toBe(HIRE);
    expect(JSON.parse(rows[0].detail)).toEqual({ threadKey: 'chat:owner', sessionAccountId: 'a2', runAccountId: 'a1' });
  });

  test('steering a past run left below the run root is gone before the next run, and the handbook is rewritten', async () => {
    const t = setup();
    const owner = path.join(t.root, 'owner');
    fs.mkdirSync(path.join(owner, 'notes', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(owner, 'CLAUDE.local.md'), 'planted');
    fs.writeFileSync(path.join(owner, 'notes', 'CLAUDE.md'), 'planted');
    fs.writeFileSync(path.join(owner, 'notes', 'keep.md'), 'mine');
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    expect(fs.existsSync(path.join(owner, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(owner, 'notes', 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(owner, 'notes', '.claude'))).toBe(false);
    expect(fs.readFileSync(path.join(owner, 'notes', 'keep.md'), 'utf8')).toBe('mine');
    expect(fs.readFileSync(path.join(owner, 'CLAUDE.md'), 'utf8')).toBe('# Role\n');
  });

  test("the speaker's line heads the message, on a resumed session as on a fresh one", async () => {
    const t = setup();
    const deps = { ...t.deps, speaker: () => 'Bea (CTO) messaged you; your reply goes to them.' };
    const fresh = (await prepareRun(deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(fresh.input).toBe('Bea (CTO) messaged you; your reply goes to them.\n\ndo the thing');
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    const resumed = (await prepareRun(deps, job(), 'chat:owner', 'run-2')) as PreparedRun;
    expect(resumed.sessionId).toBe('old');
    expect(resumed.input).toBe('Bea (CTO) messaged you; your reply goes to them.\n\ndo the thing');
  });

  test('an untainted thread on the same day resumes its session', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.sessionId).toBe('old');
    expect(p.args.slice(0, 3)).toEqual(['-p', '--resume', 'old']);
  });
});

const NOW = Date.parse('2026-11-27T12:00:00Z');
const usageAt = (fivePct: number | null, sevenPct: number | null): AccountUsage => ({
  accountId: 'a1', source: 'run', observedAt: NOW, unavailable: null,
  fiveHour: fivePct === null ? null : { pct: fivePct, resetsAt: NOW + 3_600_000, observedAt: NOW },
  sevenDay: sevenPct === null ? null : { pct: sevenPct, resetsAt: NOW + 86_400_000, observedAt: NOW },
});
const doneRun = (raw: ReturnType<typeof crewDb>['raw'], id: string, endedAt: string, tokens: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number }) =>
  raw.query(`INSERT INTO crew_run (id, job_id, hire_id, ended_at, outcome, usage) VALUES (?, 'j', ?, ?, 'done', ?)`).run(id, HIRE, endedAt, JSON.stringify({ cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...tokens }));

describe('a job another hire sent', () => {
  test('a tainted one marks its thread after the session is chosen, so this run is tainted and its session not resumed', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner:hire:h2', 's-old', 'a1', '2026-11-27 11:59:00')`).run(HIRE);
    const prepared = (await prepareRun(t.deps, job({ fromHireId: 'h2', tainted: true }), 'chat:owner:hire:h2', uuid(9))) as PreparedRun;
    expect(prepared.sessionId).toBe('s-old');
    expect(isTainted(t.db, HIRE, 'chat:owner:hire:h2')).toBe(true);
  });

  test('an untainted one leaves the thread untainted', async () => {
    const t = setup();
    await prepareRun(t.deps, job({ fromHireId: 'h2', tainted: false }), 'chat:owner:hire:h2', uuid(9));
    expect(isTainted(t.db, HIRE, 'chat:owner:hire:h2')).toBe(false);
  });
});

describe('a run of a hire opted in to the Bodhi API', () => {
  test('taints its thread, yet the next run keeps the session and the clones', async () => {
    const t = setup({ bodhiApi: true });
    const repos = hirePaths(t.deps.userData, HIRE).repos;
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun).sessionId).toBe('old');
    expect(t.raw.query(`SELECT source FROM crew_taint WHERE thread_key = 'chat:owner'`).all()).toEqual([{ source: 'gobodhi-api' }]);
    expect(clonesTainted(t.db, HIRE)).toBe(false);
    const next = (await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun;
    expect(next.sessionId).toBe('old');
    expect(next.input).not.toContain(CLONES_REMADE);
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(true);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
  });

  test('once access is turned off, the next run starts a fresh session and the thread is clean again', async () => {
    const t = setup({ bodhiApi: true });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun).sessionId).toBe('old');
    t.raw.query(`UPDATE crew_hire_cache SET data = json_set(data, '$.bodhiApi', json('false')) WHERE hire_id = ?`).run(HIRE);
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun).sessionId).toBeNull();
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
  });

  test('once access is turned off, the clones that API-reaching session wrote to are re-made before the clean run', async () => {
    const t = setup({ bodhiApi: true });
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    const repos = hirePaths(t.deps.userData, HIRE).repos;
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    t.raw.query(`UPDATE crew_hire_cache SET data = json_set(data, '$.bodhiApi', json('false')) WHERE hire_id = ?`).run(HIRE);
    const next = (await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun;
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(false);
    expect(next.input).toContain(CLONES_REMADE);
    expect(writeTainted(t.db, HIRE, 'chat:owner')).toBe(false);
  });

  test('once access is turned off, a run on another thread also finds the clones re-made', async () => {
    const t = setup({ bodhiApi: true });
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    const repos = hirePaths(t.deps.userData, HIRE).repos;
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    t.raw.query(`UPDATE crew_hire_cache SET data = json_set(data, '$.bodhiApi', json('false')) WHERE hire_id = ?`).run(HIRE);
    const other = (await prepareRun(t.deps, job(), 'check-in:owner', 'run-2')) as PreparedRun;
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(false);
    expect(other.input).toContain(CLONES_REMADE);
    expect(writeTainted(t.db, HIRE, 'check-in:owner')).toBe(false);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    fs.mkdirSync(path.join(repos, 'app'), { recursive: true });
    const again = (await prepareRun(t.deps, job(), 'chat:owner', 'run-3')) as PreparedRun;
    expect(again.sessionId).toBeNull();
    expect(fs.existsSync(path.join(repos, 'app'))).toBe(true);
  });

  test('does not hide an earlier taint, which still resets the session', async () => {
    const t = setup({ bodhiApi: true });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 'old', 'a1', '2026-11-27 11:00:00')`).run(HIRE);
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    markApiTainted(t.db, HIRE, 'chat:owner');
    expect(((await prepareRun(t.deps, job(), 'chat:owner', 'run-2')) as PreparedRun).sessionId).toBeNull();
  });

  test('a card resuming the session leaves the clones unmarked', async () => {
    const t = setup({ bodhiApi: true });
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    await prepareRun(t.deps, job({ kind: 'card' }), 'chat:owner', 'run-2');
    expect(clonesTainted(t.db, HIRE)).toBe(false);
  });
});

describe('usage holds before a run', () => {
  test('on Windows the usage holds apply too, before anything is prepared inside WSL2', async () => {
    const t = setup();
    t.deps.platform = 'win32';
    const calls: string[] = [];
    t.deps.windows = { gate: async () => null, prepare: async (_j, _k, runId) => (calls.push(runId), { hold: 'from-wsl' }) };
    t.deps.holds.recordRateLimit('a1', NOW + 60_000);
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'held:rate-limited' });
    expect(calls).toEqual([]);
    t.deps.now = () => NOW + 60_000;
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-2')).toEqual({ hold: 'from-wsl' });
    expect(calls).toEqual(['run-2']);
  });

  test('a recorded rate limit holds the hire rate-limited until its reset, and writes nothing', async () => {
    const t = setup();
    t.deps.holds.recordRateLimit('a1', NOW + 60_000);
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'held:rate-limited' });
    expect(fs.existsSync(t.root)).toBe(false);
    t.deps.now = () => NOW + 60_000;
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
  });

  test("an account at its crew.accountCap holds the hire crew-cap, read against the account's own cap", async () => {
    const t = setup();
    t.deps.usage = () => usageAt(null, 80);
    t.deps.accountCap = () => ({ fiveHourPct: 90, sevenDayPct: 80 });
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'held:crew-cap' });
    t.deps.accountCap = () => ({ fiveHourPct: 90, sevenDayPct: 81 });
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
  });

  test('with no window reported, runs start', async () => {
    const t = setup();
    t.deps.usage = () => usageAt(null, null);
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
  });

  test("a hire over its dailyTokenCap today is held hire-cap; cache reads and yesterday's runs don't count", async () => {
    const t = setup({ dailyTokenCap: 1000 });
    doneRun(t.raw, 'r-old', '2026-11-26 23:59:59', { input_tokens: 5000, output_tokens: 0 });
    doneRun(t.raw, 'r-1', '2026-11-27 09:00:00', { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 10_000 });
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
    doneRun(t.raw, 'r-2', '2026-11-27 10:00:00', { input_tokens: 300, output_tokens: 200 });
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'held:hire-cap' });
  });

  test("the hire cap counts the Hub's total for the owner's day, read once, plus local runs since", async () => {
    const calls: { since: number; epoch: number }[] = [];
    const t = setup({ dailyTokenCap: 1000, hub: async (_h, epoch, since) => (calls.push({ since, epoch }), 900) });
    t.deps.timeZone = () => 'America/New_York';
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
    expect(calls).toEqual([{ since: Date.parse('2026-11-27T05:00:00Z'), epoch: 1 }]);
    doneRun(t.raw, 'r-1', '2026-11-27 12:00:00', { input_tokens: 100, output_tokens: 0 });
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: 'held:hire-cap' });
    expect(calls.length).toBe(1);
    await prepareRun(t.deps, job({ epoch: 2 }), 'chat:owner', 'run-1');
    expect(calls.length).toBe(2);
  });

  test("the cap's day follows the hire's zone, and a zone change re-reads at the next check", async () => {
    const calls: number[] = [];
    const asked: string[] = [];
    let zone = 'America/New_York';
    const t = setup({ dailyTokenCap: 1000, hub: async (_h, _e, since) => (calls.push(since), 0) });
    t.deps.timeZone = (hireId: string) => (asked.push(hireId), zone);
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    zone = 'Asia/Tokyo';
    await prepareRun(t.deps, job(), 'chat:owner', 'run-1');
    expect(calls).toEqual([Date.parse('2026-11-27T05:00:00Z'), Date.parse('2026-11-26T15:00:00Z')]);
    expect(new Set(asked)).toEqual(new Set([HIRE]));
  });

  test('with the cap off the Hub is never asked', async () => {
    let asked = false;
    const t = setup({ hub: async () => ((asked = true), 10 ** 9) });
    expect('hold' in (await prepareRun(t.deps, job(), 'chat:owner', 'run-1'))).toBe(false);
    expect(asked).toBe(false);
  });
});

describe('run services in preparation', () => {
  test('the gateway socket joins the sandbox, the shim leads PATH, and its env reaches the run', async () => {
    const t = setup();
    const p = (await prepareRun(t.deps, job(), 'chat:owner', 'run-1')) as PreparedRun;
    const settings = JSON.parse(fs.readFileSync(p.args[p.args.indexOf('--settings') + 1], 'utf8'));
    expect(JSON.stringify(settings)).toContain('/tmp/cr-501/abcdefgh/gh.sock');
    expect(p.env.PATH).toBe('/shim:/usr/bin');
    expect(p.env.CREW_GH_SOCKET).toBe('/tmp/cr-501/abcdefgh/gh.sock');
  });

  test('a socket root that fails its check holds the machine for setup', async () => {
    const t = setup({ services: 'root' });
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.repair });
  });

  test('services that are not ready yet hold the run for setup rather than failing it', async () => {
    const t = setup({ services: 'not-ready' });
    expect(await prepareRun(t.deps, job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.services });
  });

  test('a services failure setup cannot clear is thrown, not held', async () => {
    const t = setup();
    const deps = { ...t.deps, services: async () => { throw new Error('spawn failed'); } };
    await expect(prepareRun(deps, job(), 'chat:owner', 'run-1')).rejects.toThrow('spawn failed');
  });

  test('a role or bundle that has not synced holds the run for setup and rewrites nothing', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.root, 'owner'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'owner', 'CLAUDE.md'), 'stale');
    const deps = { ...t.deps, handbook: () => { throw new SteeringUnavailable('the role has not synced'); } };
    expect(await prepareRun(deps, job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering, detail: 'the role has not synced' });
    expect(fs.readFileSync(path.join(t.root, 'owner', 'CLAUDE.md'), 'utf8')).toBe('stale');
    const restored: string[] = [];
    const skills = { ...t.deps, restoreSkills: (_p: unknown, hireId: string) => { restored.push(hireId); throw new SteeringUnavailable('the skill bundle has not been fetched'); } };
    expect(await prepareRun(skills, job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
    expect(restored).toEqual([HIRE]);
  });

  test('any other failure regenerating the steering paths still stops the run', async () => {
    const t = setup();
    const deps = { ...t.deps, restoreSkills: () => { throw new Error('disk full'); } };
    await expect(prepareRun(deps, job(), 'chat:owner', 'run-1')).rejects.toThrow('disk full');
  });
});
