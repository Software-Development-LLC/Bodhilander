import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { removeTreeSafe } from '../fs-safe';
import { judgeWorktree, planOrphans, reapOwner, removeConfirmed, removeWorktree, sweepTrash, TRASH_PREFIX, type CleanupDeps } from '../worktree-cleanup';
import { make, ok, ROOT, WT } from './fakes';

const SCRATCH = `${WT}-scratch`;
const owner = { worktree: WT, scratch: SCRATCH, branch: 'feat/x', prNumber: 5, prUrl: 'https://github.com/acme/api/pull/5' };
const both = [WT, SCRATCH];

describe('a live run holds the folder (blocker 1)', () => {
  it("does not reap an old finished run's row when a newer live run holds the same path", async () => {
    // Run A's PR was closed; run B resumed `_wt-x-api` on the same branch and has just pushed (clean status).
    const { deps, removed, gitCalls, renamed } = make({ existing: both, ownership: { [WT]: 'live', [SCRATCH]: 'live' } });
    const res = await reapOwner(deps, owner);
    expect(res).toEqual({ removed: [], kept: [], freedBytes: 0 });
    expect(removed).toEqual([]);
    expect(renamed).toEqual([]);
    expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
  });

  it("keeps a live run's worktree while its PR is closed, for example closed and reopened to re-run CI", async () => {
    const { deps, removed } = make({ existing: both, pr: { state: 'closed', headSha: 'abc' }, ownership: { [WT]: 'live' } });
    await reapOwner(deps, owner);
    expect(removed).toEqual([]);
  });

  it('holds the scratch folder too, even when only it is shared', async () => {
    const { deps, removed } = make({ existing: both, ownership: { [SCRATCH]: 'live' } });
    await reapOwner(deps, owner);
    expect(removed).toEqual([]);
  });

  it('also holds a scratch folder left alone after its worktree is gone', async () => {
    const { deps, removed } = make({ existing: [SCRATCH], ownership: { [SCRATCH]: 'live' } });
    await reapOwner(deps, owner);
    expect(removed).toEqual([]);
  });

  it('asks again right before deleting, since the verdict takes network and git calls', async () => {
    const { deps, removed } = make({ existing: both });
    let asks = 0;
    deps.runOwnership = () => (++asks > 2 ? 'live' : 'none'); // free at the start, taken by the time the verdict is in
    await reapOwner(deps, owner);
    expect(removed).toEqual([]);
  });

  it('still reaps a folder only finished runs hold', async () => {
    const { deps, removed } = make({ existing: both, ownership: { [WT]: 'finished', [SCRATCH]: 'finished' } });
    await reapOwner(deps, owner);
    expect(removed).toEqual(both);
  });
});

describe('a run that has no owner row yet, a detached HEAD, and the last look before the move', () => {
  it('judges a folder a live run holds as keep, so no orphan list or confirmation can take it', async () => {
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git')], ownership: { [WT]: 'live' } });
    expect((await judgeWorktree(deps, { ...owner, prNumber: null, prUrl: null, branch: '' })).reason).toBe('a live run uses this folder');
    const plan = await planOrphans(deps, () => ['_wt-x-api'], new Set());
    expect(plan[0]).toMatchObject({ verdict: 'keep', reason: 'a live run uses this folder' });
    expect((await removeConfirmed(deps, [WT])).removed).toEqual([]);
    expect(removed).toEqual([]);
  });

  it.each([
    ['a detached HEAD or a rebase in progress', ''],
  ])('keeps a worktree with no branch checked out: %s', async (_name, branch) => {
    const { deps, gitCalls } = make({ existing: both, branch });
    const j = await judgeWorktree(deps, owner);
    expect(j).toMatchObject({ verdict: 'keep' });
    expect(j.reason).toMatch(/no branch is checked out/);
    expect((await reapOwner(deps, owner)).removed).toEqual([]);
    expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
  });

  it('looks once more right before each move, since reading a tree\'s size takes time', async () => {
    const { deps, renamed, gitCalls } = make({ existing: both });
    // Free for every earlier check; taken by the time the first folder is about to move.
    let asks = 0;
    deps.sizeOf = async () => {
      asks += 1;
      deps.runOwnership = () => 'live';
      return 100;
    };
    const res = await removeWorktree(deps, owner);
    expect(asks).toBe(2);
    expect(renamed).toEqual([]);
    expect(res.removed).toEqual([]);
    expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
  });
});

describe('removeConfirmed refuses a folder a run owns', () => {
  it.each(['live', 'finished'] as const)('keeps a path a %s run holds', async (held) => {
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git')], ownership: { [WT]: held } });
    const res = await removeConfirmed(deps, [WT]);
    expect(removed).toEqual([]);
    expect(res.kept).toEqual([{ path: WT, verdict: 'keep', reason: 'a run owns this folder', bytes: 0 }]);
  });

  it('refuses when a run holds only its scratch sibling', async () => {
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git')], ownership: { [SCRATCH]: 'live' } });
    await removeConfirmed(deps, [WT]);
    expect(removed).toEqual([]);
  });

  it('checks again after the verdict, in case a run took the folder meanwhile', async () => {
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git')] });
    let asks = 0;
    deps.runOwnership = () => (++asks > 2 ? 'live' : 'none');
    await removeConfirmed(deps, [WT]);
    expect(removed).toEqual([]);
  });

  it('still removes a true orphan', async () => {
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git')] });
    expect((await removeConfirmed(deps, [WT])).removed).toEqual([WT]);
    expect(removed).toEqual([WT]);
  });
});

