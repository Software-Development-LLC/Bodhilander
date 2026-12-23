/**
 * Reaping run worktrees (#483).
 *
 * Two entry points share one verdict:
 *  - `reapOwner`: a run owner's PR merged or closed; remove its worktree,
 *    scratch folder and local branch.
 *  - `planOrphans` / `removeVerdicts`: worktrees cut outside the app are listed
 *    with a verdict; nothing is deleted until a person confirms the list.
 *
 * The verdict (`judgeWorktree`) keeps anything with uncommitted changes or
 * unpushed commits. Known build output (`.scannerwork/`) does not count as
 * uncommitted work. All I/O is injected so the policy is a value a test asserts
 * on. Deletion goes through `removeTree`, which deletes links as links.
 */
import * as path from 'path';
import type { CommandResult } from '../run-engine/reconcile';
import type { CleanupVerdict } from '../../shared/cleanup-types';
import { isInside } from './fs-safe';

export type PrState = 'open' | 'closed' | 'merged' | 'none' | 'unknown';

export interface PrLookup {
  state: PrState;
  /** The PR's head commit, so a squash-merged branch's local commits can be proven pushed. */
  headSha: string | null;
  /**
   * Found by branch name alone (the owner has no PR number). A branch name is reused, so such a PR may
   * belong to an older use of it: only trusted when the checked-out commit sits inside its head.
   */
  viaBranch?: boolean;
}

/** How a run's rows hold a folder: a live run can still use it; a finished one only names it. */
export type RunOwnership = 'live' | 'finished' | 'none';

export interface CleanupDeps {
  git(cwd: string, argv: readonly string[]): Promise<CommandResult>;
  exists(p: string): boolean;
  removeTree(p: string): Promise<void>;
  /** Move a folder aside to a name in the same directory; throws when it cannot (in use, permissions). */
  rename(from: string, to: string): Promise<void>;
  /** A small text file's contents, or null when it cannot be read. */
  readText(p: string): string | null;
  /** Fresh from the database each call: does any run hold this path, and can it still use it? */
  runOwnership(p: string): RunOwnership;
  sizeOf(p: string): Promise<number>;
  /** Newest top-level mtime in a worktree, ms; 0 when unknown. */
  lastTouched(p: string): Promise<number>;
  /** `owner/name` + branch or PR number → the PR's state. */
  lookupPr(slug: string | null, branch: string, prNumber: number | null): Promise<PrLookup>;
  now(): number;
  bodhiRoot: string;
  /** Untracked top-level names that never count as uncommitted work. */
  buildOutput: readonly string[];
  /** Worktrees touched more recently than this are kept when no PR has resolved. */
  recentMs: number;
  log(line: string): void;
}

export interface OwnerTarget {
  worktree: string;
  scratch: string | null;
  branch: string;
  /** The branch the run cut from; never deleted. */
  base?: string;
  prNumber: number | null;
  prUrl: string | null;
}

export interface ReapResult {
  removed: string[];
  kept: CleanupVerdict[];
  freedBytes: number;
}

/** Only `_wt-*` folders directly inside the workspace root are ever ours to delete. */
export function isManagedWorktreePath(bodhiRoot: string, p: string): boolean {
  return (
    isInside(bodhiRoot, p) &&
    path.resolve(path.dirname(p)) === path.resolve(bodhiRoot) &&
    path.basename(p).startsWith('_wt-')
  );
}

/** `owner/name` from a PR URL or a remote URL, or null. */
export function slugFrom(url: string): string | null {
  const trimmed = url.trim();
  const pr = prSlug(trimmed);
  if (pr) return pr;
  // A remote: the last two segments, split on '/' (https, ssh://) or ':' (scp style).
  const noGit = trimmed.endsWith('.git') ? trimmed.slice(0, -4) : trimmed;
  const slash = noGit.lastIndexOf('/');
  if (slash < 0) return null;
  const name = noGit.slice(slash + 1);
  const head = noGit.slice(0, slash);
  const sep = Math.max(head.lastIndexOf('/'), head.lastIndexOf(':'));
  const owner = head.slice(sep + 1);
  return sep >= 0 && owner && name ? `${owner}/${name}` : null;
}

