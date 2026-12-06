import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crewDb } from '../../__tests__/crew-db';
import { branchOwners, BUNDLE_TOO_BIG, contentRefusal, NO_BUNDLE, OUTGOING, planPush, push, pushRefusal, SAFE_GIT, underPrefix, type GitDeps, type GitResult } from '../git-relay';
import type { RepoScope } from '../argv';

const SCOPE: RepoScope = { repos: ['acme/app'], open: false };
const HIRE = 'hire-1';

const BUNDLE = 'ab'.repeat(16) + '.bundle';
const HELD = '/secrets/push.bundle';

interface FakeOpts {
  heads?: string;
  applies?: boolean;
  take?: { refused: string };
  existing?: string | null;
  deflt?: string;
  /** GitHub's default branch as ls-remote reports it; null makes ls-remote fail. */
  remoteHead?: string | null;
  pushCode?: number;
  pushErr?: string;
  /** What `git log --raw` and `git rev-list --max-parents=0` print for the outgoing commits. */
  raw?: string;
  roots?: string;
}

function fakeGit(o: FakeOpts = {}) {
  const calls: { args: string[]; token?: string }[] = [];
  const resolved: string[] = [];
  const taken: string[] = [];
  let released = 0;
  let head = o.deflt ?? 'trunk';
  const deps: GitDeps = {
    mirror: (h, r) => `/m/${h}/${r}.git`,
    clonesRoot: (h) => `/c/${h}`,
    resolve: async (p) => (resolved.push(p), p.replace(/\/+$/, '')),
    takeBundle: async (_h, name) => {
      taken.push(name);
      return o.take ?? { path: HELD, release: async () => void released++ };
    },
    exec: async (args, opts) => {
      calls.push({ args, token: opts?.token });
      const a = args.slice(SAFE_GIT.length);
      const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' });
      if (a.includes('--is-bare-repository')) return ok('true\n');
      if (a.includes('list-heads')) {
        const want = a.at(-1) === HELD ? (o.heads ?? `abc refs/heads/${lastBranch}\n`) : '';
        return ok(want);
      }
      if (a.includes('verify') && a.includes('bundle')) return { code: o.applies === false ? 1 : 0, stdout: '', stderr: '' };
      if (a.includes('ls-remote')) {
        if (o.remoteHead === null) return { code: 128, stdout: '', stderr: 'fatal: unreachable' };
        return ok(o.remoteHead === undefined ? '' : `ref: refs/heads/${o.remoteHead}\tHEAD\nabc\tHEAD\n`);
      }
      if (a.includes('symbolic-ref') && a.includes('--short')) return ok(`${head}\n`);
      if (a.includes('symbolic-ref')) return ((head = a.at(-1)!.replace('refs/heads/', '')), ok());
      if (a.includes('--verify')) return o.existing ? ok(`${o.existing}\n`) : { code: 1, stdout: '', stderr: '' };
      if (a.includes('push')) return { code: o.pushCode ?? 0, stdout: '', stderr: o.pushErr ?? '' };
      if (a.includes('log') && a.includes('--raw')) return ok(o.raw ?? '');
      if (a.includes('rev-list') && a.includes('--max-parents=0')) return ok(o.roots ?? '');
      return ok();
    },
  };
  return { deps, calls, resolved, taken, released: () => released };
}

let lastBranch = '';

const tokens = async (_repo: string) => 'ghs_READ';
const writeTokens = async (_repo: string): Promise<string | { why: string }> => 'ghs_WRITE';

function ctx(args: string[], cwd = `/c/${HIRE}/acme/app`, bundle: string | null = BUNDLE, extra: { branchPrefix?: string; clonesRoot?: string } = {}) {
  const src = args.filter((a) => !a.startsWith('-'))[1]?.split(':')[0] ?? '';
  lastBranch = src;
  return { hireId: HIRE, scope: SCOPE, cwd, args, bundle: bundle ?? undefined, token: tokens, writeToken: writeTokens, ...extra };
}
const isFetch = (c: { args: string[] }) => c.args.includes('fetch') && c.args.includes(HELD);

