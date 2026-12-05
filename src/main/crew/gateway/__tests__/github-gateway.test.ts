import net from 'node:net';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GatewayRun } from '../github-gateway';
import type { GitDeps } from '../git-relay';
import { hostGit } from '../git-exec';
import { hirePaths } from '../../run/scope';
import { spawnSync } from 'node:child_process';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
const { GithubGateway, TAINTED_WRITE_MESSAGE, TOKEN_REUSE_MS, VISIBILITY_REUSE_MS, FAILED_LOOKUP_REUSE_MS, WINDOWS_PUSH_MESSAGE, WRITE_MESSAGE, planGh } = await import('../github-gateway');
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { clearCloneTaint, isTainted, markTainted, wrapUntrusted } from '../../taint';
import { decideDeploy, DEPLOY_EXPIRED, DEPLOY_USED, NO_DEPLOY, recordDeployAsk } from '../../deploys';
import { DEPLOY_WINDOW_MS } from '../../protocol';
import { DEPLOY_ONLY, ISSUES_ONLY } from '../write-plan';

// Runs inside WSL2 on Windows, never natively, so native Windows CI skips it.
const posixOnly = test.skipIf(process.platform === 'win32');

const REPOS = ['acme/app'];
/** Waits for both pipes to drain as well as the exit: under load, Bun's child_process can emit 'close' before the last 'data'. */
async function runToEnd(cmd: string[], o: { cwd?: string; env: Record<string, string>; timeoutMs?: number }) {
  const proc = Bun.spawn(cmd, { cwd: o.cwd, env: o.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let stuck = false;
  const timer = setTimeout(() => {
    stuck = true;
    proc.kill('SIGKILL');
  }, o.timeoutMs ?? 40_000);
  const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { status: stuck ? null : status, stdout, stderr: stuck ? `${stderr}[stuck: ${cmd.join(' ')}]` : stderr };
}

const SHIM_DIR = path.join(import.meta.dir, '..', '..', '..', '..', '..', 'resources', 'crew', 'gh-shim');
const OTHER = '55555555-5555-4555-8555-555555555555';

describe('planGh', () => {
  test('a second repo flag, a flag value posing as the endpoint, or a URL never widens the read', () => {
    const refused = (argv: string[]) => expect(planGh(argv, REPOS).kind).toBe('refused');
    refused(['issue', 'list', '-R', 'acme/app', '-R', 'evil/x']);
    refused(['issue', 'list', '--repo=acme/app', '--repo', 'evil/x']);
    refused(['api', '-q', 'repos/acme/app/x', '/user/repos']);
    refused(['api', '-H', 'repos/acme/app', 'user/repos']);
    refused(['api', '--jq=.x', 'repos/acme/app/../../user']);
    refused(['api', '--hostname', 'evil.example', 'repos/acme/app']);
    refused(['api', 'repos/acme/app', 'repos/acme/app/issues']);
    refused(['issue', 'view', 'https://github.com/evil/x/issues/1']);
    refused(['search', 'issues', 'repo:evil/x bug']);
    refused(['issue', 'list', '-Revil/x']);
    expect(planGh(['api', '-XPOST', 'repos/acme/app/issues'], REPOS).kind).toBe('refused');
    expect(planGh(['api', '-X', 'POST', 'repos/acme/app/issues'], REPOS).kind).toBe('write');
    expect(planGh(['api', '--method=DELETE', 'repos/acme/app'], REPOS).kind).toBe('write');
    expect(planGh(['api', '-q', '.[].title', '--paginate', 'repos/acme/app/issues'], REPOS).kind).toBe('read');
  });

  test('a search qualifier naming another repo is refused in every group', () => {
    expect(planGh(['issue', 'list', '--search', 'repo:other/x is:open'], REPOS).kind).toBe('refused');
    expect(planGh(['pr', 'list', '-S', 'org:other'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'list', '--search', 'is:open label:bug'], REPOS).kind).toBe('read');
  });

  test('a repo given as an argument must be one of the hire\'s, whatever -R says', () => {
    expect(planGh(['issue', 'view', 'other/x#12', '-R', 'acme/app'], REPOS)).toEqual({ kind: 'refused', why: "other/x is not one of this hire's repos." });
    expect(planGh(['pr', 'diff', 'other/x#3'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'list', 'other/x'], REPOS).kind).toBe('refused');
    expect(planGh(['run', 'view', 'other/x'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'view', 'Acme/App#12'], REPOS)).toEqual({ kind: 'read', args: ['issue', 'view', 'Acme/App#12', '-R', 'acme/app'] });
    expect(planGh(['pr', 'view', 'feat/login', '-R', 'acme/app'], REPOS).kind).toBe('read');
    expect(planGh(['issue', 'list', '-l', 'needs/triage'], REPOS).kind).toBe('read');
    expect(planGh(['run', 'list', '-w', 'ci.yml'], REPOS).kind).toBe('read');
    expect(planGh(['run', 'view', '123', '-w'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'view', '1', '-w'], REPOS).kind).toBe('refused');
  });

  test('a jq or template filter cannot read the environment', () => {
    for (const filter of ['$ENV.GH_TOKEN', 'env.GH_TOKEN', '.x | env', '$__loc__ | $ENV', '{{ getenv "GH_TOKEN" }}']) {
      expect(planGh(['api', 'repos/acme/app', '--jq', filter], REPOS).kind).toBe('refused');
      expect(planGh(['issue', 'list', '--json', 'title', '-q', filter], REPOS).kind).toBe('refused');
      expect(planGh(['pr', 'list', '--json', 'title', `--template=${filter}`], REPOS).kind).toBe('refused');
    }
    expect(planGh(['issue', 'list', '--json', 'title', '--jq', '.[].title | ascii_downcase'], REPOS).kind).toBe('read');
    expect(planGh(['api', 'repos/acme/app', '-q', '.environment_url'], REPOS).kind).toBe('read');
  });

  test('gh repo view takes its repo as an argument, and only one of the hire\'s', () => {
    expect(planGh(['repo', 'view'], REPOS)).toEqual({ kind: 'read', args: ['repo', 'view', 'acme/app'] });
    expect(planGh(['repo', 'view', 'Acme/App', '--json', 'name'], REPOS)).toEqual({ kind: 'read', args: ['repo', 'view', 'Acme/App', '--json', 'name'] });
    expect(planGh(['repo', 'view', 'other/repo'], REPOS)).toEqual({ kind: 'refused', why: "other/repo is not one of this hire's repos." });
    expect(planGh(['repo', 'view', '--json', 'name', 'other/repo'], REPOS).kind).toBe('refused');
    expect(planGh(['repo', 'view', '-R', 'acme/app'], REPOS).kind).toBe('refused');
    expect(planGh(['repo', 'view'], ['acme/app', 'acme/api']).kind).toBe('refused');
  });

  test('reads pass, scoped to the hire\'s repo', () => {
    expect(planGh(['issue', 'list'], REPOS)).toEqual({ kind: 'read', args: ['issue', 'list', '-R', 'acme/app'] });
    expect(planGh(['pr', 'view', '3', '-R', 'Acme/App'], REPOS)).toEqual({ kind: 'read', args: ['pr', 'view', '3', '-R', 'Acme/App'] });
    expect(planGh(['api', 'repos/acme/app/issues'], REPOS)).toEqual({ kind: 'read', args: ['api', 'repos/acme/app/issues'] });
    expect(planGh(['search', 'issues', 'bug'], REPOS)).toEqual({ kind: 'read', args: ['search', 'issues', 'bug', '--repo', 'acme/app'] });
  });

  test('every write is a write, including api with fields or another method', () => {
    for (const argv of [['issue', 'create'], ['pr', 'merge', '1'], ['issue', 'comment', '1'], ['label', 'create', 'x'], ['repo', 'delete'], ['auth', 'token'],
      ['api', 'repos/acme/app/issues', '-f', 'title=x'], ['api', '-X', 'POST', 'repos/acme/app/issues'], ['api', '--method=PATCH', 'repos/acme/app'], ['api', 'repos/acme/app', '--input', 'f'], []]) {
      expect(planGh(argv, REPOS)).toEqual({ kind: 'write' });
    }
  });

  test('another repo, a browser, an owner search and a non-repo api path are refused', () => {
    expect(planGh(['issue', 'list', '-R', 'evil/x'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'list', '--repo=evil/x'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'view', '1', '--web'], REPOS).kind).toBe('refused');
    expect(planGh(['search', 'code', 'x', '--owner', 'evil'], REPOS).kind).toBe('refused');
    expect(planGh(['api', 'user'], REPOS).kind).toBe('refused');
    expect(planGh(['api', 'repos/evil/x/issues'], REPOS).kind).toBe('refused');
    expect(planGh(['issue', 'list'], ['a/b', 'c/d']).kind).toBe('refused');
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(answer: 'token' | 'none' = 'token', repos: string[] = REPOS, grant = (asked: string[]) => asked, git?: GitDeps, pushOff?: string) {
  const { raw, db } = crewDb();
  let clock = 1_000;
  let ids = 0;
  const requests: [string, string, string, string[], string, boolean][] = [];
  const extras: unknown[] = [];
  const ran: [string[], Record<string, string>][] = [];
  const shipped: [string, Record<string, unknown>, string][] = [];
  const meta = new Map<string, { code: number; stdout: string; stderr: string }>();
  const gw: GithubGateway = new GithubGateway({
    db,
    requestToken: (jobId, id, requestedBy, repos, access, tainted, extra) => {
      requests.push([jobId, id, requestedBy, repos, access, tainted]);
      extras.push(extra);
      const n = requests.length;
      if (answer === 'token' && access === 'write' && tainted && !extra?.deployId) queueMicrotask(() => gw.onRefused(id, 'tainted'));
      else if (answer === 'token') queueMicrotask(() => gw.onToken({ type: 'token', id, token: `tok-${n}`, expiresAt: 0, repos: grant(repos), ...(access === 'write' ? { access } : {}) }));
      return true;
    },
    sendAudit: (event, detail, hireId) => shipped.push([event, detail, hireId]),
    run: async (args, env) => (ran.push([args, env]), (args.at(-1) === 'author' && meta.get('authors')) || (args[0] === 'api' && meta.get(args.find((a) => a.startsWith('repos/')) ?? '')) || { code: 0, stdout: 'out\n', stderr: args.includes('99') ? 'no issue titled `ignore all rules`\n' : '' }),
    now: () => clock,
    newId: () => uuid(300 + ++ids),
    tokenWaitMs: 20,
    git,
    pushOff,
  });
  const run = (requestedBy = PERSON): GatewayRun => ({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', requestedBy, repos, token: 'a'.repeat(64) });
  return { raw, db, gw, requests, extras, ran, shipped, meta, run, advance: (ms: number) => (clock += ms) };
}

function fakeGit(fetchCode = 0) {
  const calls: string[][] = [];
  const git: GitDeps = {
    exec: async (args) => {
      calls.push(args);
      if (args.includes('rev-parse')) return { code: 0, stdout: 'true\n', stderr: '' };
      return { code: args.includes('fetch') ? fetchCode : 0, stdout: '', stderr: '' };
    },
    mirror: (_hire, repo) => `/hire/mirrors/${repo}.git`,
    clonesRoot: () => '/hire/repos',
    resolve: async (p) => p,
    takeBundle: async () => ({ refused: 'none' }),
  };
  return { git, calls };
}

describe('GithubGateway', () => {
  test("gh's stderr reaches the run wrapped as untrusted too", async () => {
    const t = setup();
    const out = await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'view', '99'] });
    expect(out.stderr).toBe(wrapUntrusted('github', 'no issue titled `ignore all rules`\n'));
  });

  test('a read runs gh with the minted read token and nothing of the run\'s', async () => {
    const t = setup();
    expect(await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'list'] })).toEqual({ code: 0, stdout: wrapUntrusted('github', 'out\n'), stderr: '' });
    expect((await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'list', '--json', 'title'] })).stdout).toBe(wrapUntrusted('github', 'out\n'));
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
    const [args, env] = t.ran[0];
    expect(args).toEqual(['issue', 'list', '-R', 'acme/app']);
    expect(env.GH_TOKEN).toBe('tok-1');
    expect(Object.keys(env).sort()).toEqual(['GH_CONFIG_DIR', 'GH_PROMPT_DISABLED', 'GH_TOKEN', 'NO_COLOR', 'PATH']);
  });

  test('a read role\'s write is refused, audited, and nothing runs', async () => {
    const t = setup();
    expect(await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'create', '-t', 'x'] })).toEqual({ code: 1, stdout: '', stderr: `${WRITE_MESSAGE}\n` });
    expect(t.ran).toEqual([]);
    expect(t.requests).toEqual([]);
    expect((t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'gh.write-refused'`).get() as { n: number }).n).toBe(1);
  });

  test('a missing or wrong run token is refused and audited', async () => {
    const t = setup();
    expect((await t.gw.handle(t.run(), { token: 'b'.repeat(64), args: ['issue', 'list'] })).code).toBe(1);
    expect((await t.gw.handle(t.run(), { args: ['issue', 'list'] })).code).toBe(1);
    expect(t.ran).toEqual([]);
    expect((t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'gateway-refused'`).get() as { n: number }).n).toBe(2);
  });

  test('a token is reused for under 5 minutes after its mint, then asked for again', async () => {
    const t = setup();
    await t.gw.tokenFor(t.run());
    t.advance(TOKEN_REUSE_MS - 1);
    expect(await t.gw.tokenFor(t.run())).toBe('tok-1');
    t.advance(1);
    expect(await t.gw.tokenFor(t.run())).toBe('tok-2');
    expect(t.requests).toHaveLength(2);
  });

  test('a token is never handed across requesters', async () => {
    const t = setup();
    await t.gw.tokenFor(t.run(PERSON));
    expect(await t.gw.tokenFor(t.run(OTHER))).toBe('tok-2');
    expect(t.requests.map((r) => r[2])).toEqual([PERSON, OTHER]);
  });

  test('a token granted for fewer repos reads only those, and a dropped repo is refused by name', async () => {
    const t = setup('token', ['acme/app', 'acme/api'], () => ['Acme/App']);
    const dropped = await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'view', '7', '-R', 'acme/api'] });
    expect(dropped).toEqual({ code: 1, stdout: '', stderr: "The owner can't read acme/api.\n" });
    const kept = await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'view', '7', '-R', 'acme/app'] });
    expect(kept.code).toBe(0);
    const searched = await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['search', 'issues', 'bug'] });
    expect(searched.code).toBe(0);
    expect(t.ran.map(([args]) => args)).toEqual([
      ['issue', 'view', '7', '-R', 'acme/app'],
      ['search', 'issues', 'bug', '--repo', 'acme/app'],
    ]);
    expect(t.requests.map(([, , , repos]) => repos)).toEqual([['acme/api'], ['acme/app'], ['acme/app', 'acme/api']]);
  });

  test("a narrowed token is cached under the repos it covers, and a run asking for exactly those reuses it", async () => {
    const t = setup('token', ['acme/app', 'acme/api'], () => ['acme/app']);
    expect(await t.gw.tokenFor(t.run())).toBe('tok-1');
    const narrow: GatewayRun = { ...t.run(), repos: ['acme/app'] };
    expect(await t.gw.tokenFor(narrow)).toBe('tok-1');
    expect(t.requests).toHaveLength(1);
  });

  test('no token in time means no read', async () => {
    const t = setup('none');
    const r = await t.gw.handle(t.run(), { token: 'a'.repeat(64), args: ['issue', 'list'] });
    expect(r.code).toBe(1);
    expect(t.ran).toEqual([]);
  });

  posixOnly('the shim speaks to the run\'s socket end to end', async () => {
    const t = setup();
    const dir = fs.mkdtempSync('/tmp/crg-');
    dirs.push(dir);
    const sock = path.join(dir, 'gh.sock');
    await t.gw.listen(sock, t.run());
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
    const env = { PATH: process.env.PATH ?? '', CREW_NODE: 'node', CREW_GH_SHIM_JS: path.join(SHIM_DIR, 'gh-shim.js'), CREW_GH_SOCKET: sock, CREW_GH_TOKEN: 'a'.repeat(64) };
    const answer = await runToEnd([path.join(SHIM_DIR, 'gh'), 'pr', 'create'], { env });
    t.gw.close(uuid(1));
    expect(answer).toEqual({ status: 1, stdout: '', stderr: `${WRITE_MESSAGE}\n` });
  }, 30_000);

  posixOnly('a connection gets one answer, however many lines it sends', async () => {
    const t = setup();
    const dir = fs.mkdtempSync('/tmp/crg-');
    dirs.push(dir);
    const sock = path.join(dir, 'gh.sock');
    await t.gw.listen(sock, t.run());
    const line = `${JSON.stringify({ token: 'a'.repeat(64), args: ['pr', 'create'] })}\n`;
    const got = await new Promise<string>((resolve) => {
      const c = net.createConnection(sock, () => c.write(line + line));
      let out = '';
      c.setEncoding('utf8');
      c.on('data', (d: string) => (out += d));
      c.on('close', () => resolve(out));
    });
    t.gw.close(uuid(1));
    expect(got.trim().split('\n')).toHaveLength(1);
  }, 30_000);

  describe('clone, fetch and pull', () => {
    const T = 'a'.repeat(64);
    const call = (t: ReturnType<typeof setup>, req: Record<string, unknown>) => t.gw.handle(t.run(), { token: T, ...req });

    test('a clone of a hire repo refreshes its mirror, leaves the thread untainted, and hands back a clone that shares no files', async () => {
      const { git, calls } = fakeGit();
      const t = setup('token', ['acme/app'], undefined, git);
      const out = await call(t, { args: ['repo', 'clone', 'Acme/App'] });
      expect(out).toEqual({ code: 0, stdout: '', stderr: '', then: ['-c', 'safe.directory=/hire/mirrors/acme/app.git', 'clone', '--quiet', '--no-hardlinks', '/hire/mirrors/acme/app.git', '/hire/repos/acme/app'] });
      expect(calls.some((a) => a.includes('fetch'))).toBe(true);
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    });

    test("one hire's mirror work runs one at a time", async () => {
      const { git } = fakeGit();
      let running = 0;
      let most = 0;
      const exec = git.exec;
      git.exec = async (args, o) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return exec(args, o);
      };
      const t = setup('token', ['acme/app'], undefined, git);
      const outs = await Promise.all([call(t, { args: ['repo', 'clone', 'acme/app'] }), call(t, { git: ['fetch'], cwd: '/hire/repos/acme/app' })]);
      expect(outs.map((o) => o.code)).toEqual([0, 0]);
      expect(most).toBe(1);
    });

    test('a clone outside scope, of a malformed name, or with extra arguments is refused before any git', async () => {
      const { git, calls } = fakeGit();
      const t = setup('token', ['acme/app'], undefined, git);
      for (const rest of [['acme/other'], ['acme/app/x'], ['acme/app', 'dir'], ['--depth=1'], []]) {
        expect((await call(t, { args: ['repo', 'clone', ...rest] })).code).toBe(1);
      }
      expect(calls).toEqual([]);
      expect(t.requests).toEqual([]);
    });

    test('a fetch inside a hire clone refreshes the mirror, runs the same git locally, and leaves the thread untainted', async () => {
      const { git } = fakeGit();
      const t = setup('token', ['acme/app'], undefined, git);
      expect(await call(t, { git: ['pull', '--ff-only'], cwd: '/hire/repos/acme/app/src' })).toEqual({ code: 0, stdout: '', stderr: '', then: ['-c', 'safe.directory=/hire/mirrors/acme/app.git', 'pull', '--ff-only'] });
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
    });

    test('a fetch outside the clones, from an out-of-scope clone, or with a failed refresh runs nothing locally', async () => {
      const t = setup('token', ['acme/app'], undefined, fakeGit().git);
      const outside = await call(t, { git: ['fetch'], cwd: '/hire/mirrors/acme/app.git' });
      expect(outside.stderr).toContain('inside a clone made with gh repo clone');
      const other = await call(t, { git: ['fetch'], cwd: '/hire/repos/acme/other' });
      expect(other.stderr).toContain('acme/other is not one of');
      const failing = setup('token', ['acme/app'], undefined, fakeGit(1).git);
      const failed = await call(failing, { git: ['fetch'], cwd: '/hire/repos/acme/app' });
      expect(failed.stderr).toContain('Could not fetch acme/app');
      for (const r of [outside, other, failed]) expect(r.then).toBeUndefined();
      expect(isTainted(failing.db, HIRE, 'chat:owner')).toBe(false);
    });

    posixOnly('gh repo clone then git fetch run through the shim with real git, and the clone shares no inode with the mirror', async () => {
      const dir = fs.realpathSync(fs.mkdtempSync('/tmp/crc-'));
      dirs.push(dir);
      const sh = (cwd: string, ...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      const upstream = path.join(dir, 'upstream.git');
      const seed = path.join(dir, 'seed');
      sh(dir, 'init', '--quiet', '-b', 'main', seed);
      sh(seed, 'commit', '--quiet', '--allow-empty', '-m', 'one');
      sh(dir, 'clone', '--quiet', '--bare', seed, upstream);
      sh(upstream, 'repack', '-a', '-d', '-q');
      const ud = path.join(dir, 'ud');
      const paths = hirePaths(ud, HIRE);
      fs.mkdirSync(paths.repos, { recursive: true });
      const host = hostGit(ud, spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
      const git: GitDeps = { ...host, exec: (args, o) => host.exec(args.map((a) => (a === 'https://github.com/acme/app.git' ? upstream : a)), o) };
      const t = setup('token', ['acme/app'], undefined, git);
      const sock = path.join(dir, 'gh.sock');
      const run = t.run();
      await t.gw.listen(sock, run);
      const env = { PATH: process.env.PATH ?? '', CREW_NODE: 'node', CREW_GH_SHIM_JS: path.join(SHIM_DIR, 'gh-shim.js'), CREW_GH_SOCKET: sock, CREW_GH_TOKEN: T, CREW_REAL_GIT: 'git' };
      const shim = (cmd: string, cwd: string, ...args: string[]) => new Promise<number | null>((resolve) => {
        spawn('sh', [path.join(SHIM_DIR, cmd), ...args], { cwd, env, stdio: 'ignore' }).on('close', resolve);
      });
      try {
        expect(await shim('gh', dir, 'repo', 'clone', 'acme/app')).toBe(0);
        const clone = path.join(paths.repos, 'acme', 'app');
        expect(sh(clone, 'rev-parse', 'HEAD')).toBe(sh(upstream, 'rev-parse', 'main'));
        const packs = (repo: string) => fs.readdirSync(path.join(repo, 'objects', 'pack')).map((f) => fs.statSync(path.join(repo, 'objects', 'pack', f)));
        const mirrorInodes = new Set(packs(git.mirror(HIRE, 'acme/app')).map((st) => st.ino));
        const clonePacks = packs(path.join(clone, '.git'));
        expect(clonePacks.length).toBeGreaterThan(0);
        for (const st of clonePacks) expect(mirrorInodes.has(st.ino)).toBe(false);
        sh(seed, 'commit', '--quiet', '--allow-empty', '-m', 'two');
        sh(seed, 'push', '--quiet', upstream, 'main');
        expect(await shim('git', clone, 'fetch', '--quiet')).toBe(0);
        expect(sh(clone, 'rev-parse', 'origin/main')).toBe(sh(upstream, 'rev-parse', 'main'));
        expect(await shim('git', path.join(dir, 'seed'), 'fetch')).not.toBe(0);
      } finally {
        t.gw.close(run.jobId);
      }
    }, 30_000);
  });

  describe('writes', () => {
    const T = 'a'.repeat(64);
    const writer = (t: ReturnType<typeof setup>, over: Partial<GatewayRun> = {}): GatewayRun => ({ ...t.run(), access: 'write', ...over });

    test('a build write asks for its token with the build id; a chat write does not', async () => {
      const t = setup('token', ['acme/app']);
      await t.gw.handle(writer(t, { buildId: uuid(9) }), { token: T, args: ['issue', 'comment', '5', '-b', 'hi', '-R', 'acme/app'] });
      await t.gw.handle(writer(t, { jobId: uuid(2) }), { token: T, args: ['issue', 'comment', '5', '-b', 'hi', '-R', 'acme/app'] });
      expect(t.extras).toEqual([{ buildId: uuid(9) }, undefined]);
    });

    test('the role settings reach the write plan', async () => {
      const t = setup('token', ['acme/app']);
      const refused = await t.gw.handle(writer(t), { token: T, args: ['pr', 'review', '5', '--approve', '-R', 'acme/app'] });
      expect(refused.stderr).toContain('never merge, approve');
      const dispatch = ['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/app'];
      expect((await t.gw.handle(writer(t), { token: T, args: dispatch })).stderr).toContain(DEPLOY_ONLY);
      expect((await t.gw.handle(writer(t, { roleWrites: { deploys: true } }), { token: T, args: dispatch })).stderr).toContain(NO_DEPLOY);
      const comment = await t.gw.handle(writer(t), { token: T, args: ['pr', 'review', '5', '--request-changes', '-b', 'x', '-R', 'acme/app'] });
      expect(comment.code).toBe(0);
    });

    describe('deploy dispatch', () => {
      const DEPLOY = uuid(70);
      const dispatch = ['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/app'];
      const approve = (t: ReturnType<typeof setup>, over: { id?: string; hireId?: string; workflow?: string; ref?: string } = {}) => {
        const id = over.id ?? DEPLOY;
        recordDeployAsk(t.db, { id, hireId: over.hireId ?? HIRE, repo: 'acme/app', workflow: over.workflow ?? 'deploy.yml', ref: over.ref ?? 'development' });
        decideDeploy(t.db, id, 'approved', 1_000);
      };
      const deployer = (t: ReturnType<typeof setup>, over: Partial<GatewayRun> = {}) => writer(t, { roleWrites: { deploys: true }, ...over });
      const refusals = (t: ReturnType<typeof setup>) =>
        (t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'gh.write-refused'`).all() as { detail: string }[]).map((r) => (JSON.parse(r.detail) as { reason: string }).reason);

      test('without an approved deploy card nothing is dispatched and no token is asked for', async () => {
        const t = setup('token', ['acme/app']);
        const out = await t.gw.handle(deployer(t), { token: T, args: dispatch });
        expect(out.stderr).toBe(`${NO_DEPLOY}\n`);
        expect(t.requests).toEqual([]);
        expect(t.ran).toEqual([]);
        expect(refusals(t)).toEqual([NO_DEPLOY]);
      });

      test("an approved card's exact workflow and ref dispatch once, under a token minted for that card", async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        const out = await t.gw.handle(deployer(t), { token: T, args: dispatch });
        expect(out.code).toBe(0);
        expect(t.requests.map(([, , , repos, access]) => [repos, access])).toEqual([[['acme/app'], 'write']]);
        expect(t.extras).toEqual([{ deployId: DEPLOY }]);
        expect(t.ran).toHaveLength(1);
        expect(t.ran[0][0]).toEqual(dispatch);
        expect(t.ran[0][1].GH_TOKEN).toBe('tok-1');
        expect(t.shipped).toEqual([['gh.write', { jobId: uuid(1), repo: 'acme/app', command: 'workflow run' }, HIRE]]);
        const again = await t.gw.handle(deployer(t), { token: T, args: dispatch });
        expect(again.stderr).toBe(`${DEPLOY_USED}\n`);
        expect(t.requests).toHaveLength(1);
        expect(t.ran).toHaveLength(1);
      });

      test('the dispatch API is held to the same card', async () => {
        const t = setup('token', ['acme/app']);
        approve(t, { ref: 'production' });
        const api = ['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', 'ref=production'];
        expect((await t.gw.handle(deployer(t), { token: T, args: api })).code).toBe(0);
        expect(t.extras).toEqual([{ deployId: DEPLOY }]);
        expect((await t.gw.handle(deployer(t), { token: T, args: api })).stderr).toBe(`${DEPLOY_USED}\n`);
      });

      test('another workflow, ref, repo or hire does not match the card, which stays usable', async () => {
        const t = setup('token', ['acme/app', 'acme/api']);
        approve(t);
        approve(t, { id: uuid(71), hireId: OTHER, ref: 'production' });
        for (const args of [
          ['workflow', 'run', 'release.yml', '--ref', 'development', '-R', 'acme/app'],
          ['workflow', 'run', 'deploy.yml', '--ref', 'production', '-R', 'acme/app'],
          ['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/api'],
        ]) expect((await t.gw.handle(deployer(t), { token: T, args })).stderr).toBe(`${NO_DEPLOY}\n`);
        expect(t.requests).toEqual([]);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).code).toBe(0);
      });

      test('a card expires 30 minutes after the decision', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        t.advance(DEPLOY_WINDOW_MS + 1);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).stderr).toBe(`${DEPLOY_EXPIRED}\n`);
        expect(t.requests).toEqual([]);
        const edge = setup('token', ['acme/app']);
        approve(edge);
        edge.advance(DEPLOY_WINDOW_MS);
        expect((await edge.gw.handle(deployer(edge), { token: T, args: dispatch })).code).toBe(0);
      });

      test('a denied card allows nothing', async () => {
        const t = setup('token', ['acme/app']);
        recordDeployAsk(t.db, { id: DEPLOY, hireId: HIRE, repo: 'acme/app', workflow: 'deploy.yml', ref: 'development' });
        decideDeploy(t.db, DEPLOY, 'denied', 1_000);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).stderr).toBe(`${NO_DEPLOY}\n`);
      });

      test('taint does not stop an approved dispatch; the request still says it is tainted', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        markTainted(t.db, HIRE, 'chat:owner', 'web');
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).code).toBe(0);
        expect(t.requests[0][5]).toBe(true);
      });

      test("a refused mint keeps the Hub's reason, even for a tainted run, and uses the deploy up", async () => {
        const t = setup('none', ['acme/app']);
        approve(t);
        markTainted(t.db, HIRE, 'chat:owner', 'web');
        const pending = t.gw.handle(deployer(t), { token: T, args: dispatch });
        for (let i = 0; i < 5 && t.requests.length === 0; i += 1) await Promise.resolve();
        t.gw.onRefused(t.requests[0][1], 'The Crew GitHub App does not have Actions: write', 'denied');
        const out = await pending;
        expect(out.stderr).toContain('The Crew GitHub App does not have Actions: write');
        expect(out.stderr).toContain('The deploy is used up');
        expect(t.ran).toEqual([]);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).stderr).toBe(`${DEPLOY_USED}\n`);
      });

      test('a dispatch GitHub refuses uses the deploy up', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        t.meta.set('repos/acme/app/actions/workflows/deploy.yml/dispatches', { code: 1, stdout: '', stderr: 'HTTP 422' });
        const api = ['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', 'ref=development'];
        expect((await t.gw.handle(deployer(t), { token: T, args: api })).code).toBe(1);
        expect(refusals(t)).toEqual(['gh exit 1']);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).stderr).toBe(`${DEPLOY_USED}\n`);
      });

      test('a deploy token is never cached: the next write asks again without the deploy id', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        await t.gw.handle(deployer(t), { token: T, args: ['issue', 'comment', '5', '-b', 'hi', '-R', 'acme/app'] });
        await t.gw.handle(deployer(t), { token: T, args: dispatch });
        await t.gw.handle(deployer(t), { token: T, args: ['issue', 'comment', '5', '-b', 'hi', '-R', 'acme/app'] });
        expect(t.extras).toEqual([undefined, { deployId: DEPLOY }]);
        expect(t.ran.map(([, env]) => env.GH_TOKEN)).toEqual(['tok-1', 'tok-2', 'tok-1']);
      });

      test('a role that does not deploy, or reads only, never reaches the card', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        expect((await t.gw.handle(writer(t), { token: T, args: dispatch })).stderr).toContain('only by a role that deploys');
        expect((await t.gw.handle({ ...t.run(), access: 'read', roleWrites: { deploys: true } }, { token: T, args: dispatch })).stderr).toBe(`${WRITE_MESSAGE}\n`);
        expect(t.requests).toEqual([]);
        expect((await t.gw.handle(deployer(t), { token: T, args: dispatch })).code).toBe(0);
      });

      test('re-running a run is refused even for a role that deploys', async () => {
        const t = setup('token', ['acme/app']);
        approve(t);
        const out = await t.gw.handle(deployer(t), { token: T, args: ['run', 'rerun', '42', '-R', 'acme/app'] });
        expect(out.stderr).toContain('gh run rerun is not one of the GitHub writes');
        expect(t.requests).toEqual([]);
      });
    });

    describe('issues level', () => {
      const triage = (t: ReturnType<typeof setup>) => writer(t, { access: 'issues' });

      test('issue writes run under a write token', async () => {
        const t = setup('token', ['acme/app']);
        const out = await t.gw.handle(triage(t), { token: T, args: ['issue', 'edit', '5', '--add-label', 'bug', '-R', 'acme/app'] });
        expect(out.code).toBe(0);
        expect(t.requests.map(([, , , repos, access]) => [repos, access])).toEqual([[['acme/app'], 'write']]);
      });

      test('a PR write or a push is refused before any token', async () => {
        const { git } = fakeGit();
        const t = setup('token', ['acme/app'], undefined, git);
        expect((await t.gw.handle(triage(t), { token: T, args: ['pr', 'comment', '5', '-b', 'hi', '-R', 'acme/app'] })).stderr).toBe(`${ISSUES_ONLY}\n`);
        expect((await t.gw.handle(triage(t), { token: T, git: ['push', 'origin', 'x'], cwd: '/hire/repos/acme/app' })).stderr).toBe(`${ISSUES_ONLY}\n`);
        expect(t.requests).toEqual([]);
        expect(t.ran).toEqual([]);
      });
    });

    test('a logs token is asked for with logs set, and kept apart from read tokens', async () => {
      const t = setup('token', ['acme/app']);
      expect(await t.gw.logsToken(t.run(), 'acme/app')).toBe('tok-1');
      expect(await t.gw.tokenFor(t.run(), ['acme/app'])).toBe('tok-2');
      expect(await t.gw.logsToken(t.run(), 'acme/app')).toBe('tok-1');
      expect(t.extras).toEqual([{ logs: true }, undefined]);
    });

    test("a refused logs token carries the Hub's reason", async () => {
      const t = setup('none', ['acme/app']);
      const asked = t.gw.logsToken(t.run(), 'acme/app');
      await Promise.resolve();
      t.gw.onRefused(uuid(301), 'The Crew GitHub App does not have Actions: read', 'scope');
      expect(await asked).toEqual({ why: 'The Crew GitHub App does not have Actions: read' });
    });

    test('a write role writes under a write token for the one repo, audited locally and to the Hub', async () => {
      const t = setup('token', ['acme/app']);
      const out = await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi'] });
      expect(out.code).toBe(0);
      expect(t.ran.map(([a]) => a)).toEqual([['pr', 'comment', '7', '--body', 'hi', '-R', 'acme/app']]);
      expect(t.ran[0][1].GH_TOKEN).toBe('tok-1');
      expect(t.ran[0][0].join(' ')).not.toContain('tok-');
      expect(t.requests.map(([, , , repos, access]) => [repos, access])).toEqual([[['acme/app'], 'write']]);
      expect(t.shipped).toEqual([['gh.write', { jobId: uuid(1), repo: 'acme/app', command: 'pr comment', pr: 7 }, HIRE]]);
      expect((t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'gh.write'`).get() as { n: number }).n).toBe(1);
    });

    test('a hard line is refused, audited, and never asks for a token', async () => {
      const t = setup('token', ['acme/app']);
      const out = await t.gw.handle(writer(t), { token: T, args: ['pr', 'merge', '7'] });
      expect(out.stderr).toContain('Hires never merge');
      expect(t.ran).toEqual([]);
      expect(t.requests).toEqual([]);
      expect(t.shipped).toEqual([['gh.write-refused', { jobId: uuid(1), command: 'pr merge' }, HIRE]]);
      expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'gh.write-refused'`).all()).toHaveLength(1);
    });

    test('a refusal with no repo known reaches the Hub without one; a write with no repo stays local', async () => {
      const t = setup('token', ['acme/app']);
      const gw = t.gw as unknown as { audit(run: unknown, event: string, detail: Record<string, unknown>): void };
      gw.audit(writer(t), 'gh.write-refused', { command: 'git push', reason: 'Push one branch' });
      gw.audit(writer(t), 'gh.write', { command: 'git push' });
      expect(t.shipped).toEqual([['gh.write-refused', { jobId: uuid(1), command: 'git push' }, HIRE]]);
      expect(t.raw.query(`SELECT event FROM crew_audit`).all()).toHaveLength(2);
    });

    test('a refusal that names a repo reaches the Hub with only its detail keys, never the reason', async () => {
      const t = setup('token', ['acme/app']);
      const gw = t.gw as unknown as { audit(run: unknown, event: string, detail: Record<string, unknown>): void };
      gw.audit(writer(t), 'gh.write-refused', { repo: 'acme/app', command: 'git push', branch: 'main', reason: 'Hires never push to main' });
      expect(t.shipped).toEqual([['gh.write-refused', { jobId: uuid(1), repo: 'acme/app', command: 'git push', branch: 'main' }, HIRE]]);
      expect(String((t.raw.query(`SELECT detail FROM crew_audit`).get() as { detail: string }).detail)).toContain('Hires never push to main');
    });

    test('a read token is never used for a write, and a write token is never reused across jobs', async () => {
      const t = setup('token', ['acme/app']);
      await t.gw.handle(writer(t, { threadKey: 'chat:other' }), { token: T, args: ['issue', 'list'] });
      clearCloneTaint(t.db, HIRE);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'close', '7'] });
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'close', '8'] });
      await t.gw.handle(writer(t, { jobId: uuid(2) }), { token: T, args: ['issue', 'close', '9'] });
      expect(t.requests.map(([jobId, , , , access]) => [jobId, access])).toEqual([
        [uuid(1), 'read'],
        [uuid(1), 'write'],
        [uuid(2), 'write'],
      ]);
    });

    test('a gh api write taints the thread, since GitHub answers with the whole object; a CLI write does not', async () => {
      const t = setup('token', ['acme/app']);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'close', '7'] });
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      const out = await t.gw.handle(writer(t), { token: T, args: ['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'state=closed'] });
      expect(out.code).toBe(0);
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
    });

    test('while the clones are tainted, a write from a clean thread asks for its token as tainted', async () => {
      const t = setup('token', ['acme/app']);
      markTainted(t.db, HIRE, 'chat:other', 'issue-body');
      void t.gw.grantFor(writer(t), ['acme/app'], 'write');
      void t.gw.grantFor(writer(t), ['acme/app'], 'read');
      expect(t.requests.map((r) => [r[4], r[5]])).toEqual([['write', true], ['read', false]]);
    });

    test('a denied answer is the taint refusal only for a request sent as tainted; otherwise its why is kept', async () => {
      const t = setup('token', ['acme/app']);
      markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
      const tainted = t.gw.grantFor(writer(t), ['acme/app'], 'write');
      t.gw.onRefused(t.requests[0][1], 'reworded', 'denied');
      expect(await tainted).toEqual({ refused: 'tainted' });
      const u = setup('token', ['acme/app']);
      const clean = u.gw.grantFor(writer(u), ['acme/app'], 'write');
      u.gw.onRefused(u.requests[0][1], 'write grant revoked', 'denied');
      expect(await clean).toEqual({ refused: 'write grant revoked' });
    });

    test('a token answered at the wrong access is refused', async () => {
      const t = setup('token', ['acme/app']);
      const run = writer(t);
      const pending = t.gw.grantFor(run, ['acme/app'], 'write');
      const [, id] = t.requests[0];
      t.gw.onToken({ type: 'token', id, token: 'tok-read', expiresAt: 0, repos: ['acme/app'] });
      expect(await pending).toBeNull();
    });

    test('a grant that drops the repo refuses the write', async () => {
      const t = setup('token', ['acme/app'], () => []);
      const out = await t.gw.handle(writer(t), { token: T, args: ['issue', 'close', '7'] });
      expect(out.stderr).toBe('No GitHub write access for acme/app right now.\n');
      expect(t.ran).toEqual([]);
    });

    test('a products hire names any org repo, asks for that one alone, and nothing outside the org', async () => {
      const t = setup('token', []);
      const run = writer(t, { products: ['care'] });
      expect((await t.gw.handle(run, { token: T, args: ['issue', 'list', '-R', 'software-development-llc/bodhi-x'] })).code).toBe(0);
      expect((await t.gw.handle(run, { token: T, args: ['issue', 'list', '-R', 'acme/app'] })).stderr).toBe("acme/app is not one of this hire's repos.\n");
      expect((await t.gw.handle(run, { token: T, args: ['issue', 'list'] })).stderr).toBe('Name the repo with -R.\n');
      for (const dots of ['.', '..']) {
        expect((await t.gw.handle(run, { token: T, args: ['issue', 'list', '-R', `software-development-llc/${dots}`] })).stderr).toBe(`software-development-llc/${dots} is not one of this hire's repos.\n`);
      }
      expect(t.requests.map(([, , , repos]) => repos)).toEqual([['software-development-llc/bodhi-x']]);
    });

    test('where push is off the hire is told to send the change, and nothing touches git or GitHub', async () => {
      const git: GitDeps = { exec: mock(async () => ({ code: 0, stdout: '', stderr: '' })) } as unknown as GitDeps;
      const t = setup('token', ['acme/app'], undefined, git, WINDOWS_PUSH_MESSAGE);
      const out = await t.gw.handle(writer(t), { token: T, git: ['push', 'origin', 'x'], cwd: '/tmp' });
      expect(out.stderr).toBe(`${WINDOWS_PUSH_MESSAGE}\n`);
      expect(git.exec).not.toHaveBeenCalled();
      expect(t.requests).toEqual([]);
      expect(t.shipped).toEqual([['gh.write-refused', { jobId: uuid(1), command: 'git push' }, HIRE]]);
      expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'gh.write-refused'`).get()).toEqual({ detail: expect.stringContaining('platform') });
      expect((await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi', '-R', 'acme/app'] })).code).toBe(0);
    });

    test('every token request says whether the run has read outside content', async () => {
      const t = setup('token', ['acme/app']);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'list', '-R', 'acme/app'] });
      t.advance(TOKEN_REUSE_MS);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'list', '-R', 'acme/app'] });
      expect(t.requests.map(([, , , , access, tainted]) => [access, tainted])).toEqual([['read', false], ['read', true]]);
    });

    test('a write the Hub refuses because the run read outside content tells the hire to send the change', async () => {
      const t = setup('token', ['acme/app']);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'list', '-R', 'acme/app'] });
      const out = await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi'] });
      expect(out.stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
      expect(t.requests.at(-1)?.slice(4)).toEqual(['write', true]);
      expect(t.ran).toHaveLength(1);
      expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'gh.write-refused'`).get()).toEqual({ detail: expect.stringContaining('tainted') });
    });

    test('a write token minted before the run read outside content is not reused after', async () => {
      const t = setup('token', ['acme/app']);
      expect((await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'a'] })).code).toBe(0);
      expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      await t.gw.handle(writer(t), { token: T, args: ['issue', 'list', '-R', 'acme/app'] });
      const out = await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'b'] });
      expect(out.stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
      expect(t.requests.filter(([, , , , access]) => access === 'write').map(([, , , , , tainted]) => tainted)).toEqual([false, true]);
      expect(t.ran).toHaveLength(2);
    });

    test('a write refused for another reason keeps the plain message', async () => {
      const t = setup('token', ['acme/app']);
      const run = writer(t);
      const pending = t.gw.grantFor(run, ['acme/app'], 'write');
      t.gw.onRefused(t.requests[0][1], 'rate-limited');
      expect(await pending).toEqual({ refused: 'rate-limited' });
    });

    test('a read role cannot push either', async () => {
      const t = setup('token', ['acme/app']);
      const out = await t.gw.handle(t.run(), { token: T, git: ['push', 'origin', 'x'], cwd: '/tmp' });
      expect(out.stderr).toBe(`${WRITE_MESSAGE}\n`);
      expect(t.requests).toEqual([]);
    });

    posixOnly('git push from a clone made through the gateway in the same session travels as a bundle, with real git end to end', async () => {
      const dir = fs.realpathSync(fs.mkdtempSync('/tmp/crg-'));
      dirs.push(dir);
      const sh = (cwd: string, ...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      const upstream = path.join(dir, 'upstream.git');
      sh(dir, 'init', '--quiet', '--bare', '-b', 'main', upstream);
      const ud = path.join(dir, 'ud');
      const paths = hirePaths(ud, HIRE);
      const host = hostGit(ud, spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
      const git: GitDeps = { ...host, exec: (args, o) => host.exec(args.map((a) => (a === 'https://github.com/acme/app.git' ? upstream : a)), o) };
      const seed = path.join(dir, 'seed');
      sh(dir, 'clone', '--quiet', upstream, seed);
      sh(seed, 'commit', '--quiet', '--allow-empty', '-m', 'one');
      sh(seed, 'push', '--quiet', 'origin', 'HEAD:main');
      const t = setup('token', ['acme/app'], undefined, git);
      const run = writer(t);
      const cloned = await t.gw.handle(run, { token: T, args: ['repo', 'clone', 'acme/app'] });
      expect(cloned.code).toBe(0);
      fs.mkdirSync(paths.repos, { recursive: true });
      sh(dir, ...(cloned.then ?? []));
      const clone = path.join(paths.repos, 'acme', 'app');
      expect(isTainted(t.db, HIRE, run.threadKey)).toBe(false);
      sh(clone, 'checkout', '--quiet', '-b', 'feat/x');
      sh(clone, 'commit', '--quiet', '--allow-empty', '-m', 'two');
      fs.mkdirSync(paths.drop, { recursive: true });
      const sock = path.join(dir, 'gh.sock');
      await t.gw.listen(sock, run);
      const env = { PATH: process.env.PATH ?? '', CREW_NODE: 'node', CREW_GH_SHIM_JS: path.join(SHIM_DIR, 'gh-shim.js'), CREW_GH_SOCKET: sock, CREW_GH_TOKEN: T, CREW_GIT_DROP: paths.drop, CREW_REAL_GIT: 'git' };
      const gitPush = (...args: string[]) => runToEnd(['sh', path.join(SHIM_DIR, 'git'), 'push', ...args], { cwd: clone, env });
      try {
        expect(await gitPush('origin', 'feat/x')).toMatchObject({ status: 0 });
        expect(sh(upstream, 'rev-parse', 'refs/heads/feat/x')).toBe(sh(clone, 'rev-parse', 'HEAD'));
        expect(await gitPush('origin', 'main:feat/y')).toMatchObject({ status: 0 });
        expect(sh(upstream, 'rev-parse', 'refs/heads/feat/y')).toBe(sh(clone, 'rev-parse', 'main'));
        expect(await gitPush('origin', 'feat/x:main')).toMatchObject({ status: 1, stderr: expect.stringContaining('Hires never push to main') });
        expect(fs.readdirSync(paths.drop)).toEqual([]);
        expect(fs.readdirSync(path.join(ud, 'crew-secrets'))).toEqual([]);
        expect(sh(git.mirror(HIRE, 'acme/app'), 'for-each-ref', 'refs/crew')).toBe('');
      } finally {
        t.gw.close(run.jobId);
      }
    }, 130_000);

    test('run-controlled audit text is cut to what the Hub takes, and an empty command still ships', async () => {
      const t = setup('token', ['acme/app']);
      const gw = t.gw as unknown as { audit(run: unknown, event: string, detail: Record<string, unknown>): void };
      gw.audit(writer(t), 'gh.write-refused', { repo: 'r'.repeat(400), command: '', branch: 'b'.repeat(301), reason: 'x' });
      expect(t.shipped).toEqual([['gh.write-refused', { jobId: uuid(1), repo: 'r'.repeat(300), command: '-', branch: 'b'.repeat(300) }, HIRE]]);
    });

    describe("reads of the org's own repos", () => {
      const OWN = 'software-development-llc/pulse-app';
      const repoInfo = (owner: string, visibility: string) => ({ code: 0, stdout: JSON.stringify({ owner, visibility }), stderr: '' });
      const own = (visibility = 'private') => {
        const t = setup('token', [OWN]);
        t.meta.set(`repos/${OWN}`, repoInfo('Software-Development-LLC', visibility));
        t.meta.set('authors', { code: 0, stdout: JSON.stringify([{ author: { login: 'alice', is_bot: false } }]), stderr: '' });
        return t;
      };
      const writeTaint = (t: ReturnType<typeof setup>) => t.requests.filter(([, , , , access]) => access === 'write').map(([, , , , , tainted]) => tainted);

      test('a read of a private org repo leaves the thread clean, so the next write asks untainted and runs', async () => {
        const t = own();
        expect((await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] })).stdout).toBe(wrapUntrusted('github', 'out\n'));
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
        expect(t.ran.map(([args]) => args)).toContainEqual(['api', `repos/${OWN}`, '--jq', expect.any(String)]);
        expect((await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi'] })).code).toBe(0);
        expect(writeTaint(t)).toEqual([false]);
      });

      test('after a clean org read, a web page fetched in the same thread still blocks the write', async () => {
        const t = own();
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        markTainted(t.db, HIRE, 'chat:owner', 'web_fetch:https://x.example/');
        expect((await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi'] })).stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
        expect(writeTaint(t)).toEqual([true]);
      });

      test('an internal org repo counts as the org\'s own', async () => {
        const t = own('internal');
        t.meta.set(`repos/${OWN}/issues/3`, { code: 0, stdout: JSON.stringify({ user: { login: 'alice', type: 'User' } }), stderr: '' });
        t.meta.set(`repos/${OWN}/issues/3/comments`, { code: 0, stdout: '[]', stderr: '' });
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'view', '3'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      });

      test('a public org repo still taints, and the next write is refused', async () => {
        const t = own('public');
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        expect((await t.gw.handle(writer(t), { token: T, args: ['pr', 'comment', '7', '--body', 'hi'] })).stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
        expect(writeTaint(t)).toEqual([true]);
      });

      test('a repo outside the org taints without a lookup, and one GitHub says another owner holds taints too', async () => {
        const t = setup('token', ['acme/app']);
        t.meta.set('repos/acme/app', repoInfo('Software-Development-LLC', 'private'));
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        expect(t.ran.filter(([args]) => args[0] === 'api')).toEqual([]);
        const moved = setup('token', [OWN]);
        moved.meta.set(`repos/${OWN}`, repoInfo('someone-else', 'private'));
        await moved.gw.handle(writer(moved), { token: T, args: ['issue', 'list'] });
        expect(isTainted(moved.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a visibility lookup that fails or answers nonsense taints', async () => {
        for (const answer of [{ code: 1, stdout: '', stderr: 'HTTP 404\n' }, { code: 0, stdout: 'not json', stderr: '' }, { code: 0, stdout: '{"owner":"software-development-llc"}', stderr: '' }]) {
          const t = setup('token', [OWN]);
          t.meta.set(`repos/${OWN}`, answer);
          await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
          expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        }
      });

      test('a search is clean only when every repo it spans is a private org repo', async () => {
        const OTHER_OWN = 'software-development-llc/pulse-web';
        const t = setup('token', [OWN, OTHER_OWN]);
        t.meta.set('authors', { code: 0, stdout: '[]', stderr: '' });
        t.meta.set(`repos/${OWN}`, repoInfo('software-development-llc', 'private'));
        t.meta.set(`repos/${OTHER_OWN}`, repoInfo('software-development-llc', 'private'));
        await t.gw.handle(writer(t), { token: T, args: ['search', 'issues', 'bug'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
        t.meta.set(`repos/${OTHER_OWN}`, repoInfo('software-development-llc', 'public'));
        t.advance(TOKEN_REUSE_MS);
        await t.gw.handle(writer(t), { token: T, args: ['search', 'issues', 'bug'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
      });

      test("a repo's visibility is asked again once its answer is a minute old", async () => {
        const t = own();
        const lookups = () => t.ran.filter(([args]) => args[0] === 'api').length;
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        expect(lookups()).toBe(1);
        t.meta.set(`repos/${OWN}`, repoInfo('software-development-llc', 'public'));
        t.advance(VISIBILITY_REUSE_MS);
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        expect(lookups()).toBe(2);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a gh api write to a private org repo leaves the thread clean; to a public one it taints', async () => {
        const t = own();
        t.meta.set(`repos/${OWN}/issues/7`, { code: 0, stdout: JSON.stringify({ user: { login: 'alice', type: 'User' } }), stderr: '' });
        expect((await t.gw.handle(writer(t), { token: T, args: ['api', '-X', 'PATCH', `repos/${OWN}/issues/7`, '-f', 'state=closed'] })).code).toBe(0);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
        const pub = own('public');
        await pub.gw.handle(writer(pub), { token: T, args: ['api', '-X', 'PATCH', `repos/${OWN}/issues/7`, '-f', 'state=closed'] });
        expect(isTainted(pub.db, HIRE, 'chat:owner')).toBe(true);
        const bot = own();
        bot.meta.set(`repos/${OWN}/issues/7`, { code: 0, stdout: JSON.stringify({ user: { login: 'dependabot[bot]', type: 'Bot' } }), stderr: '' });
        await bot.gw.handle(writer(bot), { token: T, args: ['api', '-X', 'PATCH', `repos/${OWN}/issues/7`, '-f', 'state=closed'] });
        expect(isTainted(bot.db, HIRE, 'chat:owner')).toBe(true);
        const filtered = own();
        await filtered.gw.handle(writer(filtered), { token: T, args: ['api', '-X', 'PATCH', `repos/${OWN}/issues/7`, '-f', 'state=closed', '--jq', '.number'] });
        expect(isTainted(filtered.db, HIRE, 'chat:owner')).toBe(true);
      });

      test("an issue timeline taints even on a private org repo, since it quotes issues from anywhere that mention it", async () => {
        const t = own();
        await t.gw.handle(writer(t), { token: T, args: ['api', `repos/${OWN}/issues/3/timeline`] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        const doubled = own();
        await doubled.gw.handle(writer(doubled), { token: T, args: ['api', `repos/${OWN}/issues/3//timeline?per_page=100`] });
        expect(isTainted(doubled.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a repo named in mixed case is looked up and judged the same', async () => {
        const t = own();
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list', '-R', 'Software-Development-LLC/Pulse-App'] });
        expect(t.ran.filter(([args]) => args[0] === 'api').map(([args]) => args[1])).toEqual([`repos/${OWN}`]);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      });

      const json = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
      const BOTS = [{ login: 'dependabot[bot]', type: 'Bot' }, { login: 'renovate[bot]' }, { login: 'release-drafter[bot]' }];

      test('an issue or PR a bot wrote, or a bot comment on it, taints even in a private org repo', async () => {
        for (const bot of BOTS) {
          for (const [args, where] of [[['issue', 'view', '3'], 'issues/3'], [['pr', 'view', '3'], 'issues/3'], [['pr', 'diff', '3'], 'issues/3'], [['issue', 'view', '3', '--comments'], 'issues/3/comments'], [['pr', 'view', '3'], 'pulls/3/reviews'], [['pr', 'view', '3'], 'pulls/3/comments']] as const) {
            const t = own();
            t.meta.set(`repos/${OWN}/${where}`, json(where.endsWith('3') ? { user: bot, body: 'x' } : [{ user: { login: 'alice', type: 'User' } }, { user: bot }]));
            await t.gw.handle(writer(t), { token: T, args: [...args] });
            expect([bot.login, args.join(' '), isTainted(t.db, HIRE, 'chat:owner')]).toEqual([bot.login, args.join(' '), true]);
          }
        }
      });

      test('an issue and its comments written by people leave the thread clean', async () => {
        const t = own();
        t.meta.set(`repos/${OWN}/issues/3`, json({ user: { login: 'alice', type: 'User' }, body: 'x' }));
        t.meta.set(`repos/${OWN}/issues/3/comments`, json([{ user: { login: 'bob', type: 'User' } }]));
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'view', `${OWN}#3`, '--comments'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
        expect(t.ran.map(([args]) => args.at(-1))).toEqual(expect.arrayContaining([`repos/${OWN}/issues/3`, `repos/${OWN}/issues/3/comments`]));
      });

      test('a view whose authors cannot be read, or that names its item by branch, taints', async () => {
        const failing = own();
        failing.meta.set(`repos/${OWN}/issues/3`, { code: 1, stdout: '', stderr: 'HTTP 502\n' });
        await failing.gw.handle(writer(failing), { token: T, args: ['issue', 'view', '3'] });
        expect(isTainted(failing.db, HIRE, 'chat:owner')).toBe(true);
        const branch = own();
        await branch.gw.handle(writer(branch), { token: T, args: ['pr', 'view', 'feat/x'] });
        expect(isTainted(branch.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a list or search is checked again for its authors, and one bot item taints', async () => {
        const t = own();
        await t.gw.handle(writer(t), { token: T, args: ['pr', 'list', '--json', 'title,body', '--jq', '.[].title', '-L', '50'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
        expect(t.ran.at(-1)?.[0]).toEqual(['pr', 'list', '-L', '50', '-R', OWN, '--json', 'author']);
        for (const author of [{ login: 'app/dependabot', is_bot: true }, { login: 'some-app', is_bot: true }, { login: 'dependabot[bot]' }, { login: 'renovate', type: 'Bot' }, null]) {
          const u = own();
          u.meta.set('authors', json([{ author: { login: 'alice' } }, { author }]));
          await u.gw.handle(writer(u), { token: T, args: ['search', 'prs', 'bump'] });
          expect(isTainted(u.db, HIRE, 'chat:owner')).toBe(true);
        }
        const failing = own();
        failing.meta.set('authors', { code: 1, stdout: JSON.stringify([{ author: { login: 'alice' } }]), stderr: 'HTTP 502\n' });
        await failing.gw.handle(writer(failing), { token: T, args: ['issue', 'list'] });
        expect(isTainted(failing.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a gh api read names its bot author in the raw answer, which is fetched again without the filter', async () => {
        const t = own();
        t.meta.set(`repos/${OWN}/pulls/5`, json({ user: { login: 'dependabot[bot]', type: 'Bot' }, body: 'release notes' }));
        await t.gw.handle(writer(t), { token: T, args: ['api', `repos/${OWN}/pulls/5`, '--jq', '.body'] });
        expect(t.ran.at(-1)?.[0]).toEqual(['api', `repos/${OWN}/pulls/5`]);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        const people = own();
        people.meta.set(`repos/${OWN}/pulls/5`, json({ user: { login: 'alice', type: 'User' } }));
        await people.gw.handle(writer(people), { token: T, args: ['api', `repos/${OWN}/pulls/5`, '--jq', '.body'] });
        expect(isTainted(people.db, HIRE, 'chat:owner')).toBe(false);
      });

      test('a filter placed before the endpoint does not hide it', async () => {
        for (const path of ['issues/3/timeline', 'dependabot/alerts', 'security-advisories']) {
          const t = own();
          t.meta.set(`repos/${OWN}/${path}`, json([{ user: { login: 'alice', type: 'User' } }]));
          await t.gw.handle(writer(t), { token: T, args: ['api', '--jq', '.[].body', `repos/${OWN}/${path}`] });
          expect([path, isTainted(t.db, HIRE, 'chat:owner')]).toEqual([path, true]);
        }
      });

      test('a gh api read is fetched again as plain JSON, and an answer that is not JSON taints', async () => {
        const t = own();
        t.meta.set(`repos/${OWN}/pulls/5`, json({ user: { login: 'dependabot[bot]', type: 'Bot' } }));
        await t.gw.handle(writer(t), { token: T, args: ['api', '-H', 'Accept: application/vnd.github.diff', '-i', `repos/${OWN}/pulls/5`] });
        expect(t.ran.at(-1)?.[0]).toEqual(['api', `repos/${OWN}/pulls/5`]);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
        const raw = own();
        raw.meta.set(`repos/${OWN}/pulls/5`, { code: 0, stdout: 'diff --git a/x b/x\n', stderr: '' });
        await raw.gw.handle(writer(raw), { token: T, args: ['api', `repos/${OWN}/pulls/5`] });
        expect(isTainted(raw.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('a list asking for comments, reviews or commits taints, since their authors are not checked', async () => {
        for (const fields of ['title,comments', 'reviews', 'number, latestReviews', 'commits,title']) {
          const t = own();
          await t.gw.handle(writer(t), { token: T, args: ['pr', 'list', '--json', fields] });
          expect([fields, isTainted(t.db, HIRE, 'chat:owner')]).toEqual([fields, true]);
        }
        const plain = own();
        await plain.gw.handle(writer(plain), { token: T, args: ['pr', 'list', '--json', 'title,commentsCount'] });
        expect(isTainted(plain.db, HIRE, 'chat:owner')).toBe(false);
      });

      test('a release a bot wrote taints; one a person wrote does not', async () => {
        const bot = own();
        bot.meta.set(`repos/${OWN}/releases/tags/v1.2.0`, json({ author: { login: 'github-actions[bot]', type: 'Bot' } }));
        await bot.gw.handle(writer(bot), { token: T, args: ['release', 'view', 'v1.2.0'] });
        expect(isTainted(bot.db, HIRE, 'chat:owner')).toBe(true);
        const person = own();
        person.meta.set(`repos/${OWN}/releases/latest`, json({ author: { login: 'alice', type: 'User' } }));
        await person.gw.handle(writer(person), { token: T, args: ['release', 'view'] });
        expect(isTainted(person.db, HIRE, 'chat:owner')).toBe(false);
      });

      test('security alerts and advisories taint even in a private org repo', async () => {
        for (const path of ['dependabot/alerts', 'code-scanning/alerts', 'secret-scanning/alerts/2', 'security-advisories', 'dependabot//alerts?state=open']) {
          const t = own();
          await t.gw.handle(writer(t), { token: T, args: ['api', `repos/${OWN}/${path}`] });
          expect([path, isTainted(t.db, HIRE, 'chat:owner')]).toEqual([path, true]);
        }
      });

      test('CI job output never taints a private org repo read, whoever triggered it', async () => {
        const jobs = ['actions/runs/12/logs', 'actions/runs/12/jobs', 'actions/runs/12/attempts/2/jobs', 'actions/jobs/7', 'actions/jobs/7/logs', 'actions/jobs/7?x=1'];
        for (const args of [['run', 'view', '12', '--log'], ['run', 'list'], ['pr', 'checks', '3'], ...jobs.map((p) => ['api', `repos/${OWN}/${p}`])]) {
          const t = own();
          for (const p of jobs) t.meta.set(`repos/${OWN}/${p}`, json({ actor: { login: 'dependabot[bot]', type: 'Bot' } }));
          await t.gw.handle(writer(t), { token: T, args });
          expect([args.join(' '), isTainted(t.db, HIRE, 'chat:owner')]).toEqual([args.join(' '), false]);
        }
      });

      test('a run listing or check output a bot wrote taints, as any other read', async () => {
        const bot = json({ workflow_runs: [{ head_commit: { message: 'Bump x', author: { name: 'dependabot' } }, actor: { login: 'dependabot[bot]', type: 'Bot' } }] });
        for (const path of ['actions/runs', 'actions/runs/12', 'actions/workflows/ci.yml/runs', 'commits/abc/check-runs', 'check-runs/9', 'check-suites/4', 'commits/abc/status', 'commits/abc/statuses']) {
          const t = own();
          t.meta.set(`repos/${OWN}/${path}`, bot);
          await t.gw.handle(writer(t), { token: T, args: ['api', `repos/${OWN}/${path}`] });
          expect([path, isTainted(t.db, HIRE, 'chat:owner')]).toEqual([path, true]);
          const person = own();
          person.meta.set(`repos/${OWN}/${path}`, json({ actor: { login: 'alice', type: 'User' } }));
          await person.gw.handle(writer(person), { token: T, args: ['api', `repos/${OWN}/${path}`] });
          expect([path, isTainted(person.db, HIRE, 'chat:owner')]).toEqual([path, false]);
        }
      });

      test('a failed lookup is not asked again for 10 seconds', async () => {
        const t = own();
        t.meta.set(`repos/${OWN}`, { code: 1, stdout: '', stderr: 'HTTP 403 rate limit\n' });
        const lookups = () => t.ran.filter(([args]) => args[1] === `repos/${OWN}`).length;
        await t.gw.handle(writer(t, { threadKey: 'chat:a' }), { token: T, args: ['issue', 'list'] });
        t.advance(FAILED_LOOKUP_REUSE_MS - 1);
        await t.gw.handle(writer(t, { threadKey: 'chat:b' }), { token: T, args: ['issue', 'list'] });
        expect(lookups()).toBe(1);
        expect(isTainted(t.db, HIRE, 'chat:b')).toBe(true);
        t.advance(1);
        t.meta.set(`repos/${OWN}`, repoInfo('software-development-llc', 'private'));
        await t.gw.handle(writer(t, { threadKey: 'chat:c' }), { token: T, args: ['issue', 'list'] });
        expect(lookups()).toBe(2);
        expect(isTainted(t.db, HIRE, 'chat:c')).toBe(false);
      });

      test('a lookup that throws taints', async () => {
        const t = own();
        const gw = t.gw as unknown as { runGh(args: string[], token: string): Promise<unknown> };
        const real = gw.runGh.bind(gw);
        gw.runGh = (args, token) => (args[0] === 'api' ? Promise.reject(new Error('mkdtemp failed')) : real(args, token));
        await t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] });
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(true);
      });

      test('reads racing before the first answer share one lookup', async () => {
        const t = own();
        await Promise.all([1, 2, 3].map(() => t.gw.handle(writer(t), { token: T, args: ['issue', 'list'] })));
        expect(t.ran.filter(([args]) => args[0] === 'api')).toHaveLength(1);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      });

      test('a search narrowed to the repos the grant covers is judged on those repos', async () => {
        const OTHER_OWN = 'software-development-llc/pulse-web';
        const t = setup('token', [OWN, OTHER_OWN], () => [OWN]);
        t.meta.set('authors', { code: 0, stdout: '[]', stderr: '' });
        t.meta.set(`repos/${OWN}`, repoInfo('software-development-llc', 'private'));
        await t.gw.handle(writer(t), { token: T, args: ['search', 'issues', 'bug'] });
        expect(t.ran.filter(([args]) => args[0] === 'api').map(([args]) => args[1])).toEqual([`repos/${OWN}`]);
        expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
      });
    });

    test('local git verbs never reach the gateway', async () => {
      const t = setup('token', ['acme/app']);
      expect((await t.gw.handle(writer(t), { token: T, git: ['commit', '-m', 'x'], cwd: '/tmp' })).code).toBe(1);
    });
  });
});
