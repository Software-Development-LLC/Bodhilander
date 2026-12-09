/**
 * The GitHub gateway behind a run's `gh` and `git` shims. gh runs with the owner's own token, so GitHub's
 * permissions decide what a hire may do; the gateway refuses only what gh-policy names, and taints the
 * thread when a read could hold text from a person outside the org.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { Duplex } from 'stream';
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { writeAudit } from '../audit';
import { githubTrust } from '../github-trust';
import { liveSettings } from '../live-settings';
import { GH_WRITE_DETAIL_KEYS, GH_WRITE_DETAIL_MAX, type RoleGithubAccess, type TokenFrame } from '../protocol';
import { tokenMatches } from '../run/sockets';
import { clonePushTainted, isTainted, markCloneRemade, markClonesWritten, markTainted, wrapUntrusted, writeTainted } from '../taint';
import { createdUrl, DEPLOY_BASE, type GhCall, isIssueWrite, MERGE_MOVED, mergeLookup, mergeTarget, NO_DEPLOY_BASE, pinnedMerge, isRead, judgeGh, namedRepos, readCall, readSource, searchOutsider, TAINTED_WRITE_MESSAGE, threadOutsider } from './gh-policy';
import { branchOwners, cloneRepo, push, refreshMirror, type GitDeps } from './git-relay';
import type { RepoScope } from './argv';

export const WRITE_MESSAGE = "This hire's role reads GitHub only. This command was not run.";
export const ISSUES_ONLY_MESSAGE = "This hire's role writes issues and comments only. This command was not run.";
export const CLONE_TAINTED_MESSAGE =
  "A thread that read outside content wrote into this hire's clones, so nothing is pushed from them. Delete this clone, then clone it again with gh repo clone from a thread that has not read outside content.";
export { TAINTED_WRITE_MESSAGE };
export const WINDOWS_PUSH_MESSAGE = "Pushing from Windows isn't ready yet. Send your owner the change: the issue, the files, the diff, and what you tested.";
export const GH_MISSING_MESSAGE = 'GitHub CLI not found on this machine; tell your owner.';
export const GH_UNSTARTABLE_MESSAGE = 'GitHub CLI could not be started on this machine; tell your owner.';
export const NO_OWNER_TOKEN = "Crew Hub gave no GitHub token for this hire's owner. If the owner has not authorized GitHub, they can do it from Crew settings in Bodhilander.";
export const TOKEN_NOT_ASKED = 'Crew Hub could not be asked for a GitHub token: it is offline, or it needs an update before hires can use GitHub.';

/** gh itself could not be started, as opposed to gh running and failing. */
export class GhMissingError extends Error {
  constructor(
    readonly ghPath: string,
    readonly code = 'ENOENT',
  ) {
    super(`GitHub CLI could not be started at ${ghPath} (${code})`);
  }

  get hireMessage(): string {
    return this.code === 'EACCES' || this.code === 'EPERM' ? GH_UNSTARTABLE_MESSAGE : GH_MISSING_MESSAGE;
  }
}
const SPAWN_ERRORS = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM']);
let missingLogged: string | null = null;

export interface GatewayRun {
  jobId: string;
  hireId: string;
  threadKey: string;
  requestedBy: string;
  repos: string[];
  products?: string[];
  roleWrites?: { deploys?: boolean };
  /** The role's GitHub level: a read role pushes nothing. */
  access?: RoleGithubAccess;
  /** A build run: its owner token is asked for under this build id. */
  buildId?: string;
  /** A build's own clones folder. */
  clonesRoot?: string;
  /** Every pushed branch must start with this. */
  branchPrefix?: string;
  boards?: number[];
  token: string;
}

export const WRITE_OUTPUT_WITHHELD = 'Done. What GitHub sent back is withheld: it could hold text from outside the org.';

/** A write whose response can only hold the org's own content: a board, or repos all known clean. */
function writesInsideOrg(call: ReturnType<typeof readCall>): boolean {
  const source = readSource(call);
  return source.kind === 'org' || (source.kind === 'repos' && source.repos.every((r) => githubTrust.isClean(r)));
}