describe('a PR found by branch name alone', () => {
  it("is not trusted when the checked-out commit is beyond that PR's head (an older use of the name)", async () => {
    const { deps } = make({ inPr: false, pr: { state: 'merged', headSha: 'abc', viaBranch: true } });
    const j = await judgeWorktree(deps, { ...owner, prNumber: null, prUrl: null });
    expect(j.verdict).toBe('keep');
    expect(j.reason).toMatch(/name was reused/);
  });

  it('is trusted when HEAD sits inside its head', async () => {
    const { deps } = make({ inPr: true, pr: { state: 'closed', headSha: 'abc', viaBranch: true } });
    expect((await judgeWorktree(deps, { ...owner, prNumber: null, prUrl: null })).verdict).toBe('remove');
  });

  it('is not trusted without a head commit to compare', async () => {
    const { deps } = make({ pr: { state: 'merged', headSha: null, viaBranch: true } });
    expect((await judgeWorktree(deps, { ...owner, prNumber: null, prUrl: null })).verdict).toBe('keep');
  });

  it('is exact when found by number: the same state removes', async () => {
    const { deps } = make({ inPr: false, pr: { state: 'merged', headSha: 'abc' } });
    expect((await judgeWorktree(deps, owner)).verdict).toBe('remove');
  });
});

describe('the branch is deleted, except base and default branches', () => {
  const deleted = (calls: string[][]): boolean => calls.some((c) => c[0] === 'branch' && c[1] === '-D');

  it('deletes a feature branch', async () => {
    const { deps, gitCalls } = make({ existing: both });
    await reapOwner(deps, owner);
    expect(deleted(gitCalls)).toBe(true);
  });

  it.each(['development', 'main', 'master'])('never deletes %s, even for an orphan that has it checked out', async (branch) => {
    const { deps, gitCalls, removed } = make({ existing: [WT, path.join(WT, '.git')], branch });
    await removeConfirmed(deps, [WT]);
    expect(removed).toEqual([WT]); // the folder goes; the branch stays
    expect(deleted(gitCalls)).toBe(false);
  });

  it("never deletes the repo's default branch, whatever it is called", async () => {
    const { deps, gitCalls } = make({ existing: both, branch: 'release', git: { 'symbolic-ref --short refs/remotes/origin/HEAD': ok('origin/release\n') } });
    await reapOwner(deps, { ...owner, branch: 'release' });
    expect(deleted(gitCalls)).toBe(false);
  });

  it("never deletes the owner's base branch", async () => {
    const { deps, gitCalls } = make({ existing: both, branch: 'next' });
    await reapOwner(deps, { ...owner, branch: 'next', base: 'next' });
    expect(deleted(gitCalls)).toBe(false);
  });
});

