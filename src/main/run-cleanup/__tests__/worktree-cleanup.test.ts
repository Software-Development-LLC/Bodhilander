import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as path from 'path';
import type { CommandResult } from '../../run-engine/reconcile';
import { dirtyLines, isManagedWorktreePath, judgeWorktree, planOrphans, reapOwner, removeConfirmed, slugFrom, type CleanupDeps, type PrLookup } from '../worktree-cleanup';

const ROOT = path.resolve('/work');
const WT = path.join(ROOT, '_wt-x-api');
const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (): CommandResult => ({ code: 1, stdout: '', stderr: 'x' });

interface World {
  status?: string;
  ahead?: string;
  pr?: PrLookup;
  inPr?: boolean;
  touched?: number;
  existing?: string[];
}

function make(w: World): { deps: CleanupDeps; removed: string[]; gitCalls: string[][] } {
  const removed: string[] = [];
  const gitCalls: string[][] = [];
  const existing = new Set((w.existing ?? [WT]).map((p) => path.resolve(p)));
  const deps: CleanupDeps = {
    async git(_cwd, argv) {
      gitCalls.push([...argv]);
      const k = argv.join(' ');
      if (k === 'status --porcelain') return ok(w.status ?? '');
      if (k.startsWith('rev-list')) return ok(w.ahead ?? '0');
      if (k === 'branch --show-current') return ok('feat/x');
      if (k.startsWith('remote get-url')) return ok('https://github.com/acme/api.git');
      if (k.includes('--git-common-dir')) return ok(path.join(ROOT, 'api', '.git'));
      if (k.startsWith('cat-file')) return ok();
      if (k.startsWith('merge-base')) return w.inPr ? ok() : fail();
      return ok();
    },
    exists: (p) => existing.has(path.resolve(p)),
    removeTree: async (p) => {
      removed.push(p);
    },
    sizeOf: async () => 100,
    lastTouched: async () => w.touched ?? 0,
    lookupPr: async () => w.pr ?? { state: 'merged', headSha: 'abc' },
    now: () => 10 * 86_400_000,
    bodhiRoot: ROOT,
    buildOutput: ['.scannerwork'],
    recentMs: 2 * 86_400_000,
    log: () => undefined,
  };
  return { deps, removed, gitCalls };
}

const owner = { worktree: WT, scratch: `${WT}-scratch`, branch: 'feat/x', prNumber: 5, prUrl: 'https://github.com/acme/api/pull/5' };

describe('dirtyLines', () => {
  it('ignores untracked build output only', () => {
    expect(dirtyLines('?? .scannerwork/\n', ['.scannerwork'])).toEqual([]);
    expect(dirtyLines('?? .scannerwork/\n M src/a.ts\n?? new.txt\n', ['.scannerwork'])).toEqual([' M src/a.ts', '?? new.txt']);
  });
});

describe('dirtyLines quoting and separators', () => {
  it('matches quoted names and either slash style on build output', () => {
    expect(dirtyLines('?? "my out/"\n?? dist\\\n', ['my out', 'dist/'])).toEqual([]);
    expect(dirtyLines('?? other/\n', ['dist'])).toEqual(['?? other/']);
  });
});

describe('slugFrom', () => {
  it('reads owner/name from a pull request URL', () => {
    expect(slugFrom(' https://github.com/acme/api/pull/5 ')).toBe('acme/api');
    expect(slugFrom('https://github.com/acme/api/pull/5/files')).toBe('acme/api');
  });
  it('reads owner/name from https, ssh and scp style remotes', () => {
    expect(slugFrom('https://github.com/acme/api.git')).toBe('acme/api');
    expect(slugFrom('https://github.com/acme/api')).toBe('acme/api');
    expect(slugFrom('git@github.com:acme/api.git')).toBe('acme/api');
    expect(slugFrom('ssh://git@github.com/acme/api.git')).toBe('acme/api');
  });
  it('gives null for anything without an owner and a name', () => {
    for (const bad of ['', 'api', 'https://github.com/acme/api/', 'https://github.com/acme/api/pull/', 'git@github.com:api.git']) {
      expect(slugFrom(bad)).toBeNull();
    }
  });
});

