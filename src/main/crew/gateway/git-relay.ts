/**
 * Git's network half for a run, against a mirror the run can read and never write. A push arrives as a
 * bundle in the run's drop folder; the gateway never reads the clone, and no token reaches the sandbox.
 */
import { randomUUID } from 'crypto';
import { posix } from 'path';
import type Database from 'better-sqlite3';
import { inScope, type RepoScope } from './argv';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitDeps {
  /** Trusted git. A token reaches git through a credential helper, never through argv. */
  exec(args: string[], opts?: { token?: string }): Promise<GitResult>;
  mirror(hireId: string, repo: string): string;
  clonesRoot(hireId: string): string;
  /** The real path of a gateway-owned directory, or null when it does not exist. */
  resolve(p: string): Promise<string | null>;
  /** Moves a bundle out of the hire's drop folder into a private copy; the drop file is gone whatever the answer. */
  takeBundle(hireId: string, name: string): Promise<HeldBundle | { refused: string }>;
}

export interface HeldBundle {
  path: string;
  release(): Promise<void>;
}

export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const BUNDLE_NAME = /^[0-9a-f]{32}\.bundle$/;
export const BUNDLE_TOO_BIG = `A push can carry at most ${MAX_BUNDLE_BYTES / 1024 / 1024} MB.`;
export const NO_BUNDLE = 'The push left no bundle for the gateway; push with the git Crew puts on PATH.';

/** The git a run's shim hands every local verb to, and builds a push's bundle with. */
export const RUN_GIT = '/usr/bin/git';
export const PROTECTED_BRANCHES = ['development', 'production', 'main'];
export const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor='];
/** Each push takes its own ref under here, so two runs pushing at once never send each other's commits. */
export const OUTGOING = 'refs/crew/push';