export const FAILED_OUTSIDE_READ = 'gh failed, and its output could hold text from outside the org, so it is withheld. Your writes still work.';
export const NAME_THE_REPO = 'This read names no repo: name it with -R owner/repo, or use a repos/owner/repo path.';
/** gh's own error lines, passed on beside a withheld output; --verbose puts GitHub's answer there too. */
const STDERR_MAX = 2000;
const ghErrors = (call: ReturnType<typeof readCall>, stderr: string): string => (call.argv.includes('--verbose') ? '' : stderr.slice(0, STDERR_MAX));

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Local git the shim runs next, against the mirror the gateway just refreshed. */
  then?: string[];
}

export interface GatewayDeps {
  db: Database.Database;
  /** Asks the Hub for the owner's token; false when it was not sent. The gateway enforces taint itself. */
  requestOwnerToken(jobId: string, id: string, requestedBy: string, buildId?: string): boolean;
  /** The same, stamped with the hire's epoch, for work the machine does with no job running. */
  requestHireOwnerToken?(hireId: string, epoch: number, id: string, requestedBy: string): boolean;
  /** `input` is gh's stdin, for `--input -`; `hireId` picks that hire's output and time limits. */
  run(args: string[], env: Record<string, string>, input?: string, hireId?: string): Promise<GhResult>;
  sendAudit?(event: string, detail: Record<string, unknown>, hireId: string): void;
  git?: GitDeps;
  /** Set where git push is not offered: the hire is told this instead. */
  pushOff?: string;
  now?(): number;
  newId?(): string;
}

export interface Grant {
  token: string;
  login: string | null;
}

type GrantAnswer = Grant | { refused: string } | null;

interface Pending {
  resolve(grant: GrantAnswer): void;
  timer: NodeJS.Timeout;
  hireId: string;
}

/** What the role's GitHub level says about a write: `write` makes any, `issues` only issues, comments, issue fields and board items, anything else none. */
function writeRefusal(access: RoleGithubAccess | undefined, call: ReturnType<typeof readCall>): string | null {
  if (access === 'write') return null;
  if (access === 'issues') return isIssueWrite(call) ? null : ISSUES_ONLY_MESSAGE;
  return WRITE_MESSAGE;
}

/** The only scope git-relay checks now: any repo, since GitHub decides what the owner's token reaches. */
const OPEN_SCOPE: RepoScope = { repos: [], open: true };
const refusedResult = (why: string): GhResult => ({ code: 1, stdout: '', stderr: `${why}\n` });
/** Everything GitHub says is wrapped as untrusted text; only a read of outside content taints. */
const wrapped = (result: GhResult): GhResult => ({ ...result, stdout: wrapUntrusted('github', result.stdout), stderr: result.stderr && wrapUntrusted('github', result.stderr) });
const GIT_NETWORK = new Set(['push', 'fetch', 'pull']);
const trustMirror = (mirror: string): string[] => ['-c', `safe.directory=${mirror}`];
const wireText = (v: unknown): unknown => (typeof v === 'string' ? v.slice(0, GH_WRITE_DETAIL_MAX) || '-' : v);
/** A token is dropped this long before the Hub says it expires. */
const EXPIRY_MARGIN_MS = 60_000;
/** GitHub's answer to a revoked token: the Hub revokes an owner's token when a machine is unlinked or a hire let go. */
const badCredentials = (result: GhResult): boolean => result.code !== 0 && /\bHTTP 401\b|\bBad credentials\b/.test(result.stderr);