describe('judgeWorktree', () => {
  it('removes a clean, pushed worktree whose PR merged', async () => {
    expect((await judgeWorktree(make({}).deps, owner)).verdict).toBe('remove');
  });
  it('keeps uncommitted changes', async () => {
    const j = await judgeWorktree(make({ status: ' M a.ts\n' }).deps, owner);
    expect(j).toMatchObject({ verdict: 'keep', reason: '1 uncommitted change' });
  });
  it('lets untracked .scannerwork/ through', async () => {
    expect((await judgeWorktree(make({ status: '?? .scannerwork/\n' }).deps, owner)).verdict).toBe('remove');
  });
  it('keeps unpushed commits that are not in the PR head', async () => {
    const j = await judgeWorktree(make({ ahead: '2', inPr: false }).deps, owner);
    expect(j.verdict).toBe('keep');
    expect(j.reason).toMatch(/unpushed/);
  });
  it('removes a squash-merged branch whose local commits sit inside the PR head', async () => {
    expect((await judgeWorktree(make({ ahead: '3', inPr: true }).deps, owner)).verdict).toBe('remove');
  });
  it('keeps an open PR and an unreadable one', async () => {
    expect((await judgeWorktree(make({ pr: { state: 'open', headSha: null } }).deps, owner)).verdict).toBe('keep');
    expect((await judgeWorktree(make({ pr: { state: 'unknown', headSha: null } }).deps, owner)).verdict).toBe('keep');
  });
  it('keeps a recently touched worktree that has no PR', async () => {
    const j = await judgeWorktree(make({ pr: { state: 'none', headSha: null }, touched: 9.5 * 86_400_000 }).deps, owner);
    expect(j.verdict).toBe('keep');
  });
  it('judges the checked-out branch, not the old owner PR, when a worktree was reused', async () => {
    const seen: (number | null)[] = [];
    const { deps } = make({});
    deps.lookupPr = async (_s, _b, n) => {
      seen.push(n);
      return n === 5 ? { state: 'merged', headSha: 'abc' } : { state: 'open', headSha: null };
    };
    const j = await judgeWorktree(deps, { ...owner, branch: 'feat/old' }); // checked out: feat/x
    expect(seen).toEqual([null]);
    expect(j.verdict).toBe('keep');
  });
  it('refuses a path outside the workspace root', async () => {
    const j = await judgeWorktree(make({}).deps, { ...owner, worktree: '/elsewhere/_wt-x' });
    expect(j.verdict).toBe('keep');
  });
});

describe('isManagedWorktreePath', () => {
  it('accepts only _wt- folders directly under the root', () => {
    expect(isManagedWorktreePath(ROOT, WT)).toBe(true);
    expect(isManagedWorktreePath(ROOT, path.join(ROOT, 'api'))).toBe(false);
    expect(isManagedWorktreePath(ROOT, path.join(ROOT, '_wt-a', 'deep'))).toBe(false);
    expect(isManagedWorktreePath(ROOT, ROOT)).toBe(false);
  });
});

describe('reapOwner', () => {
  it('removes worktree and scratch, prunes, and deletes the branch', async () => {
    const { deps, removed, gitCalls } = make({ existing: [WT, `${WT}-scratch`] });
    const res = await reapOwner(deps, owner);
    expect(removed).toEqual([WT, `${WT}-scratch`]);
    expect(res.freedBytes).toBe(200);
    expect(gitCalls).toContainEqual(['worktree', 'prune']);
    expect(gitCalls).toContainEqual(['branch', '-D', 'feat/x']);
  });
  it('deletes nothing and says why when work is uncommitted', async () => {
    const { deps, removed } = make({ status: ' M a.ts', existing: [WT, `${WT}-scratch`] });
    const res = await reapOwner(deps, owner);
    expect(removed).toEqual([]);
    expect(res.kept[0].reason).toBe('1 uncommitted change');
  });
  it('does nothing for an open PR', async () => {
    const { deps, removed } = make({ pr: { state: 'open', headSha: null } });
    expect((await reapOwner(deps, owner)).kept).toEqual([]);
    expect(removed).toEqual([]);
  });
});

describe('orphans', () => {
  it('lists every _wt- folder with a verdict and deletes nothing', async () => {
    const plain = path.join(ROOT, '_wt-plain');
    const { deps, removed } = make({ existing: [WT, path.join(WT, '.git'), plain] });
    const plan = await planOrphans(deps, () => ['api', '_wt-x-api', '_wt-plain'], new Set());
    expect(plan.map((p) => [path.basename(p.path), p.verdict])).toEqual([['_wt-x-api', 'remove'], ['_wt-plain', 'keep']]);
    expect(removed).toEqual([]);
  });
  it('skips folders a run owns', async () => {
    const { deps } = make({ existing: [WT, path.join(WT, '.git')] });
    expect(await planOrphans(deps, () => ['_wt-x-api'], new Set([WT]))).toEqual([]);
  });
  it('re-judges a confirmed folder, so work added since the list was shown is kept', async () => {
    const { deps, removed } = make({ status: ' M new.ts', existing: [WT, path.join(WT, '.git')] });
    const res = await removeConfirmed(deps, [WT]);
    expect(removed).toEqual([]);
    expect(res.kept).toHaveLength(1);
  });
});