const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!.*\/$)(?!.*@\{)[A-Za-z0-9._/-]{1,200}$/;
const PUSH_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--force-with-lease', '--no-verify']);

export type PushPlan = { kind: 'push'; src: string; dst: string; lease: boolean } | { kind: 'refused'; why: string };

const refused = (why: string): PushPlan => ({ kind: 'refused', why });

/** `git push origin <branch>` or `<src>:<dst>`, with -u and --force-with-lease; nothing that deletes, tags or forces. */
export function planPush(args: string[]): PushPlan {
  const flags = args.filter((a) => a.startsWith('-'));
  const bad = flags.find((f) => !PUSH_FLAGS.has(f));
  if (bad !== undefined) {
    if (['-f', '--force', '-d', '--delete', '--tags', '--all', '--mirror', '--follow-tags', '--prune'].includes(bad.split('=')[0])) return refused(`git push ${bad} is not something a hire does.`);
    return refused('git push takes -u, --force-with-lease and one branch: git push origin <branch>.');
  }
  const [remote, spec, ...extra] = args.filter((a) => !a.startsWith('-'));
  if (remote !== 'origin' || spec === undefined || extra.length > 0) return refused('Push one branch: git push origin <branch>.');
  if (spec.startsWith('+')) return refused('A + refspec forces; use --force-with-lease on a branch this hire created.');
  const cut = spec.indexOf(':');
  const src = cut < 0 ? spec : spec.slice(0, cut);
  let dst = cut < 0 ? spec : spec.slice(cut + 1);
  if (src === '') return refused('Hires never delete a branch.');
  if (dst.startsWith('refs/heads/')) dst = dst.slice('refs/heads/'.length);
  if (dst.startsWith('refs/')) return refused('Hires push branches only, never tags or other refs.');
  if (dst.toUpperCase() === 'HEAD') return refused('Name the branch to push to: git push origin HEAD:<branch>.');
  if (!BRANCH.test(dst) || !(src === 'HEAD' || BRANCH.test(src))) return refused('Name the branch plainly: letters, digits, . _ / and -.');
  return { kind: 'push', src, dst, lease: flags.includes('--force-with-lease') };
}

const under = (p: string, root: string): boolean => p.startsWith(root.endsWith('/') ? root : `${root}/`);

/** The org repo a clone stands for, read from the folder's name two levels under the hire's clones; the folder itself is never opened. */
export async function cloneRepo(deps: GitDeps, hireId: string, cwd: string, clonesRoot?: string): Promise<{ repo: string } | null> {
  const root = await deps.resolve(clonesRoot ?? deps.clonesRoot(hireId));
  if (!root || !posix.isAbsolute(cwd) || cwd.split('/').some((s) => s === '..' || s === '.') || !under(cwd, root)) return null;
  const [owner, name] = cwd.slice(root.length).split('/').filter(Boolean);
  if (!owner || !name) return null;
  return { repo: `${owner}/${name}`.toLowerCase() };
}

export const githubUrl = (repo: string): string => `https://github.com/${repo}.git`;

export interface BranchOwners {
  owns(hireId: string, repo: string, branch: string): boolean;
  record(hireId: string, repo: string, branch: string): void;
}

export function branchOwners(db: Database.Database): BranchOwners {
  return {
    owns: (hireId, repo, branch) => !!db.prepare(`SELECT 1 FROM crew_hire_branch WHERE hire_id = ? AND repo = ? AND branch = ?`).get(hireId, repo, branch),
    record: (hireId, repo, branch) => {
      db.prepare(`INSERT OR IGNORE INTO crew_hire_branch (hire_id, repo, branch) VALUES (?, ?, ?)`).run(hireId, repo, branch);
    },
  };
}

const git = (deps: GitDeps, args: string[], token?: string) => deps.exec([...SAFE_GIT, ...args], token === undefined ? undefined : { token });
const inMirror = (deps: GitDeps, mirror: string, args: string[], token?: string) => git(deps, ['-c', `safe.directory=${mirror}`, '-C', mirror, ...args], token);

/** A fresh copy of the repo's branches in the hire's mirror, cloning it on first use. */
export async function refreshMirror(deps: GitDeps, hireId: string, repo: string, token: string): Promise<GitResult> {
  const mirror = deps.mirror(hireId, repo);
  const exists = await inMirror(deps, mirror, ['rev-parse', '--is-bare-repository']);
  if (exists.code !== 0 || exists.stdout.trim() !== 'true') return git(deps, ['clone', '--bare', '--quiet', githubUrl(repo), mirror], token);
  const fetched = await inMirror(deps, mirror, ['fetch', '--quiet', '--prune', githubUrl(repo), '+refs/heads/*:refs/heads/*'], token);
  return fetched.code === 0 ? followHead(deps, mirror, repo, token, fetched) : fetched;
}

const REMOTE_HEAD = /^ref: refs\/heads\/(\S+)\tHEAD$/m;

/** Moves the mirror's HEAD to GitHub's default branch; a repo with no branches keeps the one it has. */
async function followHead(deps: GitDeps, mirror: string, repo: string, token: string, fetched: GitResult): Promise<GitResult> {
  const remote = await git(deps, ['ls-remote', '--symref', githubUrl(repo), 'HEAD'], token);
  if (remote.code !== 0) return remote;
  const head = REMOTE_HEAD.exec(remote.stdout)?.[1];
  return head ? inMirror(deps, mirror, ['symbolic-ref', 'HEAD', `refs/heads/${head}`]) : fetched;
}

export async function branchSha(deps: GitDeps, mirror: string, branch: string): Promise<string | null> {
  const r = await inMirror(deps, mirror, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function defaultBranch(deps: GitDeps, mirror: string): Promise<string | null> {
  const r = await inMirror(deps, mirror, ['symbolic-ref', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Why a push to `dst` is refused, or null. Protected names are compared case-blind, as GitHub's UI shows them. */
export function pushRefusal(plan: { dst: string; lease: boolean }, existing: string | null, deflt: string | null, owned: boolean): string | null {
  const name = plan.dst.toLowerCase();
  if (PROTECTED_BRANCHES.includes(name) || (deflt !== null && deflt.toLowerCase() === name)) return `Hires never push to ${plan.dst}; push a branch and open a PR.`;
  if (existing !== null && !owned) return `Only a branch this hire created can be pushed to, and ${plan.dst} is not one; push a new branch.`;
  return null;
}

export interface PushContext {
  hireId: string;
  scope: RepoScope;
  cwd: string;
  args: string[];
  /** The file name the run's git gave its bundle in the drop folder. */
  bundle?: string;
  token(repo: string): Promise<string | null>;
  /** A write token, or what to tell the hire instead. */
  writeToken(repo: string): Promise<string | { why: string }>;
  /** Every pushed branch must start with this, such as `crew/ann/`. */
  branchPrefix?: string;
  /** A build's own clones folder, in place of the hire's. */
  clonesRoot?: string;
}

export type PushOutcome = GitResult & { repo?: string; branch?: string; refusedWhy?: string };

const fail = (why: string, repo?: string, branch?: string): PushOutcome => ({ code: 1, stdout: '', stderr: `${why}\n`, refusedWhy: why, repo, branch });

/** The one ref a push's bundle must carry: the branch named, or HEAD. */
export const bundleRef = (src: string): string => (src === 'HEAD' ? 'HEAD' : `refs/heads/${src}`);

export async function push(deps: GitDeps, owners: BranchOwners, ctx: PushContext): Promise<PushOutcome> {
  const held = ctx.bundle !== undefined && BUNDLE_NAME.test(ctx.bundle) ? await deps.takeBundle(ctx.hireId, ctx.bundle) : null;
  if (held && 'path' in held) {
    try {
      return await pushBundle(deps, owners, ctx, held.path);
    } finally {
      await held.release();
    }
  }
  const plan = planPush(ctx.args);
  return fail(plan.kind === 'refused' ? plan.why : (held?.refused ?? NO_BUNDLE));
}

/** The name part of a hire's prefix follows renames and the id after it does not, so a branch from before a rename is still the hire's. */
export function underPrefix(prefix: string, dst: string): boolean {
  if (dst.startsWith(prefix)) return true;
  const id = /^crew\/(?:[a-z0-9-]*-)?([a-z0-9]+)\/$/.exec(prefix)?.[1];
  return id !== undefined && new RegExp(`^crew/(?:[a-z0-9-]*-)?${id}/`).test(dst);
}

async function pushBundle(deps: GitDeps, owners: BranchOwners, ctx: PushContext, bundle: string): Promise<PushOutcome> {
  const plan = planPush(ctx.args);
  if (plan.kind === 'refused') return fail(plan.why);
  const clone = await cloneRepo(deps, ctx.hireId, ctx.cwd, ctx.clonesRoot);
  if (!clone) return fail('Push from inside a clone made with gh repo clone.');
  const { repo } = clone;
  if (!inScope(ctx.scope, repo)) return fail(`${repo} is not one of this hire's repos.`, repo);
  const ownedOutsidePrefix = ctx.clonesRoot === undefined && owners.owns(ctx.hireId, repo, plan.dst);
  if (ctx.branchPrefix && !underPrefix(ctx.branchPrefix, plan.dst) && !ownedOutsidePrefix) return fail(`Push a branch named ${ctx.branchPrefix}<issue>-<slug>.`, repo, plan.dst);
  const read = await ctx.token(repo);
  if (!read) return fail(`No GitHub read access for ${repo} right now.`, repo, plan.dst);
  const mirror = deps.mirror(ctx.hireId, repo);
  const fresh = await refreshMirror(deps, ctx.hireId, repo, read);
  if (fresh.code !== 0) return fail(`Could not fetch ${repo} from GitHub.`, repo, plan.dst);
  const existing = await branchSha(deps, mirror, plan.dst);
  const why = pushRefusal(plan, existing, await defaultBranch(deps, mirror), owners.owns(ctx.hireId, repo, plan.dst));
  if (why) return fail(why, repo, plan.dst);
  const ref = bundleRef(plan.src);
  const heads = await inMirror(deps, mirror, ['bundle', 'list-heads', bundle]);
  const listed = heads.code === 0 ? heads.stdout.split('\n').filter(Boolean) : [];
  if (listed.length !== 1 || listed[0].split(' ')[1] !== ref) return fail(`The push must carry ${ref} and nothing else.`, repo, plan.dst);
  const verified = await inMirror(deps, mirror, ['bundle', 'verify', '--quiet', bundle]);
  if (verified.code !== 0) return fail(`${plan.src} builds on commits ${repo} does not have; git fetch, rebase and push again.`, repo, plan.dst);
  const outgoing = `${OUTGOING}/${randomUUID()}`;
  try {
    return await pushVia(deps, owners, ctx, { ...plan, repo, mirror, existing, bundle, ref, outgoing, read });
  } finally {
    await inMirror(deps, mirror, ['update-ref', '-d', outgoing]);
  }
}

async function pushVia(
  deps: GitDeps,
  owners: BranchOwners,
  ctx: PushContext,
  p: { src: string; dst: string; lease: boolean; repo: string; mirror: string; existing: string | null; bundle: string; ref: string; outgoing: string; read: string },
): Promise<PushOutcome> {
  const { repo, mirror, existing, outgoing, read } = p;
  const taken = await inMirror(deps, mirror, ['fetch', '--quiet', '--no-tags', p.bundle, `+${p.ref}:${outgoing}`]);
  if (taken.code !== 0) return fail(`Could not read ${p.src} from the push.`, repo, p.dst);
  const refused = await contentRefusal(deps, mirror, outgoing);
  if (refused) return fail(refused, repo, p.dst);
  const write = await ctx.writeToken(repo);
  if (typeof write !== 'string') return fail(write.why, repo, p.dst);
  const lease = p.lease && existing !== null ? [`--force-with-lease=refs/heads/${p.dst}:${existing}`] : [];
  const pushed = await inMirror(deps, mirror, ['push', ...lease, githubUrl(repo), `${outgoing}:refs/heads/${p.dst}`], write);
  const scrub = (s: string) => s.split(write).join('***').split(read).join('***');
  if (pushed.code === 0) {
    await inMirror(deps, mirror, ['update-ref', `refs/heads/${p.dst}`, outgoing]);
    if (existing === null) owners.record(ctx.hireId, repo, p.dst);
  }
  return { code: pushed.code, stdout: scrub(pushed.stdout), stderr: scrub(pushed.stderr), repo, branch: p.dst };
}

const GITLINK = '160000';
const guarded = (path: string): boolean => path === '.github' || path.startsWith('.github/') || path === '.gitmodules' || path === 'CODEOWNERS' || path.endsWith('/CODEOWNERS');

/** The new mode and path of each entry in `git log --raw -z` output. */
function rawEntries(fields: string[]): { mode: string; path: string }[] {
  const entries: { mode: string; path: string }[] = [];
  let i = 0;
  while (i < fields.length) {
    const head = fields[i].replace(/^\n+/, '');
    const colons = /^:+/.exec(head)?.[0].length ?? 0;
    if (colons === 0) {
      i += 1;
      continue;
    }
    entries.push({ mode: head.slice(colons).split(' ')[colons], path: fields[i + 1] ?? '' });
    i += 2;
  }
  return entries;
}

/** Why the commits a push adds may not go out: CI config, review owners, submodules, or a new history. Merges are read as combined diffs. */
export async function contentRefusal(deps: GitDeps, mirror: string, outgoing: string): Promise<string | null> {
  const roots = await inMirror(deps, mirror, ['rev-list', '--max-parents=0', outgoing, '--not', '--branches']);
  if (roots.code !== 0) return 'Could not read the commits in the push.';
  if (roots.stdout.trim()) return "A push may not start a new history; build on the repo's branches.";
  const raw = await inMirror(deps, mirror, ['log', '--raw', '--cc', '--no-renames', '-z', '--format=', outgoing, '--not', '--branches']);
  if (raw.code !== 0) return 'Could not read the commits in the push.';
  for (const { mode, path } of rawEntries(raw.stdout.split('\0'))) {
    if (mode === GITLINK) return `A push may not add a submodule (${path}).`;
    if (guarded(path)) return `A push may not change ${path}; CI config, CODEOWNERS and submodules are a person's to change.`;
  }
  return null;
}
