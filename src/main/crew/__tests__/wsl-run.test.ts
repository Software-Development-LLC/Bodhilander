import { describe, expect, mock, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { wslSweepSteering } from '../run/steering-sweep';
import type { Duplex } from 'stream';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { WslRuns, wslAccountDir, wslIdentity, WSL_MCP_RELAY, listLevelsScript, parseLevels } = await import('../wsl-run');
const { CrewSignIn } = await import('../crew-token');
const { HOLD_SETUP, HOLD_SIGNED_OUT, SETUP_REASONS } = await import('../run/prepare');
const { SteeringUnavailable } = await import('../handbook');
const { markTainted, clonesTainted } = await import('../taint');
const { CLONES_REMADE } = await import('../run/prepare');
import { WSL_KNOWLEDGE_UNPACK, type KnowledgeSnapshot } from '../knowledge';
import type { SkillFile } from '../protocol';
import type { ClaudeAccount } from '../../../shared/types';
import type { CrewJob, PreparedRun } from '../run/loop';
import type { AgentChild } from '../wsl-agent';
import type { WslExec } from '../wsl';
import { HIRE, PERSON, crewDb, uuid } from './crew-db';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const level = (dir: string, names: string[]) => `${dir}\t${Buffer.from(names.map((n) => `${n}\0`).join('')).toString('base64')}\n`;
const LISTING = [
  level('/home', ['crew', 'other', '..cache']),
  level('/home/crew', ['.bodhilander', 'gone']),
  level('/home/crew/.bodhilander', ['crew']),
  level('/home/crew/.bodhilander/crew', ['hires']),
  level('/home/crew/.bodhilander/crew/hires', [HIRE]),
].join('');
const TOKEN = `sk-ant-oat01-${'a'.repeat(80)}`;
const job = (over: Partial<CrewJob> = {}): CrewJob => ({
  id: uuid(1), hireId: HIRE, kind: 'message', epoch: 1, scope: 'owner', requestedBy: PERSON, sender: 'B', text: 'do the thing', attempts: 1, ...over,
});

class FakeAgent implements AgentChild {
  sent: Array<Record<string, unknown>> = [];
  killed = false;
  private lines: Array<(l: string) => void> = [];
  private closers: Array<() => void> = [];
  constructor(private readonly version: string, private readonly answer: 'ready' | 'socket-root' = 'ready') {
    queueMicrotask(() => this.emit({ t: 'hello', version: this.version }));
  }
  write(line: string) {
    const f = JSON.parse(line);
    this.sent.push(f);
    if (f.t !== 'serve') return;
    if (this.answer === 'socket-root') return this.emit({ t: 'error', code: 'socket-root', observed: { type: 'symlink', uid: 0, mode: '777' } });
    const dir = `/tmp/cr-1000/${f.name}`;
    this.emit({ t: 'ready', dir, sockets: { gh: `${dir}/gh.sock`, mcp: `/tmp/cr-1000/p-${f.name}/mcp.sock` } });
  }
  onLine(cb: (l: string) => void) { this.lines.push(cb); }
  onClose(cb: () => void) { this.closers.push(cb); }
  kill() { this.killed = true; }
  emit(f: Record<string, unknown>) { for (const cb of this.lines) cb(JSON.stringify(f)); }
}

function setup(opts: { mode?: 'login' | 'token'; parent?: string; agentVersion?: string; broker?: boolean; agentAnswer?: 'ready' | 'socket-root'; signedIn?: boolean; timeZone?: (hireId: string) => string | null; skills?: () => SkillFile[]; handbook?: (hireId: string, knowledge?: KnowledgeSnapshot[]) => string; regenFails?: boolean; writeFailsOnce?: boolean; knowledge?: () => Promise<KnowledgeSnapshot[]>; unpackFails?: boolean } = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO claude_accounts (id, label, config_dir, email) VALUES ('a1', 'Work Max', 'C:\\\\acct\\\\a1', 'b@x.com')`).run();
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ accountRef: { accountUuid: 'u-a1', email: 'b@x.com', label: 'Work Max' } }));
  const cipher = { isEncryptionAvailable: () => true, encryptString: (p: string) => Buffer.from(p), decryptString: (b: Buffer) => b.toString() };
  const signIn = new CrewSignIn(db, cipher, opts.mode === 'token');
  if (opts.mode === 'token') signIn.storeToken('a1', TOKEN, () => true, NOW);
  else if (opts.signedIn !== false) signIn.recordSignIn('a1', NOW);
  const accounts = [{ id: 'a1', label: 'Work Max', configDir: 'C:\\acct\\a1', email: 'b@x.com' } as ClaudeAccount];
  const scripts: string[] = [];
  const writes = new Map<string, string>();
  const rootRuns: string[][] = [];
  const execs: { script: string; input: string }[] = [];
  const exec: WslExec = async (args, o) => {
    if (args[3] === 'root') rootRuns.push(args);
    const script = String(args[args.length - 1]);
    execs.push({ script, input: String(o?.input ?? '') });
    if (opts.unpackFails && script.includes('knowledge-unpack.js')) return { code: 1, stdout: '', stderr: 'no' };
    const dest = /mv -f \S+ (\S+)$/.exec(script)?.[1];
    if (dest && opts.writeFailsOnce && dest.endsWith('/CLAUDE.md') && !writes.has('#failed')) { writes.set('#failed', ''); throw new Error('write failed'); }
    if (dest) writes.set(dest, String(o?.input ?? ''));
    return { code: 0, stdout: '', stderr: '' };
  };
  const sh = async (script: string) => {
    scripts.push(script);
    if (opts.regenFails && script.startsWith('umask 077 && ')) return { code: 1, stdout: '', stderr: '' };
    if (script.startsWith('p=/tmp/crt-1000')) return { code: 0, stdout: `PARENT ${opts.parent ?? 'directory|1000|300'}\nMADE\n`, stderr: '' };
    if (script.startsWith('test -s')) return { code: opts.signedIn === false ? 1 : 0, stdout: '', stderr: '' };
    if (script.includes('printf')) return { code: 0, stdout: LISTING, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const recorded = new Set<string>();
  const records = { add: (n: string) => void recorded.add(n), remove: (n: string) => void recorded.delete(n), list: () => [...recorded] };
  const agents: FakeAgent[] = [];
  const gatewayConns: Array<{ token: string; conn: Duplex }> = [];
  const hostConns: Duplex[] = [];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const lost: string[] = [];
  const reinstalls: number[] = [];
  const runs = new WslRuns({
    db, signIn, accounts: () => accounts, exec, sh, records,
    host: { register: (r) => (registered.push(r.jobId), 'mcp-token-1'), unregister: (id) => void unregistered.push(id), accept: (c) => void hostConns.push(c) },
    gateway: { accept: (r, c) => void gatewayConns.push({ token: r.token, conn: c }) },
    broker: () => (opts.broker === false ? null : ({ handler: () => ({}) } as never)),
    tools: () => ({}) as never,
    repos: () => ['org/repo'],
    agentVersion: '1.0.0',
    spawnAgent: () => {
      const a = new FakeAgent(opts.agentVersion ?? '1.0.0', opts.agentAnswer);
      agents.push(a);
      return a;
    },
    reinstallAgent: async () => (reinstalls.push(1), true),
    onLost: (h) => void lost.push(h),
    handbook: opts.handbook ?? (() => '# Role\n'),
    skills: opts.skills ?? (() => []),
    timeZone: opts.timeZone ?? (() => 'UTC'),
    ...(opts.knowledge ? { knowledge: opts.knowledge } : {}),
    now: () => NOW,
  });
  return { raw, db, runs, scripts, writes, execs, rootRuns, recorded, agents, gatewayConns, hostConns, registered, unregistered, lost, reinstalls };
}

describe('a run prepared inside BodhiCrew', () => {
  test('launches through wsl.exe exec-run with posix paths, its own TMPDIR, and the token only on the first stdin line', async () => {
    const t = setup({ mode: 'token' });
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.command).toBe('wsl.exe');
    expect(p.args).toEqual(['-d', 'BodhiCrew', '-u', 'crew', '--', '/home/crew/.bodhilander/crew/bin/crew-agent', 'exec-run']);
    expect(p.token).toBeNull();
    const [tokenLine, header, ...prompt] = p.input.split('\n');
    expect(tokenLine).toBe(TOKEN);
    expect(prompt.join('\n')).toBe('do the thing');
    const run = JSON.parse(header) as { cwd: string; env: Record<string, string>; argv: string[] };
    expect(run.cwd).toBe(`/home/crew/.bodhilander/crew/hires/${HIRE}/owner`);
    expect(run.argv[0]).toBe('/home/crew/.bodhilander/crew/bin/claude');
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(wslAccountDir('a1'));
    expect(run.env.TMPDIR).toMatch(/^\/tmp\/crt-1000\/[0-9a-f]{32}$/);
    expect(run.env.CLAUDE_CODE_TMPDIR).toBe(run.env.TMPDIR);
    expect(run.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe('3');
    expect(t.recorded.has(run.env.TMPDIR.split('/').pop() as string)).toBe(true);
    expect(JSON.stringify({ args: p.args, env: p.env, header })).not.toContain(TOKEN);
    expect(Object.keys(p.env)).not.toContain('WSLENV');
    expect(run.env.CREW_GIT_DROP).toBeUndefined();
    expect(run.env.CREW_REAL_GIT).toBe('/usr/bin/git');
    expect(t.rootRuns.map((a) => a.at(-1))).not.toContainEqual(expect.stringContaining('git-drop'));
  });

  test('writes the WSL2 settings and an MCP config whose relay reaches the private mcp socket', async () => {
    const t = setup();
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    const header = JSON.parse(p.input.split('\n')[1]) as { argv: string[] };
    const settingsPath = header.argv[header.argv.indexOf('--settings') + 1];
    const settings = JSON.parse(t.writes.get(settingsPath) as string);
    const repos = `/home/crew/.bodhilander/crew/hires/${HIRE}/repos`;
    expect(settings.sandbox.filesystem.allowWrite).toContain(repos);
    expect(t.scripts.some((s) => s.includes(`mkdir -p`) && s.includes(`'${repos}'`))).toBe(true);
    expect(settings.sandbox.filesystem.denyRead).toContain('/home');
    expect(settings.sandbox.filesystem.allowRead.some((x: string) => x.startsWith('/tmp/cr-1000/'))).toBe(true);
    expect(settings.sandbox.filesystem.allowRead.some((x: string) => x.includes('/p-'))).toBe(false);
    expect(JSON.stringify(settings.permissions.deny)).toContain('/home/other');
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(//home/..cache/**)', 'Read(//home/crew/gone/**)']));
    expect(settings.permissions.allow).toEqual(expect.arrayContaining(['mcp__crew_tools__note_read', `Read(//home/crew/.bodhilander/crew/hires/${HIRE}/skills/**)`]));
    expect(settings.permissions.allow).toContain('mcp__crew_tools__start_build');
    const mcp = JSON.parse(t.writes.get(header.argv[header.argv.indexOf('--mcp-config') + 1]) as string);
    const tokenFile = `/home/crew/.bodhilander/crew/hires/${HIRE}/run/mcp-owner.token`;
    expect(mcp.mcpServers.crew_approve.args.slice(2)).toEqual(['/home/crew/.bodhilander/crew/node/bin/node', WSL_MCP_RELAY, 'approve', tokenFile]);
    expect(t.writes.get(tokenFile)).toBe('mcp-token-1');
    expect(JSON.stringify(mcp)).not.toContain(t.writes.get(tokenFile) as string);
    expect(mcp.mcpServers.crew_approve.env.CREW_MCP_SOCKET).toMatch(/^\/tmp\/cr-1000\/p-[a-z2-7]+\/mcp\.sock$/);
    expect(t.writes.get(`/home/crew/.bodhilander/crew/hires/${HIRE}/owner/CLAUDE.md`)).toBe('# Role\n');
  });

  test('relayed connections reach the gateway with this run’s token and the MCP host', async () => {
    const t = setup();
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    const env = (JSON.parse(p.input.split('\n')[1]) as { env: Record<string, string> }).env;
    const a = t.agents[0];
    a.emit({ t: 'open', conn: 1, sock: 'gh' });
    a.emit({ t: 'open', conn: 2, sock: 'mcp' });
    a.emit({ t: 'open', conn: 3, sock: 'broker' });
    expect(t.gatewayConns.map((c) => c.token)).toEqual([env.CREW_GH_TOKEN]);
    expect(t.hostConns).toHaveLength(1);
    expect(a.sent.at(-1)).toEqual({ t: 'end', conn: 3 });
  });

  test('a bad TMPDIR parent holds setup before any agent starts, and records nothing', async () => {
    const t = setup({ parent: 'symbolic link|0|777' });
    expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.repair });
    expect(t.agents).toHaveLength(0);
    expect(t.recorded.size).toBe(0);
    expect(t.unregistered).toContain(uuid(1));
  });

  test('an agent version mismatch reinstalls once, then holds setup and cleans up', async () => {
    const t = setup({ agentVersion: '0.9.0' });
    expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.repair });
    expect(t.reinstalls).toEqual([1]);
    expect(t.agents).toHaveLength(2);
    expect(t.agents.every((a) => a.killed)).toBe(true);
    await Promise.resolve();
    expect(t.scripts.some((s) => s.startsWith('rm -rf /tmp/crt-1000/'))).toBe(true);
  });

  test('a socket root the agent refuses holds setup', async () => {
    const t = setup({ agentAnswer: 'socket-root' });
    expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.repair });
  });

  test('ending a run stops its agent, retires the MCP token and removes the TMPDIR', async () => {
    const t = setup();
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    const name = ((JSON.parse(p.input.split('\n')[1]) as { env: Record<string, string> }).env.TMPDIR).split('/').pop() as string;
    expect(t.runs.liveTmpNames()).toEqual(new Set([name]));
    expect(t.runs.activeCount()).toBe(1);
    t.runs.end(uuid(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.agents[0].killed).toBe(true);
    expect(t.unregistered).toContain(uuid(1));
    expect(t.recorded.has(name)).toBe(false);
    expect(t.runs.liveTmpNames().size).toBe(0);
    expect(t.runs.activeCount()).toBe(0);
  });

  test('a run counts as active from the moment prepare starts, until it holds or ends', async () => {
    const t = setup({ mode: 'login', signedIn: false });
    const p = t.runs.prepare(job(), 'chat:owner', 'run-1');
    expect(t.runs.activeCount()).toBe(1);
    expect(await p).toEqual({ hold: HOLD_SIGNED_OUT });
    expect(t.runs.activeCount()).toBe(0);
  });

  test('a signed-out account or a missing broker holds before anything is made in the distro', async () => {
    const t = setup({ signedIn: false });
    expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SIGNED_OUT });
    expect(t.scripts).toEqual([`test -s '${wslAccountDir('a1')}/.credentials.json'`]);
    const u = setup({ broker: false });
    expect(await u.runs.prepare(job(), 'chat:owner', 'run-1')).toEqual({ hold: HOLD_SETUP });
    expect(u.scripts.every((s) => s.startsWith('test -s'))).toBe(true);
  });

  test("the hire's handbook is the cwd's CLAUDE.md and its pinned skills replace the hire's skills dir", async () => {
    const t = setup({ handbook: (id) => `# Handbook for ${id}\n`, skills: () => [{ path: 'triage.md', content: '# Triage\n' }, { path: 'board/read.md', content: '# Board\n' }] });
    await t.runs.prepare(job(), 'chat:owner', 'run-1');
    const H = `/home/crew/.bodhilander/crew/hires/${HIRE}`;
    expect(t.writes.get(`${H}/owner/CLAUDE.md`)).toBe(`# Handbook for ${HIRE}\n`);
    expect(t.writes.get(`${H}/skills/triage.md`)).toBe('# Triage\n');
    expect(t.writes.get(`${H}/skills/board/read.md`)).toBe('# Board\n');
    expect(t.scripts.some((s) => /rm -rf .*'[^']*\/skills' && mkdir -p '[^']*\/skills'/.test(s) && s.includes(`'${H}/skills'`))).toBe(true);
    expect(t.writes.get(`${H}/git/gitconfig`)).toContain('excludesFile = /dev/null');
    expect(t.scripts.some((s) => s.includes(wslSweepSteering(`${H}/owner`)))).toBe(true);
  });

  test("the hire's snapshots are unpacked read-only into the cwd's knowledge/ in one exec, and the handbook is given them", async () => {
    const snaps = [{ product: 'care', ref: 'r', checkedAt: 0, files: [{ path: 'README.md', text: '# Care', truncated: false }, { path: 'CLAUDE.md', text: 'no', truncated: false }] }];
    const given: unknown[] = [];
    const t = setup({ knowledge: async () => snaps, handbook: (_id, k) => (given.push(k), '# Role\n') });
    await t.runs.prepare(job(), 'chat:owner', 'run-1');
    const H = `/home/crew/.bodhilander/crew/hires/${HIRE}`;
    expect(given).toEqual([snaps]);
    expect(t.writes.get(`${H}/run/knowledge-unpack.js`)).toBe(WSL_KNOWLEDGE_UNPACK);
    const unpack = t.execs.filter((e) => e.script.includes('knowledge-unpack.js') && !e.script.includes('mv -f'));
    expect(unpack.map((e) => e.script)).toEqual([`/home/crew/.bodhilander/crew/node/bin/node '${H}/run/knowledge-unpack.js' '${H}/owner/knowledge'`]);
    expect(JSON.parse(unpack[0].input)).toEqual([['care/README.md', '# Care']]);
  });

  test('a failed unpack fails the run rather than start it on a half-written knowledge folder', async () => {
    const t = setup({ knowledge: async () => [], unpackFails: true });
    await expect(t.runs.prepare(job(), 'chat:owner', 'run-1')).rejects.toThrow(/knowledge/);
  });

  test('a skill path that leaves the skills dir or needs shell quoting is refused', async () => {
    for (const bad of ['../owner/CLAUDE.md', 'a b.md', 'x;rm -rf ~.md', "q'.md"]) {
      const t = setup({ skills: () => [{ path: bad, content: 'x' }] });
      expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
      expect(t.agents).toHaveLength(0);
    }
  });

  test('steering the Hub has not synced holds setup before any agent starts', async () => {
    const t = setup({ handbook: () => { throw new SteeringUnavailable('the role has not synced'); } });
    expect(await t.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
    expect(t.agents).toHaveLength(0);
    const u = setup({ skills: () => { throw new SteeringUnavailable('no bundle'); } });
    expect(await u.runs.prepare(job(), 'chat:owner', 'run-1')).toMatchObject({ hold: HOLD_SETUP, reason: SETUP_REASONS.steering });
    expect(u.agents).toHaveLength(0);
  });

  test("the hire's own time zone decides whether the thread's session is resumed", async () => {
    const resumed = async (zone: string) => {
      const t = setup({ timeZone: (hireId) => (hireId === HIRE ? zone : 'UTC') });
      t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, updated_at) VALUES (?, 'chat:owner', 's-1', '2026-11-27 01:00:00')`).run(HIRE);
      const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
      return p.sessionId;
    };
    expect(await resumed('UTC')).toBe('s-1');
    expect(await resumed('America/Los_Angeles')).toBeNull();
  });

  test('tainted clones are removed inside BodhiCrew before the run, the mark cleared, and the hire told', async () => {
    const t = setup();
    const repos = `/home/crew/.bodhilander/crew/hires/${HIRE}/repos`;
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(t.scripts.some((s) => s.startsWith(`umask 077 && rm -rf '${repos}' && mkdir -p`))).toBe(true);
    expect(clonesTainted(t.db, HIRE)).toBe(false);
    expect(p.input).toContain(CLONES_REMADE);
  });

  test('clean clones are never removed, and the hire is told nothing', async () => {
    const t = setup();
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(t.scripts.some((s) => s.includes(`rm -rf '/home/crew/.bodhilander/crew/hires/${HIRE}/repos'`))).toBe(false);
    expect(p.input).not.toContain(CLONES_REMADE);
  });

  test('a run that fails after the clones were removed leaves the notice for the next session', async () => {
    const t = setup({ writeFailsOnce: true });
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    await expect(t.runs.prepare(job(), 'chat:owner', 'run-1')).rejects.toThrow();
    expect(clonesTainted(t.db, HIRE)).toBe(false);
    expect(((await t.runs.prepare(job(), 'chat:owner', 'run-2')) as PreparedRun).input).toContain(CLONES_REMADE);
  });

  test('a failed folder setup keeps the clone mark, so the next run removes them', async () => {
    const t = setup({ regenFails: true });
    markTainted(t.db, HIRE, 'chat:x', 'issue-body');
    await t.runs.prepare(job(), 'chat:owner', 'run-1');
    expect(clonesTainted(t.db, HIRE)).toBe(true);
  });

  test('a card resuming a tainted session inside BodhiCrew keeps the clones and re-marks them', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 's-1', 'a1', '2026-11-27 11:59:00')`).run(HIRE);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    await t.runs.prepare(job({ kind: 'card', text: 'carry on' }), 'chat:owner', 'run-1');
    expect(t.scripts.some((s) => s.includes(`rm -rf '/home/crew/.bodhilander/crew/hires/${HIRE}/repos'`))).toBe(false);
    expect(clonesTainted(t.db, HIRE)).toBe(true);
  });

  test('a session made under another account is not resumed inside BodhiCrew either', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id, updated_at) VALUES (?, 'chat:owner', 's-1', 'a2', '2026-11-27 11:59:00')`).run(HIRE);
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    expect(p.sessionId).toBeNull();
    expect(t.raw.query(`SELECT event FROM crew_audit WHERE event = 'session-other-account'`).all()).toHaveLength(1);
  });

  test('the run reads its own git config, never the global one', async () => {
    const t = setup();
    const p = (await t.runs.prepare(job(), 'chat:owner', 'run-1')) as PreparedRun;
    const run = JSON.parse(p.input.split('\n')[1]) as { env: Record<string, string> };
    expect(run.env.GIT_CONFIG_GLOBAL).toBe(`/home/crew/.bodhilander/crew/hires/${HIRE}/git/gitconfig`);
  });

  test('an account id that is not a plain id is never turned into a distro path', () => {
    expect(() => wslAccountDir('../root')).toThrow();
  });
});

describe('the per-level listing inside BodhiCrew', () => {
  test.skipIf(process.platform === 'win32')('lists every entry, dot-dot names and dangling links included, whatever the name holds', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'levels-'));
    try {
      const a = path.join(root, 'a');
      const b = path.join(root, 'b');
      const c = path.join(root, 'missing');
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      const names = ['plain', '.hidden', '..cache', 'two\nlines', 'tab\there', "quo'te", '*'];
      for (const n of names) fs.writeFileSync(path.join(a, n), '');
      fs.symlinkSync(path.join(root, 'nowhere'), path.join(a, 'gone'));
      const r = spawnSync('sh', ['-c', listLevelsScript([a, b, c])], { encoding: 'utf8' });
      const levels = parseLevels([a, b, c], r.stdout);
      expect([...levels[a]].sort()).toEqual([...names, 'gone'].sort());
      expect(levels[b]).toEqual([]);
      expect(levels[c]).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a line for a directory not asked about is ignored', () => {
    expect(parseLevels(['/home'], level('/etc', ['passwd']) + level('/home', ['crew']))).toEqual({ '/home': ['crew'] });
  });
});

describe("the account a login inside BodhiCrew recorded", () => {
  const reply = (code: number, stdout: string) => async (script: string) => (expect(script).toBe(`cat '/home/crew/.bodhilander/crew/accounts/a1/.claude.json'`), { code, stdout, stderr: '' });

  test('is read from the account dir: uuid and email, or nothing', async () => {
    expect(await wslIdentity(reply(0, JSON.stringify({ oauthAccount: { accountUuid: ' u-1 ', emailAddress: 'a@x.com' } })), 'a1')).toEqual({ accountUuid: 'u-1', email: 'a@x.com' });
    for (const [code, out] of [[1, ''], [0, 'not json'], [0, '{}'], [0, JSON.stringify({ oauthAccount: { accountUuid: 'u-1' } })]] as const) {
      expect(await wslIdentity(reply(code, out), 'a1')).toBeNull();
    }
  });
});
