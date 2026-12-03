/**
 * Git's network half for a run, done by the gateway against a mirror the run can read and never write.
 * The run clones and fetches from the mirror locally; a push is fetched from the run's clone into the
 * mirror and pushed from there, so no GitHub token and no git network access ever reach the sandbox.
 */
import { randomUUID } from 'crypto';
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
  /** The real path of a directory the run names, or null when it does not exist. */
  resolve(p: string): Promise<string | null>;
}

export const PROTECTED_BRANCHES = ['development', 'production', 'main'];
export const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', '-c', 'protocol.file.allow=always', '-c', 'safe.directory=*'];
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

/** The org repo a clone stands for: its folder, two levels under the hire's clones. */
export async function cloneRepo(deps: GitDeps, hireId: string, cwd: string): Promise<{ repo: string; dir: string } | null> {
  const root = await deps.resolve(deps.clonesRoot(hireId));
  const real = await deps.resolve(cwd);
  if (!root || !real || !under(real, root)) return null;
  const [owner, name] = real.slice(root.length).split('/').filter(Boolean);
  if (!owner || !name) return null;
  return { repo: `${owner}/${name}`.toLowerCase(), dir: `${root}/${owner}/${name}` };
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

/** A fresh copy of the repo's branches in the hire's mirror, cloning it on first use. */
export async function refreshMirror(deps: GitDeps, hireId: string, repo: string, token: string): Promise<GitResult> {
  const mirror = deps.mirror(hireId, repo);
  const exists = await git(deps, ['-C', mirror, 'rev-parse', '--is-bare-repository']);
  if (exists.code !== 0 || exists.stdout.trim() !== 'true') return git(deps, ['clone', '--bare', '--quiet', githubUrl(repo), mirror], token);
  return git(deps, ['-C', mirror, 'fetch', '--quiet', '--prune', githubUrl(repo), '+refs/heads/*:refs/heads/*'], token);
}

export async function branchSha(deps: GitDeps, mirror: string, branch: string): Promise<string | null> {
  const r = await git(deps, ['-C', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function defaultBranch(deps: GitDeps, mirror: string): Promise<string | null> {
  const r = await git(deps, ['-C', mirror, 'symbolic-ref', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Why a push to `dst` is refused, or null. Protected names are compared case-blind, as GitHub's UI shows them. */
export function pushRefusal(plan: { dst: string; lease: boolean }, existing: string | null, deflt: string | null, owned: boolean): string | null {
  const name = plan.dst.toLowerCase();
  if (PROTECTED_BRANCHES.includes(name) || (deflt !== null && deflt.toLowerCase() === name)) return `Hires never push to ${plan.dst}; push a branch and open a PR.`;
  if (plan.lease && existing !== null && !owned) return `Only a branch this hire created can be force-pushed, and ${plan.dst} is not one.`;
  return null;
}

export interface PushContext {
  hireId: string;
  scope: RepoScope;
  cwd: string;
  args: string[];
  token(repo: string, access: 'read' | 'write'): Promise<string | null>;
}

export type PushOutcome = GitResult & { repo?: string; branch?: string; refusedWhy?: string };

const fail = (why: string, repo?: string, branch?: string): PushOutcome => ({ code: 1, stdout: '', stderr: `${why}\n`, refusedWhy: why, repo, branch });

/** A clone the gateway may fetch from: its own .git directory, with no gitfile, symlink, commondir or alternates leading elsewhere. */
export async function plainClone(deps: GitDeps, dir: string): Promise<boolean> {
  const gitDir = `${dir}/.git`;
  const named = await git(deps, ['-C', dir, 'rev-parse', '--absolute-git-dir']);
  if (named.code !== 0 || named.stdout.trim() !== gitDir) return false;
  if ((await deps.resolve(gitDir)) !== gitDir || (await deps.resolve(`${gitDir}/objects`)) !== `${gitDir}/objects`) return false;
  for (const elsewhere of ['commondir', 'objects/info/alternates']) if ((await deps.resolve(`${gitDir}/${elsewhere}`)) !== null) return false;
  return true;
}

export async function push(deps: GitDeps, owners: BranchOwners, ctx: PushContext): Promise<PushOutcome> {
  const plan = planPush(ctx.args);
  if (plan.kind === 'refused') return fail(plan.why);
  const clone = await cloneRepo(deps, ctx.hireId, ctx.cwd);
  if (!clone) return fail('Push from inside a clone made with gh repo clone.');
  const { repo } = clone;
  if (!inScope(ctx.scope, repo)) return fail(`${repo} is not one of this hire's repos.`, repo);
  const read = await ctx.token(repo, 'read');
  if (!read) return fail(`No GitHub read access for ${repo} right now.`, repo, plan.dst);
  const mirror = deps.mirror(ctx.hireId, repo);
  const fresh = await refreshMirror(deps, ctx.hireId, repo, read);
  if (fresh.code !== 0) return fail(`Could not fetch ${repo} from GitHub.`, repo, plan.dst);
  const existing = await branchSha(deps, mirror, plan.dst);
  const why = pushRefusal(plan, existing, await defaultBranch(deps, mirror), owners.owns(ctx.hireId, repo, plan.dst));
  if (why) return fail(why, repo, plan.dst);
  if (!(await plainClone(deps, clone.dir))) return fail('Push from a plain clone made with gh repo clone: its .git cannot point elsewhere.', repo, plan.dst);
  const outgoing = `${OUTGOING}/${randomUUID()}`;
  try {
    return await pushVia(deps, owners, ctx, { ...plan, repo, mirror, existing, clone: clone.dir, outgoing, read });
  } finally {
    await git(deps, ['-C', mirror, 'update-ref', '-d', outgoing]);
  }
}

async function pushVia(
  deps: GitDeps,
  owners: BranchOwners,
  ctx: PushContext,
  p: { src: string; dst: string; lease: boolean; repo: string; mirror: string; existing: string | null; clone: string; outgoing: string; read: string },
): Promise<PushOutcome> {
  const { repo, mirror, existing, outgoing, read } = p;
  const taken = await git(deps, ['-C', mirror, 'fetch', '--quiet', '--no-tags', `file://${p.clone}`, `+${p.src}:${outgoing}`]);
  if (taken.code !== 0) return fail(`Could not read ${p.src} from the clone.`, repo, p.dst);
  const write = await ctx.token(repo, 'write');
  if (!write) return fail(`No GitHub write access for ${repo} right now.`, repo, p.dst);
  const lease = p.lease && existing !== null ? [`--force-with-lease=refs/heads/${p.dst}:${existing}`] : [];
  const pushed = await git(deps, ['-C', mirror, 'push', ...lease, githubUrl(repo), `${outgoing}:refs/heads/${p.dst}`], write);
  const scrub = (s: string) => s.split(write).join('***').split(read).join('***');
  if (pushed.code === 0) {
    await git(deps, ['-C', mirror, 'update-ref', `refs/heads/${p.dst}`, outgoing]);
    if (existing === null) owners.record(ctx.hireId, repo, p.dst);
  }
  return { code: pushed.code, stdout: scrub(pushed.stdout), stderr: scrub(pushed.stderr), repo, branch: p.dst };
}