/** `owner/name` from `https://host/owner/name/pull/<n>`, or null for anything else. */
function prSlug(url: string): string | null {
  if (!url.startsWith('http://') && !url.startsWith('https://')) return null;
  const [, , host, owner, name, kind, num] = url.split('/');
  if (!host || !owner || !name || kind !== 'pull' || !num || !/^\d/.test(num)) return null;
  return `${owner}/${name}`;
}

/** `s` without any trailing `/` or `\` characters. */
function trimTrailingSeparators(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === '/' || s[end - 1] === '\\')) end--;
  return s.slice(0, end);
}

/** Git quotes a path with special characters; drop the quotes it wraps around the name. */
function unquote(s: string): string {
  const start = s.startsWith('"') ? 1 : 0;
  const end = s.length > start && s.endsWith('"') ? s.length - 1 : s.length;
  return s.slice(start, end);
}

/** Porcelain lines that are real work: build output (untracked, listed names) is dropped. */
export function dirtyLines(porcelain: string, buildOutput: readonly string[]): string[] {
  const ignored = new Set(buildOutput.map(trimTrailingSeparators));
  return porcelain
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .filter((l) => {
      if (!l.startsWith('?? ')) return true;
      const name = trimTrailingSeparators(unquote(l.slice(3)));
      return !ignored.has(name);
    });
}

/** The main clone a worktree belongs to, from its git common dir; null if it cannot be found. */
async function mainRepoOf(deps: CleanupDeps, worktree: string): Promise<string | null> {
  const res = await deps.git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const common = res.stdout.trim();
  if (res.code !== 0 || !common) return null;
  return path.basename(common) === '.git' ? path.dirname(common) : common;
}

async function currentBranch(deps: CleanupDeps, worktree: string): Promise<string | null> {
  const res = await deps.git(worktree, ['branch', '--show-current']);
  const b = res.stdout.trim();
  return res.code === 0 && b ? b : null;
}

export interface Judged {
  verdict: 'remove' | 'keep';
  reason: string | null;
  pr: PrLookup;
}