export class GithubGateway {
  private readonly cache = new Map<string, { grant: Grant; until: number }>();
  private readonly pending = new Map<string, Pending>();
  private readonly servers = new Map<string, { server: net.Server; conns: Set<net.Socket> }>();
  private readonly mirrorTurns = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: GatewayDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  onToken(frame: TokenFrame): void {
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.scope !== 'owner') {
      log.warn(`[Crew] dropped a token frame scoped ${String(frame.scope ?? 'repo')}; the gateway takes only owner tokens`);
      return pending.resolve(null);
    }
    const expires = frame.expiresAt - EXPIRY_MARGIN_MS;
    if (expires <= this.now()) return pending.resolve(null);
    const until = Math.min(expires, this.now() + liveSettings.get('gateway.tokenReuseMs', pending.hireId));
    pending.resolve({ token: frame.token, login: frame.login ?? null, until } as Grant & { until: number });
  }

  onRefused(id: string, why?: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(why ? { refused: why } : null);
  }

  private awaitGrant(hireId: string, send: (id: string) => boolean): Promise<GrantAnswer> {
    const id = this.newId();
    return new Promise<GrantAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, liveSettings.get('gateway.tokenWaitMs', hireId));
      this.pending.set(id, { resolve, timer, hireId });
      if (!send(id)) this.onRefused(id, TOKEN_NOT_ASKED);
    });
  }

  /** The owner's token for a run, kept per hire, requester and build until the reuse window or its expiry. */
  async ownerGrant(run: GatewayRun): Promise<GrantAnswer> {
    const key = [run.hireId, run.requestedBy, run.buildId ?? ''].join('\n');
    const hit = this.cache.get(key);
    if (hit && this.now() < hit.until) return hit.grant;
    this.cache.delete(key);
    const answer = await this.awaitGrant(run.hireId, (id) => this.deps.requestOwnerToken(run.jobId, id, run.requestedBy, run.buildId));
    if (answer && 'token' in answer) {
      const { until, ...grant } = answer as Grant & { until: number };
      this.cache.set(key, { grant, until });
      return grant;
    }
    return answer;
  }

  /** Forgets a token GitHub no longer accepts, under every key that holds it. */
  private dropToken(token: string): void {
    for (const [key, hit] of this.cache) if (hit.grant.token === token) this.cache.delete(key);
  }

  /** Runs gh with the owner's token; on bad credentials, asks the Hub once for a fresh token and runs it once more. */
  private async ghAsOwner(run: GatewayRun, grant: Grant, args: string[], input?: string): Promise<{ result: GhResult; grant: Grant }> {
    const result = await this.runGh(run.hireId, args, grant.token, input);
    if (!badCredentials(result)) return { result, grant };
    this.dropToken(grant.token);
    const fresh = await this.ownerGrant(run);
    if (!fresh || 'refused' in fresh) return { result, grant };
    return { result: await this.runGh(run.hireId, args, fresh.token, input), grant: fresh };
  }

  async tokenFor(run: GatewayRun): Promise<string | null> {
    const grant = await this.ownerGrant(run);
    return grant && 'token' in grant ? grant.token : null;
  }

  /** read_check_log's token: the owner's, like every other read. */
  async logsToken(run: GatewayRun, _repo: string): Promise<string | { why: string } | null> {
    const grant = await this.ownerGrant(run);
    if (grant && 'refused' in grant) return { why: grant.refused };
    return grant?.token ?? null;
  }

  /** The owner's token under the hire's epoch, with no job behind it, never cached. */
  async hireGrant(hireId: string, epoch: number, requestedBy: string): Promise<Grant | null> {
    const ask = this.deps.requestHireOwnerToken;
    if (!ask) return null;
    const answer = await this.awaitGrant(hireId, (id) => ask(hireId, epoch, id, requestedBy));
    if (!answer || !('token' in answer)) return null;
    const { until: _until, ...grant } = answer as Grant & { until: number };
    return grant;
  }

  private audit(run: GatewayRun, event: 'gh.write' | 'gh.write-refused', detail: Record<string, unknown>): void {
    const full: Record<string, unknown> = { jobId: run.jobId, ...detail };
    writeAudit(this.deps.db, run.hireId, event, full);
    if (event === 'gh.write' && typeof full.repo !== 'string') return;
    const wire = Object.fromEntries(GH_WRITE_DETAIL_KEYS.filter((k) => full[k] !== undefined).map((k) => [k, wireText(full[k])]));
    try {
      this.deps.sendAudit?.(event, wire, run.hireId);
    } catch (err) {
      log.warn('[Crew] could not ship a GitHub write audit', err);
    }
  }

  private async runGh(hireId: string, args: string[], token: string, input?: string): Promise<GhResult> {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-gh-'));
    try {
      return await this.deps.run(args, { GH_TOKEN: token, GH_CONFIG_DIR: configDir, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, input, hireId);
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }

  async handle(run: GatewayRun, request: { token?: unknown; args?: unknown; git?: unknown; cwd?: unknown; bundle?: unknown; input?: unknown }): Promise<GhResult> {
    try {
      return await this.answer(run, request);
    } catch (err) {
      if (err instanceof GhMissingError) return refusedResult(err.hireMessage);
      throw err;
    }
  }

  private async answer(run: GatewayRun, request: { token?: unknown; args?: unknown; git?: unknown; cwd?: unknown; bundle?: unknown; input?: unknown }): Promise<GhResult> {
    if (typeof request.token !== 'string' || !tokenMatches(request.token, run.token)) {
      writeAudit(this.deps.db, run.hireId, 'gateway-refused', { jobId: run.jobId, reason: 'token' });
      return { code: 1, stdout: '', stderr: 'refused\n' };
    }
    const strings = (raw: unknown): string[] | null => (Array.isArray(raw) && raw.every((a): a is string => typeof a === 'string') ? raw : null);
    const git = strings(request.git);
    if (git !== null) return this.handleGit(run, git, typeof request.cwd === 'string' ? request.cwd : '', typeof request.bundle === 'string' ? request.bundle : undefined);
    const args = strings(request.args) ?? [];
    if (args[0] === 'repo' && args[1] === 'clone') return this.handleClone(run, args.slice(2));
    const input = typeof request.input === 'string' ? request.input : undefined;
    const verdict = judgeGh(args, input);
    if (verdict.kind === 'refused') {
      const detail = { command: `gh ${args.slice(0, 2).join(' ')}`, reason: verdict.why };
      if (isRead(readCall(args), input)) writeAudit(this.deps.db, run.hireId, 'gh.refused', { jobId: run.jobId, ...detail });
      else this.audit(run, 'gh.write-refused', detail);
      return refusedResult(verdict.why);
    }
    if (verdict.kind === 'write') return this.handleWrite(run, args, input);
    const asked = await this.ownerGrant(run);
    if (!asked || 'refused' in asked) return refusedResult(asked?.refused ?? NO_OWNER_TOKEN);
    const { result, grant } = await this.ghAsOwner(run, asked, args, input);
    if (result.code === 0) await this.taintRead(run, args, grant.token);
    else if (!isTainted(this.deps.db, run.hireId, run.threadKey)) return this.failedRead(args, result);
    return wrapped(result);
  }

  /** A failed read never taints. Its output is passed on only when it read clean repos and no conversation; gh's error lines always are. */
  private failedRead(args: string[], result: GhResult): GhResult {
    const call = readCall(args);
    const source = readSource(call);
    if ((source.kind === 'org' || (source.kind === 'repos' && source.repos.every((r) => githubTrust.isClean(r)))) && source.trace === undefined) return wrapped(result);
    const hint = source.kind === 'unknown' ? ` ${NAME_THE_REPO}` : '';
    const errors = ghErrors(call, result.stderr);
    return { code: result.code, stdout: '', stderr: `${FAILED_OUTSIDE_READ}${hint}\n${errors && wrapUntrusted('github', errors)}` };
  }

  private async handleWrite(run: GatewayRun, args: string[], input: string | undefined): Promise<GhResult> {
    const call = readCall(args);
    const repo = namedRepos(call)[0];
    const detail = { command: `gh ${args.slice(0, 2).join(' ')}`, ...(repo ? { repo } : {}) };
    const roleWhy = writeRefusal(run.access, call);
    if (roleWhy) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'role' });
      return refusedResult(roleWhy);
    }
    if (writeTainted(this.deps.db, run.hireId, run.threadKey)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    let grant = await this.ownerGrant(run);
    if (!grant || 'refused' in grant) return refusedResult(grant?.refused ?? NO_OWNER_TOKEN);
    if (writeTainted(this.deps.db, run.hireId, run.threadKey)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    const merge = await this.mergeAllowed(run, call, args, grant);
    if ('refused' in merge) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: merge.reason });
      return refusedResult(merge.refused);
    }
    grant = merge.grant;
    const { result } = await this.ghAsOwner(run, grant, merge.args, input);
    this.audit(run, result.code === 0 ? 'gh.write' : 'gh.write-refused', result.code === 0 ? detail : { ...detail, reason: `gh exit ${result.code}` });
    if (writesInsideOrg(call) || !result.stdout) return wrapped(result);
    const url = createdUrl(result.stdout, repo);
    return wrapped({ ...result, stdout: [WRITE_OUTPUT_WITHHELD, url, ''].filter((line) => line !== null).join('\n') });
  }

  /**
   * A merge goes ahead only when its base does not deploy and reads the same twice, the second time just before the merge,
   * and it merges only the head that was read. GitHub cannot pin a merge's base, so the re-read narrows that window.
   */
  private async mergeAllowed(run: GatewayRun, call: GhCall, args: string[], grant: Grant): Promise<{ grant: Grant; args: string[] } | { refused: string; reason: string }> {
    const lookup = mergeLookup(call);
    if (lookup === null) return { grant, args };
    const deploy = { refused: NO_DEPLOY_BASE, reason: 'deploy-base' };
    const { result: first, grant: used } = await this.ghAsOwner(run, grant, lookup);
    const read = first.code === 0 ? mergeTarget(first.stdout) : null;
    if (read === null || DEPLOY_BASE.test(read.base)) return deploy;
    const pinned = pinnedMerge(args, read.head);
    if (pinned === null) return { refused: MERGE_MOVED, reason: 'head-pin' };
    const { result: second, grant: last } = await this.ghAsOwner(run, used, lookup);
    const again = second.code === 0 ? mergeTarget(second.stdout) : null;
    if (again === null || DEPLOY_BASE.test(again.base)) return deploy;
    if (again.base !== read.base || again.head !== read.head) return { refused: MERGE_MOVED, reason: 'base-moved' };
    return { grant: last, args: pinned };
  }

  /** Marks the thread when a read could hold text a person outside the org wrote. Bots and apps never taint. */
  private async taintRead(run: GatewayRun, args: string[], token: string): Promise<void> {
    const { db } = this.deps;
    if (isTainted(db, run.hireId, run.threadKey)) return;
    const why = await this.outsideRead(run.hireId, args, token);
    if (why === null) return;
    markTainted(db, run.hireId, run.threadKey, `github:${why}`);
    if (!run.buildId) markClonesWritten(db, run.hireId, run.threadKey);
  }

  private async outsideRead(hireId: string, args: string[], token: string): Promise<string | null> {
    const source = readSource(readCall(args));
    if (source.kind === 'unknown') return 'unnamed';
    if (source.kind === 'org' || source.kind === 'repos') {
      const outside = source.kind === 'repos' ? source.repos.find((r) => !githubTrust.isClean(r)) : undefined;
      if (outside !== undefined || source.trace === undefined) return outside ?? null;
      if (source.trace === null) return 'check-failed';
      const answer = await this.runGh(hireId, source.trace.args, token);
      return answer.code === 0 ? threadOutsider(answer.stdout, source.trace, (r) => githubTrust.isClean(r)) : 'check-failed';
    }
    if (source.check === 'untraceable') return searchOutsider('', source, (r) => githubTrust.isClean(r));
    const companion = await this.runGh(hireId, source.companion, token);
    return companion.code === 0 ? searchOutsider(companion.stdout, source, (r) => githubTrust.isClean(r)) : 'check-failed';
  }

  /** A hire's mirror work runs one at a time, so two runs never fetch into the same bare repo at once. */
  private inTurn<T>(hireId: string, work: () => Promise<T>): Promise<T> {
    const before = this.mirrorTurns.get(hireId) ?? Promise.resolve();
    let settled: Promise<unknown> | undefined;
    const turn = before.then(async () => {
      try {
        return await work();
      } finally {
        if (this.mirrorTurns.get(hireId) === settled) this.mirrorTurns.delete(hireId);
      }
    });
    settled = turn.catch(() => undefined);
    this.mirrorTurns.set(hireId, settled);
    return turn;
  }

  private async handleClone(run: GatewayRun, rest: string[]): Promise<GhResult> {
    const git = this.deps.git;
    if (!git) return refusedResult('Cloning is not set up on this machine.');
    const [repo, ...extra] = rest;
    if (repo === undefined || extra.length > 0 || repo.startsWith('-')) return refusedResult('Clone one repo: gh repo clone <owner>/<repo>.');
    const lower = repo.toLowerCase();
    if (!/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/.test(lower)) return refusedResult('Clone one repo: gh repo clone <owner>/<repo>.');
    const token = await this.tokenFor(run);
    if (token === null) return refusedResult(NO_OWNER_TOKEN);
    const fresh = await this.inTurn(run.hireId, () => refreshMirror(git, run.hireId, lower, token));
    if (fresh.code !== 0) return refusedResult(`Could not fetch ${lower} from GitHub.`);
    if (!githubTrust.isClean(lower)) markTainted(this.deps.db, run.hireId, run.threadKey, `github:${lower}`);
    const target = `${run.clonesRoot ?? git.clonesRoot(run.hireId)}/${lower}`;
    if (run.clonesRoot === undefined) await this.noteSharedClone(run, lower, (await git.resolve(target)) === null);
    return { code: 0, stdout: '', stderr: '', then: [...trustMirror(git.mirror(run.hireId, lower)), 'clone', '--quiet', '--no-hardlinks', git.mirror(run.hireId, lower), target] };
  }

  /** A tainted thread working in the shared clones marks them; a clean thread cloning afresh re-makes one clean. */
  private async noteSharedClone(run: GatewayRun, repo: string, fresh: boolean): Promise<void> {
    const { db } = this.deps;
    if (isTainted(db, run.hireId, run.threadKey)) markClonesWritten(db, run.hireId, run.threadKey);
    else if (fresh) markCloneRemade(db, run.hireId, repo);
  }

  private async handleGit(run: GatewayRun, args: string[], cwd: string, bundle?: string): Promise<GhResult> {
    const git = this.deps.git;
    const sub = args[0] ?? '';
    if (!GIT_NETWORK.has(sub)) return refusedResult(`git ${sub} runs locally, not through the gateway.`);
    if (sub === 'push') return this.handlePush(run, args, cwd, bundle);
    if (!git) return refusedResult(`git ${sub} is not set up on this machine.`);
    const clone = await cloneRepo(git, run.hireId, cwd, run.clonesRoot);
    if (!clone) return refusedResult(`Run git ${sub} inside a clone made with gh repo clone.`);
    const token = await this.tokenFor(run);
    if (token === null) return refusedResult(NO_OWNER_TOKEN);
    const fresh = await this.inTurn(run.hireId, () => refreshMirror(git, run.hireId, clone.repo, token));
    if (fresh.code !== 0) return refusedResult(`Could not fetch ${clone.repo} from GitHub.`);
    if (!githubTrust.isClean(clone.repo)) markTainted(this.deps.db, run.hireId, run.threadKey, `github:${clone.repo}`);
    if (run.clonesRoot === undefined) await this.noteSharedClone(run, clone.repo, false);
    return { code: 0, stdout: '', stderr: '', then: [...trustMirror(git.mirror(run.hireId, clone.repo)), ...args] };
  }

  private async handlePush(run: GatewayRun, args: string[], cwd: string, bundle?: string): Promise<GhResult> {
    const git = this.deps.git;
    if (run.access !== 'write') {
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'role' });
      return refusedResult(WRITE_MESSAGE);
    }
    if (this.deps.pushOff) {
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'platform' });
      return refusedResult(this.deps.pushOff);
    }
    if (!git) return refusedResult('git push is not set up on this machine.');
    const shared = run.clonesRoot === undefined ? await cloneRepo(git, run.hireId, cwd) : null;
    if (writeTainted(this.deps.db, run.hireId, run.threadKey)) {
      if (shared) markClonesWritten(this.deps.db, run.hireId, run.threadKey);
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    if (shared && clonePushTainted(this.deps.db, run.hireId, shared.repo)) {
      this.audit(run, 'gh.write-refused', { command: 'git push', repo: shared.repo, reason: 'clone-tainted' });
      return refusedResult(CLONE_TAINTED_MESSAGE);
    }
    const out = await this.inTurn(run.hireId, () => push(git, branchOwners(this.deps.db), { hireId: run.hireId, scope: OPEN_SCOPE, cwd, args: args.slice(1), bundle, token: () => this.tokenFor(run), writeToken: (repo) => this.pushToken(run, repo), branchPrefix: run.branchPrefix, clonesRoot: run.clonesRoot }));
    const detail = { command: 'git push', ...(out.repo ? { repo: out.repo } : {}), ...(out.branch ? { branch: out.branch } : {}) };
    this.audit(run, out.code === 0 ? 'gh.write' : 'gh.write-refused', out.code === 0 ? detail : { ...detail, reason: out.refusedWhy ?? `git exit ${out.code}` });
    if (out.refusedWhy) return refusedResult(out.refusedWhy);
    return wrapped({ code: out.code, stdout: out.stdout, stderr: out.stderr });
  }

  private async pushToken(run: GatewayRun, repo: string): Promise<string | { why: string }> {
    if (writeTainted(this.deps.db, run.hireId, run.threadKey)) return { why: TAINTED_WRITE_MESSAGE };
    if (run.clonesRoot === undefined && clonePushTainted(this.deps.db, run.hireId, repo)) return { why: CLONE_TAINTED_MESSAGE };
    return (await this.tokenFor(run)) ?? { why: NO_OWNER_TOKEN };
  }

  /** One listener per run, on its 0600 socket. */
  listen(socketPath: string, run: GatewayRun): Promise<void> {
    const conns = new Set<net.Socket>();
    const server = net.createServer((conn) => {
      conns.add(conn);
      conn.on('close', () => conns.delete(conn));
      this.accept(run, conn);
    });
    this.servers.set(run.jobId, { server, conns });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        server.on('error', (err) => log.warn('[Crew] the GitHub gateway socket failed', err));
        fs.chmodSync(socketPath, 0o600);
        resolve();
      });
    });
  }

  /** One request and its answer, on a run's socket or a connection crew-agent relays. */
  accept(run: GatewayRun, conn: Duplex): void {
    let buffered = '';
    let answered = false;
    conn.setEncoding('utf8');
    conn.on('error', () => conn.destroy());
    conn.on('data', (chunk: string) => {
      if (answered) return;
      buffered += chunk;
      if (buffered.length > 1024 * 1024) return conn.destroy();
      const cut = buffered.indexOf('\n');
      if (cut < 0) return;
      let request: { token?: unknown; args?: unknown } = {};
      try {
        request = JSON.parse(buffered.slice(0, cut)) as typeof request;
      } catch {
        request = {};
      }
      buffered = '';
      answered = true;
      conn.pause();
      this.handle(run, request)
        .then((r) => conn.end(`${JSON.stringify(r)}\n`))
        .catch((err: unknown) => {
          log.warn('[Crew] a GitHub gateway request failed', err);
          conn.end(`${JSON.stringify({ code: 1, stdout: '', stderr: 'The GitHub gateway failed.\n' })}\n`);
        });
    });
  }

  close(jobId: string): void {
    const entry = this.servers.get(jobId);
    this.servers.delete(jobId);
    if (!entry) return;
    entry.server.close();
    for (const conn of entry.conns) conn.destroy();
  }

  stop(): void {
    for (const id of [...this.servers.keys()]) this.close(id);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
      this.pending.delete(id);
    }
    this.cache.clear();
  }
}

export function runGh(ghPath: string, pathEnv: string): GatewayDeps['run'] {
  return (args, env, input, hireId) =>
    new Promise((resolve, reject) => {
      const limits = { maxBuffer: liveSettings.get('gateway.maxOutputBytes', hireId), timeout: liveSettings.get('gateway.timeoutMs', hireId) };
      const child = execFile(ghPath, args, { env: { ...env, PATH: pathEnv }, cwd: env.GH_CONFIG_DIR || undefined, ...limits }, (err, stdout, stderr) => {
        const exit = (err as { code?: unknown } | null)?.code;
        if (typeof exit === 'string' && SPAWN_ERRORS.has(exit)) {
          if (missingLogged !== ghPath) log.error(`[Crew] the GitHub gateway could not start gh at ${ghPath} (${exit}); hires' GitHub commands fail until gh is installed or BODHI_GH names it`);
          missingLogged = ghPath;
          reject(new GhMissingError(ghPath, exit));
          return;
        }
        missingLogged = null;
        let code = 0;
        if (err) code = typeof exit === 'number' ? exit : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input ?? '');
    });
}