describe('planPush', () => {
  test.each([
    [['origin', 'feat/x'], { src: 'feat/x', dst: 'feat/x', lease: false }],
    [['-u', 'origin', 'HEAD:feat/x'], { src: 'HEAD', dst: 'feat/x', lease: false }],
    [['--force-with-lease', 'origin', 'feat/x'], { src: 'feat/x', dst: 'feat/x', lease: true }],
    [['origin', 'HEAD:refs/heads/feat/x'], { src: 'HEAD', dst: 'feat/x', lease: false }],
  ])('%j pushes one branch', (args, want) => {
    expect(planPush(args)).toEqual({ kind: 'push', ...want });
  });

  test.each([
    [['-f', 'origin', 'x'], 'not something a hire does'],
    [['--force', 'origin', 'x'], 'not something a hire does'],
    [['origin', 'HEAD'], 'HEAD:<branch>'],
    [['origin', 'feat:head'], 'HEAD:<branch>'],
    [['--delete', 'origin', 'x'], 'not something a hire does'],
    [['--tags', 'origin'], 'not something a hire does'],
    [['--mirror', 'origin'], 'not something a hire does'],
    [['--force-with-lease=x:abc', 'origin', 'x'], 'git push takes -u'],
    [['--receive-pack=evil', 'origin', 'x'], 'git push takes -u'],
    [['origin', '+x'], 'A + refspec forces'],
    [['origin', ':x'], 'never delete a branch'],
    [['origin', 'v1:refs/tags/v1'], 'never tags'],
    [['origin', 'HEAD:refs/notes/x'], 'never tags'],
    [['upstream', 'x'], 'Push one branch'],
    [['origin'], 'Push one branch'],
    [['origin', 'a', 'b'], 'Push one branch'],
    [['origin', 'a..b'], 'Name the branch plainly'],
    [['origin', 'HEAD:-x'], 'Name the branch plainly'],
  ])('%j is refused', (args, part) => {
    const plan = planPush(args);
    expect(plan.kind).toBe('refused');
    if (plan.kind === 'refused') expect(plan.why).toContain(part);
  });
});

describe('pushRefusal', () => {
  test.each(['development', 'production', 'main', 'Main', 'trunk'])('%s is protected', (dst) => {
    expect(pushRefusal({ dst, lease: false }, null, 'trunk', true)).toContain('Hires never push to');
  });

  test('an existing branch takes a push, forced or not, only when this hire created it', () => {
    expect(pushRefusal({ dst: 'x', lease: true }, 'abc', 'trunk', false)).toContain('Only a branch this hire created');
    expect(pushRefusal({ dst: 'x', lease: true }, 'abc', 'trunk', true)).toBeNull();
    expect(pushRefusal({ dst: 'x', lease: true }, null, 'trunk', false)).toBeNull();
    expect(pushRefusal({ dst: 'x', lease: false }, 'abc', 'trunk', false)).toContain('Only a branch this hire created');
    expect(pushRefusal({ dst: 'x', lease: false }, 'abc', 'trunk', true)).toBeNull();
    expect(pushRefusal({ dst: 'x', lease: false }, null, 'trunk', false)).toBeNull();
  });
});

