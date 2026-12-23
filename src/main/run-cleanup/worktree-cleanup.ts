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
}

export interface CleanupDeps {
  git(cwd: string, argv: readonly string[]): Promise<CommandResult>;
  exists(p: string): boolean;
  removeTree(p: string): Promise<void>;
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

/** Decide one worktree: clean, fully pushed, and (PR resolved or none) → remove. */
export async function judgeWorktree(deps: CleanupDeps, t: OwnerTarget): Promise<Judged> {
  const keep = (reason: string, pr: PrLookup = { state: 'unknown', headSha: null }): Judged => ({ verdict: 'keep', reason, pr });
  const wt = t.worktree;
  if (!isManagedWorktreePath(deps.bodhiRoot, wt)) return keep('outside the workspace root or not a _wt- folder');

  const current = await currentBranch(deps, wt);
  const branch = current ?? t.branch;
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

/** Remove a verified worktree, its scratch folder and its local branch. */
export async function removeWorktree(deps: CleanupDeps, t: OwnerTarget): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  const mainRepo = deps.exists(t.worktree) ? await mainRepoOf(deps, t.worktree) : null;
  const branch = (deps.exists(t.worktree) ? await currentBranch(deps, t.worktree) : null) ?? t.branch;
  for (const p of [t.worktree, t.scratch]) {
    if (!p || !deps.exists(p)) continue;
    if (!isManagedWorktreePath(deps.bodhiRoot, p)) continue;
    bytes += await deps.sizeOf(p);
    await deps.removeTree(p);
    removed.push(p);
  }
  if (mainRepo) {
    await deps.git(mainRepo, ['worktree', 'prune']);
    // -D: a squash-merged branch is never "fully merged" to git; the verdict already proved it pushed.
    if (branch) await deps.git(mainRepo, ['branch', '-D', branch]);
  }
  return { removed, bytes };
}

/** A run owner's PR resolved: reap it, or say why it stays. */
export async function reapOwner(deps: CleanupDeps, t: OwnerTarget): Promise<ReapResult> {
  const result: ReapResult = { removed: [], kept: [], freedBytes: 0 };
  const present = [t.worktree, t.scratch].filter((p): p is string => !!p && deps.exists(p));
  if (present.length === 0) return result;
  if (!deps.exists(t.worktree)) {
    // Worktree already gone: only the scratch folder is left, and the PR's state decides nothing more.
    const pr = await deps.lookupPr(t.prUrl ? slugFrom(t.prUrl) : null, t.branch, t.prNumber);
    if (pr.state === 'open' || pr.state === 'unknown') return result;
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

/** Remove folders a person confirmed, re-judging each first so a stale list cannot delete new work. */
export async function removeConfirmed(deps: CleanupDeps, paths: readonly string[]): Promise<ReapResult> {
  const result: ReapResult = { removed: [], kept: [], freedBytes: 0 };
  for (const p of paths) {
    if (!isManagedWorktreePath(deps.bodhiRoot, p) || !deps.exists(p)) continue;
    const judged = await judgeWorktree(deps, { worktree: p, scratch: null, branch: '', prNumber: null, prUrl: null });
    if (judged.verdict === 'keep') {
      result.kept.push({ path: p, verdict: 'keep', reason: judged.reason, bytes: 0 });
      continue;
    }
    const out = await removeWorktree(deps, { worktree: p, scratch: `${p}-scratch`, branch: '', prNumber: null, prUrl: null });
    result.removed.push(...out.removed);
    result.freedBytes += out.bytes;
  }
  return result;
}