describe('deleting a worktree safely', () => {
  it('moves each folder to a .trash- name before deleting anything, and only deletes the moved copy', async () => {
    const { deps, renamed, trashed, removed } = make({ existing: both });
    await removeWorktree(deps, owner);
    expect(renamed.map((r) => r.from)).toEqual(both);
    for (const r of renamed) {
      expect(path.dirname(r.to)).toBe(ROOT);
      expect(path.basename(r.to).startsWith(TRASH_PREFIX)).toBe(true);
    }
    expect(trashed).toEqual(renamed.map((r) => r.to));
    expect(removed).toEqual(both);
  });

  it('leaves a folder whole, and keeps its branch, when it cannot be moved (in use)', async () => {
    const { deps, removed, gitCalls } = make({ existing: both, renameFails: [WT] });
    const res = await removeWorktree(deps, owner);
    expect(res.removed).toEqual([SCRATCH]);
    expect(removed).toEqual([SCRATCH]);
    expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
  });

  it('forgets the worktree and drops the branch even when deleting the moved copy fails', async () => {
    const { deps, gitCalls } = make({ existing: both });
    deps.removeTree = async () => {
      throw new Error('EBUSY');
    };
    const res = await removeWorktree(deps, owner);
    expect(res.removed).toEqual(both);
    expect(gitCalls).toContainEqual(['worktree', 'prune']);
    expect(gitCalls).toContainEqual(['branch', '-D', 'feat/x']);
  });

  it('sweepTrash finishes only .trash- folders directly under the root', async () => {
    const { deps, removed } = make({});
    const freed = await sweepTrash(deps, [`${TRASH_PREFIX}_wt-x-api-1`, '_wt-x-api', 'api', `${TRASH_PREFIX}scratch-2`]);
    expect(removed).toEqual([path.join(ROOT, `${TRASH_PREFIX}_wt-x-api-1`), path.join(ROOT, `${TRASH_PREFIX}scratch-2`)]);
    expect(freed).toBe(200);
  });

  it('sweepTrash ignores names that are not exactly ours', async () => {
    const { deps, removed } = make({});
    await sweepTrash(deps, ['.trash-', '.trash-notes', '.trash-x-abc', '.trash', `${TRASH_PREFIX}ok-7`]);
    expect(removed).toEqual([path.join(ROOT, `${TRASH_PREFIX}ok-7`)]);
  });

  it('sweepTrash makes git forget a worktree whose pass died before it pruned, and leaves the branch', async () => {
    const trash = path.join(ROOT, `${TRASH_PREFIX}_wt-x-api-9`);
    const main = path.join(ROOT, 'api');
    const gitdir = path.join(main, '.git', 'worktrees', '_wt-x-api');
    const { deps, gitCalls, removed } = make({ files: { [path.join(trash, '.git')]: `gitdir: ${gitdir}\n` } });
    await sweepTrash(deps, [`${TRASH_PREFIX}_wt-x-api-9`]);
    expect(gitCalls).toEqual([['worktree', 'prune']]);
    expect(removed).toEqual([trash]);
  });

  it('sweepTrash resolves a relative gitdir against the moved folder', async () => {
    const trash = path.join(ROOT, `${TRASH_PREFIX}_wt-x-api-9`);
    const { deps, gitCalls } = make({ files: { [path.join(trash, '.git')]: 'gitdir: ../api/.git/worktrees/_wt-x-api\n' } });
    const seen: string[] = [];
    const git = deps.git;
    deps.git = async (cwd, argv) => { seen.push(cwd); return git(cwd, argv); };
    await sweepTrash(deps, [`${TRASH_PREFIX}_wt-x-api-9`]);
    expect(seen).toEqual([path.join(ROOT, 'api')]);
    expect(gitCalls).toEqual([['worktree', 'prune']]);
  });

  it('a .trash- folder is neither a worktree to judge nor an orphan to list', async () => {
    const trash = path.join(ROOT, `${TRASH_PREFIX}_wt-x-api-1`);
    const { deps } = make({ existing: [trash] });
    expect(await planOrphans(deps, () => [`${TRASH_PREFIX}_wt-x-api-1`], new Set())).toEqual([]);
    expect((await judgeWorktree(deps, { ...owner, worktree: trash })).verdict).toBe('keep');
  });
});

/** Real files and real git: what a half-finished delete leaves behind, and what the next pass decides. */
describe('a delete that dies partway (real files and git)', () => {
  let root: string;
  const git = (cwd: string, args: string[]): { code: number; stdout: string; stderr: string } => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const realDeps = (removeTree: (p: string) => Promise<void>): CleanupDeps => ({
    ...make({}).deps,
    git: async (cwd, argv) => git(cwd, [...argv]),
    exists: (p) => fs.existsSync(p),
    rename: (from, to) => fs.promises.rename(from, to),
    removeTree,
    bodhiRoot: root,
    now: () => 1234,
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-real-')));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('leaves no registered worktree and no branch; the next pass finishes the leftover', async () => {
    const main = path.join(root, 'api');
    fs.mkdirSync(main);
    git(main, ['init', '-q', '-b', 'development']);
    git(main, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const wt = path.join(root, '_wt-x-api');
    expect(git(main, ['worktree', 'add', '-q', '-b', 'feat/x', wt]).code).toBe(0);
    fs.mkdirSync(path.join(wt, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src', 'deep', 'a.txt'), 'a');
    fs.writeFileSync(path.join(wt, 'src', 'b.txt'), 'b');

    // The process dies after deleting one file.
    let calls = 0;
    const dies = async (p: string): Promise<void> => {
      calls += 1;
      fs.rmSync(path.join(p, 'src', 'b.txt'));
      throw new Error('app quit');
    };
    const res = await removeWorktree(realDeps(dies), { worktree: wt, scratch: null, branch: 'feat/x', prNumber: null, prUrl: null });
    expect(calls).toBe(1);
    expect(res.removed).toEqual([wt]);

    // State left behind: no `_wt-` folder, git has forgotten it, the branch is gone, a `.trash-` folder remains.
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(main, ['worktree', 'list', '--porcelain']).stdout).not.toContain('_wt-x-api');
    expect(git(main, ['branch', '--list', 'feat/x']).stdout.trim()).toBe('');
    const left = fs.readdirSync(root).filter((n) => n.startsWith(TRASH_PREFIX));
    expect(left).toHaveLength(1);
    expect(fs.existsSync(path.join(root, left[0], 'src', 'deep', 'a.txt'))).toBe(true);

    // The next pass: not an orphan to list, and the sweep deletes what is left.
    const deps = realDeps(removeTreeSafe);
    expect(await planOrphans(deps, (r) => fs.readdirSync(r), new Set())).toEqual([]);
    await sweepTrash(deps, fs.readdirSync(root));
    expect(fs.readdirSync(root).sort()).toEqual(['api']);
  });
});