describe('push', () => {
  test('two pushes take different refs in the mirror, and each is deleted after', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit();
    await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    await push(deps, branchOwners(db), ctx(['origin', 'feat/y']));
    const refs = calls.filter(isFetch).map((c) => c.args.at(-1)?.split(':')[1]);
    expect(new Set(refs).size).toBe(2);
    const deleted = calls.filter((c) => c.args.includes('-d')).map((c) => c.args.at(-1));
    expect(deleted).toEqual(refs);
  });

  test('the bundle must carry exactly the branch pushed: an extra ref or another branch is refused before anything is fetched', async () => {
    for (const heads of ['abc refs/heads/feat/x\ndef refs/heads/main\n', 'abc refs/heads/main\n', 'abc HEAD\n', '']) {
      const { db } = crewDb();
      const { deps, calls, released } = fakeGit({ heads });
      const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
      expect(out.refusedWhy).toBe('The push must carry refs/heads/feat/x and nothing else.');
      expect(calls.some(isFetch)).toBe(false);
      expect(calls.some((c) => c.args.includes('push'))).toBe(false);
      expect(released()).toBe(1);
    }
  });

  test('HEAD:<branch> carries HEAD', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ heads: 'abc HEAD\n' });
    expect((await push(deps, branchOwners(db), ctx(['origin', 'HEAD:feat/x']))).code).toBe(0);
    expect(calls.find(isFetch)?.args.at(-1)?.startsWith('+HEAD:')).toBe(true);
  });

  test('a bundle that does not apply to the mirror is refused', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ applies: false });
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    expect(out.refusedWhy).toContain('builds on commits acme/app does not have');
    expect(calls.some(isFetch)).toBe(false);
  });

  test("the drop folder's refusal, such as an oversize bundle, is the answer and nothing runs", async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ take: { refused: BUNDLE_TOO_BIG } });
    expect((await push(deps, branchOwners(db), ctx(['origin', 'feat/x']))).refusedWhy).toBe(BUNDLE_TOO_BIG);
    expect(calls).toEqual([]);
  });

  test('a push with no bundle, or a name that is not one, takes nothing from the drop folder', async () => {
    const { db } = crewDb();
    for (const bundle of [null, '../x.bundle', 'AB'.repeat(16) + '.bundle']) {
      const { deps, calls, taken } = fakeGit();
      expect((await push(deps, branchOwners(db), ctx(['origin', 'feat/x'], undefined, bundle))).refusedWhy).toBe(NO_BUNDLE);
      expect((await push(deps, branchOwners(db), ctx(['-f', 'origin', 'feat/x'], undefined, bundle))).refusedWhy).toContain('not something a hire does');
      expect(taken).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  test('a refused push still releases its bundle', async () => {
    const { db } = crewDb();
    const { deps, released } = fakeGit();
    expect((await push(deps, branchOwners(db), ctx(['-f', 'origin', 'feat/x']))).refusedWhy).toContain('not something a hire does');
    expect((await push(deps, branchOwners(db), ctx(['origin', 'main']))).refusedWhy).toContain('Hires never push to main');
    expect(released()).toBe(2);
  });

  test("the gateway never opens the run's clone, and trusts only the mirror", async () => {
    const { db } = crewDb();
    const cwd = `/c/${HIRE}/acme/app`;
    const { deps, calls, resolved } = fakeGit();
    expect((await push(deps, branchOwners(db), ctx(['origin', 'feat/x'], `${cwd}/src`))).code).toBe(0);
    expect(resolved).toEqual([`/c/${HIRE}`]);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(cwd);
    for (const c of calls) expect(c.args.filter((a) => a.startsWith('safe.directory='))).toEqual(c.args.includes('-C') ? [`safe.directory=/m/${HIRE}/acme/app.git`] : []);
  });

  test('a cwd that climbs out with .. is not a clone', async () => {
    const { db } = crewDb();
    const out = await push(fakeGit().deps, branchOwners(db), ctx(['origin', 'feat/x'], `/c/${HIRE}/acme/app/../../../../etc/x`));
    expect(out.refusedWhy).toBe('Push from inside a clone made with gh repo clone.');
  });

  test('a new branch goes mirror-first, records ownership, and the token never reaches argv', async () => {
    const { raw, db } = crewDb();
    const { deps, calls } = fakeGit();
    const owners = branchOwners(db);
    const out = await push(deps, owners, ctx(['-u', 'origin', 'feat/x']));
    expect(out).toMatchObject({ code: 0, repo: 'acme/app', branch: 'feat/x' });
    const fetchClone = calls.find(isFetch);
    const ref = fetchClone?.args.at(-1)?.split(':')[1] ?? '';
    expect(ref.startsWith(`${OUTGOING}/`)).toBe(true);
    expect(fetchClone?.args.slice(-2)).toEqual([HELD, `+refs/heads/feat/x:${ref}`]);
    expect(fetchClone?.token).toBeUndefined();
    const sent = calls.find((c) => c.args.includes('push'));
    expect(sent?.args.slice(-2)).toEqual(['https://github.com/acme/app.git', `${ref}:refs/heads/feat/x`]);
    expect(calls.at(-1)?.args.slice(-3)).toEqual(['update-ref', '-d', ref]);
    expect(sent?.token).toBe('ghs_WRITE');
    for (const c of calls) expect(c.args.join(' ')).not.toContain('ghs_');
    for (const c of calls) expect(c.args.slice(0, SAFE_GIT.length)).toEqual(SAFE_GIT);
    expect(owners.owns(HIRE, 'acme/app', 'feat/x')).toBe(true);
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_hire_branch`).get()).toEqual({ n: 1 });
  });

  test('a push to an existing branch someone else made is refused and does not claim it', async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    const { deps, calls } = fakeGit({ existing: 'abc' });
    const out = await push(deps, owners, ctx(['origin', 'feat/y']));
    expect(out.refusedWhy).toContain('Only a branch this hire created');
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
    expect(owners.owns(HIRE, 'acme/app', 'feat/y')).toBe(false);
  });

  test('force-with-lease on an owned branch leases the sha the mirror saw', async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    owners.record(HIRE, 'acme/app', 'feat/x');
    const { deps, calls } = fakeGit({ existing: 'abc123' });
    expect((await push(deps, owners, ctx(['--force-with-lease', 'origin', 'feat/x']))).code).toBe(0);
    expect(calls.find((c) => c.args.includes('push'))?.args).toContain('--force-with-lease=refs/heads/feat/x:abc123');
  });

  test('force-with-lease on a branch another hire owns is refused before anything is written', async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    owners.record('hire-2', 'acme/app', 'feat/x');
    const { deps, calls } = fakeGit({ existing: 'abc123' });
    const out = await push(deps, owners, ctx(['--force-with-lease', 'origin', 'feat/x']));
    expect(out.refusedWhy).toContain('Only a branch this hire created');
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
  });

  test('the default branch is protected by what the mirror says, not by its name', async () => {
    const { db } = crewDb();
    const out = await push(fakeGit({ deflt: 'trunk' }).deps, branchOwners(db), ctx(['origin', 'HEAD:trunk']));
    expect(out.refusedWhy).toBe('Hires never push to trunk; push a branch and open a PR.');
  });

  test('a default branch changed on GitHub after the mirror was cloned is protected', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ deflt: 'trunk', remoteHead: 'stable' });
    const out = await push(deps, branchOwners(db), ctx(['origin', 'HEAD:stable']));
    expect(out.refusedWhy).toBe('Hires never push to stable; push a branch and open a PR.');
    expect(calls.find((c) => c.args.includes('ls-remote'))?.token).toBe('ghs_READ');
  });

  test('when GitHub cannot say its default branch, the push is not made', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ remoteHead: null });
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    expect(out.refusedWhy).toBe('Could not fetch acme/app from GitHub.');
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
  });

  test('a clone outside the hire, or of a repo out of scope, is refused', async () => {
    const { db } = crewDb();
    expect((await push(fakeGit().deps, branchOwners(db), ctx(['origin', 'x'], '/elsewhere/acme/app'))).refusedWhy).toBe('Push from inside a clone made with gh repo clone.');
    expect((await push(fakeGit().deps, branchOwners(db), ctx(['origin', 'x'], `/c/${HIRE}/other/repo`))).refusedWhy).toBe("other/repo is not one of this hire's repos.");
    expect((await push(fakeGit().deps, branchOwners(db), ctx(['origin', 'x'], `/c/${HIRE}/acme`))).refusedWhy).toBe('Push from inside a clone made with gh repo clone.');
    expect((await push(fakeGit().deps, branchOwners(db), ctx(['origin', 'x'], `/c/${HIRE}x/acme/app`))).refusedWhy).toBe('Push from inside a clone made with gh repo clone.');
  });

  test('without a write grant nothing is pushed', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit();
    const out = await push(deps, branchOwners(db), { ...ctx(['origin', 'x']), writeToken: async () => ({ why: 'Not now.' }) });
    expect(out.refusedWhy).toBe('Not now.');
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
  });

  test("git's own output has the tokens scrubbed", async () => {
    const { db } = crewDb();
    const out = await push(fakeGit({ pushCode: 1, pushErr: 'fatal: https://x:ghs_WRITE@github.com ghs_READ' }).deps, branchOwners(db), ctx(['origin', 'x']));
    expect(out.code).toBe(1);
    expect(out.stderr).toBe('fatal: https://x:***@github.com ***');
  });
});

describe('a branch under the hire prefix', () => {
  test('a branch named before a rename is still under it, by the id; another id or a bare name is not', () => {
    const prefix = 'crew/ann-lee-1a2b3c4d/';
    expect(underPrefix(prefix, 'crew/ann-lee-1a2b3c4d/7-fix')).toBe(true);
    expect(underPrefix(prefix, 'crew/ann-1a2b3c4d/7-fix')).toBe(true);
    expect(underPrefix(prefix, 'crew/1a2b3c4d/7-fix')).toBe(true);
    expect(underPrefix(prefix, 'crew/ann-lee-9a2b3c4d/7-fix')).toBe(false);
    expect(underPrefix(prefix, 'crew/ann-1a2b3c4d-9a2b3c4d/7-fix')).toBe(false);
    expect(underPrefix(prefix, 'crew/ann-lee/7-fix')).toBe(false);
    expect(underPrefix(prefix, 'feat/1a2b3c4d/7-fix')).toBe(false);
  });
});

describe('push checks', () => {
  const pushed = (calls: { args: string[] }[]) => calls.some((c) => c.args.includes('push') && c.args.some((a) => a.startsWith('https://')));

  test('with a branch prefix, only a branch under it is pushed', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit();
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x'], undefined, undefined, { branchPrefix: 'crew/ann/' }));
    expect(out.refusedWhy).toBe('Push a branch named crew/ann/<issue>-<slug>.');
    expect(pushed(calls)).toBe(false);
    expect((await push(deps, branchOwners(db), ctx(['origin', 'crew/ann/7-fix'], undefined, undefined, { branchPrefix: 'crew/ann/' }))).code).toBe(0);
  });

  test('a branch the hire already owns is pushed outside the prefix, so an open PR from before it can still be updated', async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    owners.record(HIRE, 'acme/app', 'feat/x');
    owners.record('hire-2', 'acme/app', 'feat/y');
    const { deps, calls } = fakeGit({ existing: 'abc' });
    expect((await push(deps, owners, ctx(['origin', 'feat/x'], undefined, undefined, { branchPrefix: 'crew/ann/' }))).code).toBe(0);
    expect(pushed(calls)).toBe(true);
    const other = fakeGit({ existing: 'abc' });
    expect((await push(other.deps, owners, ctx(['origin', 'feat/y'], undefined, undefined, { branchPrefix: 'crew/ann/' }))).refusedWhy).toBe('Push a branch named crew/ann/<issue>-<slug>.');
    expect(pushed(other.calls)).toBe(false);
  });

  test("a build never pushes outside the prefix, even to a branch the hire owns; a chat run's push to it still goes", async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    owners.record(HIRE, 'acme/app', 'feat/x');
    const build = fakeGit({ existing: 'abc' });
    const out = await push(build.deps, owners, ctx(['origin', 'feat/x'], '/b/one/acme/app', undefined, { branchPrefix: 'crew/ann/', clonesRoot: '/b/one' }));
    expect(out.refusedWhy).toBe('Push a branch named crew/ann/<issue>-<slug>.');
    expect(pushed(build.calls)).toBe(false);
    const chat = fakeGit({ existing: 'abc' });
    expect((await push(chat.deps, owners, ctx(['origin', 'feat/x'], undefined, undefined, { branchPrefix: 'crew/ann/' }))).code).toBe(0);
    expect(pushed(chat.calls)).toBe(true);
  });

  test.each([
    [':100644 100644 aaa bbb M\0.github/workflows/ci.yml\0', '.github/workflows/ci.yml'],
    [':000000 100644 000 bbb A\0.github/CODEOWNERS\0', '.github/CODEOWNERS'],
    [':100644 100644 aaa bbb M\0docs/CODEOWNERS\0', 'docs/CODEOWNERS'],
    [':000000 100644 000 bbb A\0.gitmodules\0', '.gitmodules'],
    [':000000 120000 000 bbb A\0.github\0', '.github'],
    [':000000 160000 000 bbb A\0vendor/lib\0', 'vendor/lib'],
    ['\n::100644 100644 100644 a b c MM\0.github/dependabot.yml\0', '.github/dependabot.yml'],
    [':000000 100644 000 bbb A\0.github/workflows/\u00e9.yml\0', '.github/workflows/\u00e9.yml'],
  ])('a push whose commits change %j is refused before it reaches GitHub', async (raw, path) => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ raw: `:100644 100644 aaa bbb M\0src/a.ts\0${raw}` });
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    expect(out.refusedWhy).toContain(path);
    expect(pushed(calls)).toBe(false);
  });

  test('a push carrying a root commit is refused', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit({ roots: 'abc123\n' });
    expect((await push(deps, branchOwners(db), ctx(['origin', 'feat/x']))).refusedWhy).toBe('A push may not start a new history; build on the repo\'s branches.');
    expect(pushed(calls)).toBe(false);
  });

  test('only commits not already on the mirror are read, merges as combined diffs', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit();
    expect((await push(deps, branchOwners(db), ctx(['origin', 'feat/x']))).code).toBe(0);
    const log = calls.find((c) => c.args.includes('log'))?.args ?? [];
    expect(log).toEqual(expect.arrayContaining(['--raw', '--cc', '--no-renames', '-z', '--not', '--branches']));
  });

  test('a build pushes from its own clones folder', async () => {
    const { db } = crewDb();
    const { deps, resolved } = fakeGit();
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x'], '/b/one/acme/app', undefined, { clonesRoot: '/b/one' }));
    expect(out.code).toBe(0);
    expect(resolved).toEqual(['/b/one']);
  });
});

describe('push content, read from real git', () => {
  const realGit = () => {
    const run = (args: string[], cwd?: string) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    };
    return { exec: async (args: string[]) => run(args), mirror: () => '', clonesRoot: () => '', resolve: async () => null, takeBundle: async () => ({ refused: 'x' }) };
  };
  const repoWith = (file: string): { dir: string; sha: string } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-relay-'));
    const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.protectNTFS=false', '-C', dir, ...args], { encoding: 'utf8', input: 'x' }).stdout.trim();
    g('init', '-q', '-b', 'main');
    g('commit', '-q', '--allow-empty', '-m', 'root');
    // Straight into the index, with Git for Windows' NTFS name check off, so a name Windows cannot put on disk is still a path in the commit.
    const blob = g('hash-object', '-w', '--stdin');
    for (const name of ['ok.txt', file]) g('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
    const tree = g('write-tree');
    const sha = g('commit-tree', tree, '-p', 'HEAD', '-m', 'out');
    return { dir, sha };
  };

  test.each(['.github/workflows/\u00e9.yml', '.github/workflows/a"b.yml', '.github/workflows/tab\there.yml'])('a workflow named %j is refused', async (file) => {
    const { dir, sha } = repoWith(file);
    try {
      expect(await contentRefusal(realGit(), dir, sha)).toBe(`A push may not change ${file}; CI config, CODEOWNERS and submodules are a person's to change.`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an ordinary file passes', async () => {
    const { dir, sha } = repoWith('src/\u00e9.ts');
    try {
      expect(await contentRefusal(realGit(), dir, sha)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