/** Why local commits are not safe to drop, or null when every one is on a remote or inside the PR's head. */
async function unpushedReason(deps: CleanupDeps, wt: string, pr: PrLookup): Promise<string | null> {
  const ahead = await deps.git(wt, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
  if (ahead.code !== 0) return 'could not count unpushed commits';
  const count = ahead.stdout.trim();
  if (Number(count) === 0) return null;
  // A squash-merged branch's remote ref is gone; its commits are safe when they sit inside the PR's head.
  if (pr.headSha) {
    const has = await deps.git(wt, ['cat-file', '-e', `${pr.headSha}^{commit}`]);
    const anc = has.code === 0 ? await deps.git(wt, ['merge-base', '--is-ancestor', 'HEAD', pr.headSha]) : null;
    if (anc !== null && anc.code === 0) return null;
  }
  return `${count} unpushed commit(s)`;
}

/** True when the checked-out commit is the PR's head or inside it, so that PR is the one this work belongs to. */
async function prCoversHead(deps: CleanupDeps, wt: string, pr: PrLookup): Promise<boolean> {
  if (!pr.headSha) return false;
  const has = await deps.git(wt, ['cat-file', '-e', `${pr.headSha}^{commit}`]);
  if (has.code !== 0) return false;
  const anc = await deps.git(wt, ['merge-base', '--is-ancestor', 'HEAD', pr.headSha]);
  return anc.code === 0;
}

/** Decide one worktree: clean, fully pushed, and (PR resolved or none) → remove. */
export async function judgeWorktree(deps: CleanupDeps, t: OwnerTarget): Promise<Judged> {
  const keep = (reason: string, pr: PrLookup = { state: 'unknown', headSha: null }): Judged => ({ verdict: 'keep', reason, pr });
  const wt = t.worktree;
  if (!isManagedWorktreePath(deps.bodhiRoot, wt)) return keep('outside the workspace root or not a _wt- folder');

  // A run may hold the folder without an owner row yet (it is still preparing), or a newer run may share it.
  if (deps.runOwnership(wt) === 'live') return keep('a live run uses this folder');
  const current = await currentBranch(deps, wt);
  // Detached HEAD or a rebase in progress: the branch name we hold is not what HEAD proved pushed.
  if (!current) return keep('no branch is checked out (detached HEAD, or a rebase in progress)');
  const branch = current;
  // A `_wt-*` folder can be reused by a later run on another branch: the owner's PR number and URL then
  // describe the old branch, so judge the branch that is checked out now.
  const reused = !!current && !!t.branch && current !== t.branch;
  const prNumber = reused ? null : t.prNumber;
  const prUrl = reused ? null : t.prUrl;
  const origin = await deps.git(wt, ['remote', 'get-url', 'origin']);
  const slug = (prUrl ? slugFrom(prUrl) : null) ?? (origin.code === 0 ? slugFrom(origin.stdout) : null);
  const pr = await deps.lookupPr(slug, branch, prNumber);

  if (pr.state === 'open') return keep('its PR is still open', pr);
  if (pr.state === 'unknown') return keep("could not read the PR's state", pr);
  if (pr.viaBranch && (pr.state === 'merged' || pr.state === 'closed') && !(await prCoversHead(deps, wt, pr))) {
    return keep('the branch has commits its last PR does not contain (the name was reused)', pr);
  }

  const status = await deps.git(wt, ['status', '--porcelain']);
  if (status.code !== 0) return keep('git status failed here', pr);
  const dirty = dirtyLines(status.stdout, deps.buildOutput);
  if (dirty.length > 0) return keep(`${dirty.length} uncommitted change${dirty.length === 1 ? '' : 's'}`, pr);

  const unpushed = await unpushedReason(deps, wt, pr);
  if (unpushed) return keep(unpushed, pr);

  if (pr.state === 'none' && deps.now() - (await deps.lastTouched(wt)) < deps.recentMs) {
    return keep('touched recently and no PR yet', pr);
  }
  return { verdict: 'remove', reason: null, pr };
}

const NEVER_DELETE_BRANCHES: ReadonlySet<string> = new Set(['main', 'master', 'development', 'develop', 'trunk']);

/** A base or default branch is never deleted, even when an orphan worktree has it checked out. */
async function isProtectedBranch(deps: CleanupDeps, mainRepo: string, branch: string, base: string | undefined): Promise<boolean> {
  if (NEVER_DELETE_BRANCHES.has(branch) || (base && branch === base)) return true;
  const head = await deps.git(mainRepo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return head.code === 0 && head.stdout.trim().replace(/^origin\//, '') === branch;
}

/** Prefix of a folder being deleted. It is not `_wt-`, so no pass mistakes it for a worktree or an orphan. */
export const TRASH_PREFIX = '.trash-';
const TRASH_NAME = /^\.trash-.+-\d+$/;

/**
 * A pass that died between the rename and `git worktree prune` leaves git listing a worktree whose folder
 * is gone, which makes the next `git worktree add` at that path refuse. The moved folder's `.git` file
 * names its main repo; prune there. (The branch is left: a newer run may be using the name by now.)
 */
async function forgetMovedWorktree(deps: CleanupDeps, trash: string): Promise<void> {
  const dotGit = deps.readText(path.join(trash, '.git'));
  if (!dotGit?.startsWith('gitdir:')) return;
  // Relative when git was told to use relative paths: it is relative to the folder holding the `.git` file.
  const common = path.dirname(path.dirname(path.resolve(trash, dotGit.slice('gitdir:'.length).trim()))); // <main>/.git
  if (path.basename(common) !== '.git') return;
  await deps.git(path.dirname(common), ['worktree', 'prune']);
}

function trashPathFor(deps: CleanupDeps, p: string): string {
  return path.join(deps.bodhiRoot, `${TRASH_PREFIX}${path.basename(p)}-${deps.now()}`);
}

/** Move each folder that is ours, present and not held by a live run to a `.trash-` name; says what moved. */
async function moveAside(deps: CleanupDeps, folders: readonly (string | null)[]): Promise<{ from: string; trash: string; bytes: number }[]> {
  const moved: { from: string; trash: string; bytes: number }[] = [];
  for (const p of folders) {
    if (!p || !deps.exists(p) || !isManagedWorktreePath(deps.bodhiRoot, p)) continue;
    const bytes = await deps.sizeOf(p);
    // The size of a worktree takes a while to read; ask once more, right before the move.
    if (deps.runOwnership(p) === 'live') {
      deps.log(`kept ${p}: a live run holds it`);
      continue;
    }
    const trash = trashPathFor(deps, p);
    try {
      await deps.rename(p, trash);
      moved.push({ from: p, trash, bytes });
    } catch (err) {
      deps.log(`kept ${p}: could not move it aside (${(err as Error).message})`);
    }
  }
  return moved;
}

/**
 * Remove a verified worktree, its scratch folder and its local branch.
 *
 * Each folder is renamed to a `.trash-` name first (atomic, same directory), and git forgets the worktree
 * and the branch is dropped while that rename is the only thing done. Only then is the trashed copy
 * deleted. A quit or crash partway through deleting leaves a `.trash-` folder that `sweepTrash` finishes
 * on the next pass, never a half-deleted worktree that git still lists. A folder that cannot be renamed
 * (in use, permissions) is left whole.
 */
export async function removeWorktree(deps: CleanupDeps, t: OwnerTarget): Promise<{ removed: string[]; bytes: number }> {
  const hadWorktree = deps.exists(t.worktree);
  const mainRepo = hadWorktree ? await mainRepoOf(deps, t.worktree) : null;
  // The checked-out branch only: a worktree with none (detached, mid-rebase) is judged 'keep' and never gets here.
  const branch = hadWorktree ? await currentBranch(deps, t.worktree) : null;
  const moved = await moveAside(deps, [t.worktree, t.scratch]);
  const removed = moved.map((m) => m.from);
  const bytes = moved.reduce((sum, m) => sum + m.bytes, 0);
  if (mainRepo && removed.includes(t.worktree)) {
    await deps.git(mainRepo, ['worktree', 'prune']);
    // -D: a squash-merged branch is never "fully merged" to git; the verdict already proved it pushed.
    if (branch && !(await isProtectedBranch(deps, mainRepo, branch, t.base))) await deps.git(mainRepo, ['branch', '-D', branch]);
  }
  for (const { trash } of moved) {
    try {
      await deps.removeTree(trash);
    } catch (err) {
      deps.log(`${trash} is only partly deleted (${(err as Error).message}); the next pass finishes it`);
    }
  }
  return { removed, bytes };
}

/** Finish deleting `.trash-` folders an earlier pass (or a quit) left partway. Returns bytes freed. */
export async function sweepTrash(deps: CleanupDeps, names: readonly string[]): Promise<number> {
  let freed = 0;
  for (const name of names) {
    // Our own names only: `.trash-<folder>-<ms timestamp>`.
    if (!TRASH_NAME.test(name)) continue;
    const p = path.join(deps.bodhiRoot, name);
    if (!isInside(deps.bodhiRoot, p) || path.resolve(path.dirname(p)) !== path.resolve(deps.bodhiRoot)) continue;
    try {
      freed += await deps.sizeOf(p);
      await forgetMovedWorktree(deps, p);
      await deps.removeTree(p);
    } catch (err) {
      deps.log(`could not finish deleting ${p}: ${(err as Error).message}`);
    }
  }
  return freed;
}

/** True when a live run can still use the owner's worktree or scratch folder. */
function heldByLiveRun(deps: CleanupDeps, t: OwnerTarget): boolean {
  return [t.worktree, t.scratch].some((p) => !!p && deps.runOwnership(p) === 'live');
}

/** A run owner's PR resolved: reap it, or say why it stays. */
export async function reapOwner(deps: CleanupDeps, t: OwnerTarget): Promise<ReapResult> {
  const result: ReapResult = { removed: [], kept: [], freedBytes: 0 };
  const present = [t.worktree, t.scratch].filter((p): p is string => !!p && deps.exists(p));
  if (present.length === 0) return result;
  // A newer live run may have resumed this very folder (names are per initiative and repo): not ours to reap.
  if (heldByLiveRun(deps, t)) return result;
  if (!deps.exists(t.worktree)) {
    // Worktree already gone: only the scratch folder is left, and the PR's state decides nothing more.
    const pr = await deps.lookupPr(t.prUrl ? slugFrom(t.prUrl) : null, t.branch, t.prNumber);
    if (pr.state === 'open' || pr.state === 'unknown') return result;
    if (heldByLiveRun(deps, t)) return result;
    const out = await removeWorktree(deps, t);
    return { removed: out.removed, kept: [], freedBytes: out.bytes };
  }
  const judged = await judgeWorktree(deps, t);
  if (judged.verdict === 'keep') {
    // An open or unreadable PR is not news; the reasons that need a person are.
    if (judged.pr.state !== 'open' && judged.pr.state !== 'unknown') {
      result.kept.push({ path: t.worktree, verdict: 'keep', reason: judged.reason, bytes: 0 });
    }
    return result;
  }
  // The verdict took network and git calls; a run may have taken the folder meanwhile.
  if (heldByLiveRun(deps, t)) return result;
  const out = await removeWorktree(deps, t);
  deps.log(`reaped ${t.worktree} (${out.bytes} bytes)`);
  return { removed: out.removed, kept: [], freedBytes: out.bytes };
}

/** Every `_wt-*` folder in the workspace root with a verdict; deletes nothing. */
export async function planOrphans(
  deps: CleanupDeps,
  listDir: (root: string) => string[],
  knownPaths: ReadonlySet<string>,
): Promise<CleanupVerdict[]> {
  const out: CleanupVerdict[] = [];
  for (const name of listDir(deps.bodhiRoot)) {
    if (!name.startsWith('_wt-')) continue;
    const p = path.join(deps.bodhiRoot, name);
    if (knownPaths.has(path.resolve(p))) continue; // owned by a run: the reaper decides
    const bytes = await deps.sizeOf(p);
    // A worktree is a folder with a `.git` file; a scratch sibling or plain folder is not.
    if (!deps.exists(path.join(p, '.git'))) {
      out.push({ path: p, verdict: 'keep', reason: 'a plain folder or scratch dir with no worktree: needs a person to look', bytes });
      continue;
    }
    const judged = await judgeWorktree(deps, { worktree: p, scratch: null, branch: '', prNumber: null, prUrl: null });
    out.push({ path: p, verdict: judged.verdict, reason: judged.reason, bytes });
  }
  return out;
}

/** Any run, live or finished, holds this folder or its scratch sibling. */
function isRunOwned(deps: CleanupDeps, p: string): boolean {
  return deps.runOwnership(p) !== 'none' || deps.runOwnership(`${p}-scratch`) !== 'none';
}

/** Remove folders a person confirmed, re-judging each first so a stale list cannot delete new work. */
export async function removeConfirmed(deps: CleanupDeps, paths: readonly string[]): Promise<ReapResult> {
  const result: ReapResult = { removed: [], kept: [], freedBytes: 0 };
  for (const p of paths) {
    if (!isManagedWorktreePath(deps.bodhiRoot, p) || !deps.exists(p)) continue;
    // An orphan is a folder no run owns. One a run owns now (it resumed into it after the list was built) stays.
    if (isRunOwned(deps, p)) {
      result.kept.push({ path: p, verdict: 'keep', reason: 'a run owns this folder', bytes: 0 });
      continue;
    }
    const judged = await judgeWorktree(deps, { worktree: p, scratch: null, branch: '', prNumber: null, prUrl: null });
    if (judged.verdict === 'keep') {
      result.kept.push({ path: p, verdict: 'keep', reason: judged.reason, bytes: 0 });
      continue;
    }
    if (isRunOwned(deps, p)) {
      result.kept.push({ path: p, verdict: 'keep', reason: 'a run owns this folder', bytes: 0 });
      continue;
    }
    const out = await removeWorktree(deps, { worktree: p, scratch: `${p}-scratch`, branch: '', prNumber: null, prUrl: null });
    result.removed.push(...out.removed);
    result.freedBytes += out.bytes;
  }
  return result;
}
