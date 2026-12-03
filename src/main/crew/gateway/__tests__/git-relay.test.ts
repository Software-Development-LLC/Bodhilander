import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));

import { crewDb } from '../../__tests__/crew-db';
import { branchOwners, OUTGOING, planPush, push, pushRefusal, SAFE_GIT, type GitDeps, type GitResult } from '../git-relay';
import type { RepoScope } from '../argv';

const SCOPE: RepoScope = { repos: ['acme/app'], open: false };
const HIRE = 'hire-1';

interface FakeOpts {
  gitDir?: string;
  present?: string[];
  existing?: string | null;
  deflt?: string;
  pushCode?: number;
  pushErr?: string;
}

function fakeGit(o: FakeOpts = {}) {
  const calls: { args: string[]; token?: string }[] = [];
  const deps: GitDeps = {
    mirror: (h, r) => `/m/${h}/${r}.git`,
    clonesRoot: (h) => `/c/${h}`,
    resolve: async (p) => (/(commondir|alternates)$/.test(p) && !(o.present ?? []).some((x) => p.endsWith(x)) ? null : p.replace(/\/+$/, '')),
    exec: async (args, opts) => {
      calls.push({ args, token: opts?.token });
      const a = args.slice(SAFE_GIT.length);
      const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' });
      if (a.includes('--is-bare-repository')) return ok('true\n');
      if (a.includes('--absolute-git-dir')) return ok(`${o.gitDir ?? `${a[a.indexOf('-C') + 1]}/.git`}\n`);
      if (a.includes('symbolic-ref')) return ok(`${o.deflt ?? 'trunk'}\n`);
      if (a.includes('--verify')) return o.existing ? ok(`${o.existing}\n`) : { code: 1, stdout: '', stderr: '' };
      if (a.includes('push')) return { code: o.pushCode ?? 0, stdout: '', stderr: o.pushErr ?? '' };
      return ok();
    },
  };
  return { deps, calls };
}

const tokens = async (_repo: string, access: 'read' | 'write') => (access === 'write' ? 'ghs_WRITE' : 'ghs_READ');

function ctx(args: string[], cwd = `/c/${HIRE}/acme/app`) {
  return { hireId: HIRE, scope: SCOPE, cwd, args, token: tokens };
}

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

  test('force-with-lease needs an owned branch only when the branch exists', () => {
    expect(pushRefusal({ dst: 'x', lease: true }, 'abc', 'trunk', false)).toContain('Only a branch this hire created');
    expect(pushRefusal({ dst: 'x', lease: true }, 'abc', 'trunk', true)).toBeNull();
    expect(pushRefusal({ dst: 'x', lease: true }, null, 'trunk', false)).toBeNull();
    expect(pushRefusal({ dst: 'x', lease: false }, 'abc', 'trunk', false)).toBeNull();
  });
});

describe('push', () => {
  test('two pushes take different refs in the mirror, and each is deleted after', async () => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit();
    await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    await push(deps, branchOwners(db), ctx(['origin', 'feat/y']));
    const refs = calls.filter((c) => c.args.some((a) => a.startsWith('file://'))).map((c) => c.args.at(-1)?.split(':')[1]);
    expect(new Set(refs).size).toBe(2);
    const deleted = calls.filter((c) => c.args.includes('-d')).map((c) => c.args.at(-1));
    expect(deleted).toEqual(refs);
  });

  test.each([
    ['a gitfile or a .git symlink', { gitDir: '/Users/me/secret/.git' }],
    ['alternates', { present: ['objects/info/alternates'] }],
    ['a commondir', { present: ['commondir'] }],
  ])('a clone whose .git leads elsewhere through %s is refused before anything is fetched from it', async (_name, o) => {
    const { db } = crewDb();
    const { deps, calls } = fakeGit(o);
    const out = await push(deps, branchOwners(db), ctx(['origin', 'feat/x']));
    expect(out.refusedWhy).toContain('plain clone');
    expect(calls.some((c) => c.args.some((a) => a.startsWith('file://')))).toBe(false);
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
  });

  test('a new branch goes mirror-first, records ownership, and the token never reaches argv', async () => {
    const { raw, db } = crewDb();
    const { deps, calls } = fakeGit();
    const owners = branchOwners(db);
    const out = await push(deps, owners, ctx(['-u', 'origin', 'feat/x']));
    expect(out).toMatchObject({ code: 0, repo: 'acme/app', branch: 'feat/x' });
    const fetchClone = calls.find((c) => c.args.some((a) => a.startsWith('file://')));
    const ref = fetchClone?.args.at(-1)?.split(':')[1] ?? '';
    expect(ref.startsWith(`${OUTGOING}/`)).toBe(true);
    expect(fetchClone?.args.slice(-2)).toEqual([`file:///c/${HIRE}/acme/app`, `+feat/x:${ref}`]);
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

  test('a push to an existing branch someone else made does not claim it', async () => {
    const { db } = crewDb();
    const owners = branchOwners(db);
    expect((await push(fakeGit({ existing: 'abc' }).deps, owners, ctx(['origin', 'feat/y']))).code).toBe(0);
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
    const out = await push(deps, branchOwners(db), { ...ctx(['origin', 'x']), token: async (_r, a) => (a === 'read' ? 'ghs_READ' : null) });
    expect(out.refusedWhy).toBe('No GitHub write access for acme/app right now.');
    expect(calls.some((c) => c.args.includes('push'))).toBe(false);
  });

  test("git's own output has the tokens scrubbed", async () => {
    const { db } = crewDb();
    const out = await push(fakeGit({ pushCode: 1, pushErr: 'fatal: https://x:ghs_WRITE@github.com ghs_READ' }).deps, branchOwners(db), ctx(['origin', 'x']));
    expect(out.code).toBe(1);
    expect(out.stderr).toBe('fatal: https://x:***@github.com ***');
  });
});
