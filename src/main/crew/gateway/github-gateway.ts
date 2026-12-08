/**
 * The GitHub gateway behind a run's `gh` and `git` shims. Reads run with a token the Hub minted for the
 * job's requester; a write role's writes run under a write token for the one repo they touch.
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
import type { BoardAnswer, BoardRequestKeys } from '../hub-client';
import { BOARD_ITEM_TYPES, GH_WRITE_DETAIL_KEYS, GH_WRITE_DETAIL_MAX, MAX_TOKEN_REPOS, REPO_LIST_WAIT_MS, type BoardItem, type BoardPageFrame, type GithubAccess, type ReposPageFrame, type RoleGithubAccess, type TokenFrame } from '../protocol';
import { tokenMatches } from '../run/sockets';
import { isTainted, markClonesTainted, markTainted, wrapUntrusted, writeTainted } from '../taint';
import { argumentRepo, CREW_ORG, defaultRepo, endpointRepo, flagName, flagValues, hasFlag, inScope, positionals, REPO_FLAGS, scopeOf, targetsOf, type RepoScope } from './argv';
import { isBoardCommand, notYourBoard, planBoard, type BoardPlan } from './board-plan';
import { branchOwners, cloneRepo, push, refreshMirror, type GitDeps } from './git-relay';
import { authorCheck, checkRunsVerdict, ciRunVerdict, headRunsVerdict, jobRunId, listVerdict, postedCalls, postedVerdict, pullHead, reshapes, restVerdict, runCalls, statusesVerdict, type AuthorCheck } from './read-authors';
import { cleanNames, listPlan, renderList, type ListPlan } from './repo-list';
import { HUMAN_FIELDS, ISSUES_ONLY, planUpkeep, planWrite, TAINTED_WRITE_MESSAGE, UPKEEP_ONLY, upkeepPublicRepo, type IssueFieldValue, type RoleWrites, type WritePlan } from './write-plan';

export const TOKEN_REUSE_MS = 5 * 60_000;
export const VISIBILITY_REUSE_MS = 60_000;
/** How many per-item REST reads the gateway runs at once, across every hire, to stay clear of GitHub's secondary rate limits. */
export const ITEM_CHECK_CONCURRENCY = 4;
export const FAILED_LOOKUP_REUSE_MS = 10_000;
export const TOKEN_WAIT_MS = 20_000;
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
export const WRITE_MESSAGE = "This hire's role reads GitHub only. This command was not run.";
export { TAINTED_WRITE_MESSAGE };
export const WINDOWS_PUSH_MESSAGE = "Pushing from Windows isn't ready yet. Send your owner the change: the issue, the files, the diff, and what you tested.";
export const GH_MISSING_MESSAGE = 'GitHub CLI not found on this machine; tell your owner.';
export const GH_UNSTARTABLE_MESSAGE = 'GitHub CLI could not be started on this machine; tell your owner.';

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
export { MAX_TOKEN_REPOS, REPO_LIST_WAIT_MS };

const READS: Record<string, readonly string[]> = {
  issue: ['list', 'view', 'status'],
  pr: ['list', 'view', 'diff', 'checks', 'status'],
  repo: ['view'],
  release: ['list', 'view'],
  run: ['list', 'view'],
  search: ['issues', 'prs', 'code', 'commits'],
  label: ['list'],
};
const API_WRITE_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '-X', '--method']);
const API_REFUSED_FLAGS = new Set(['--hostname']);

export type GhPlan = { kind: 'read'; args: string[] } | { kind: 'write' } | { kind: 'refused'; why: string };

const METHOD_FLAGS = new Set(['-X', '--method']);

function apiFlagPlan(name: string): GhPlan | null {
  if (API_WRITE_FLAGS.has(name)) return { kind: 'write' };
  if (API_REFUSED_FLAGS.has(name)) return { kind: 'refused', why: 'gh api reaches github.com only.' };
  return null;
}

function apiEndpointPlan(positional: string[], scope: RepoScope, rest: string[]): GhPlan {
  const repo = positional.length === 1 ? endpointRepo(positional[0]) : null;
  if (!repo) return { kind: 'refused', why: 'gh api takes one endpoint, under repos/<owner>/<repo>/ of this hire.' };
  if (!inScope(scope, repo)) return { kind: 'refused', why: `${repo} is not one of this hire's repos.` };
  return { kind: 'read', args: ['api', ...rest] };
}

function planApi(rest: string[], scope: RepoScope): GhPlan {
  const positional: string[] = [];
  let method: string | null = null;
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    const name = flagName(a);
    const stop = apiFlagPlan(name);
    if (stop) return stop;
    const inline = name !== a;
    if (!a.startsWith('-')) positional.push(a);
    else if (API_VALUE_FLAGS.has(name)) {
      if (METHOD_FLAGS.has(name)) method = inline ? a.slice(a.indexOf('=') + 1) : (rest[i + 1] ?? '');
      if (!inline) i += 1;
    }
    i += 1;
  }
  if (method !== null && method.toUpperCase() !== 'GET') return { kind: 'write' };
  return apiEndpointPlan(positional, scope, rest);
}

/** What a run's `gh` argv may do. Repos are lowercase owner/name. */
const GROUPED_SHORT = /^-[^-].+/;
const SEARCH_SCOPE = /(^|[^\w-])-*(repo|org|user|owner):/i;

function repoViewPlan(argv: string[], rest: string[], scope: RepoScope, named: string | null): GhPlan {
  if (named !== null) return { kind: 'refused', why: 'gh repo view names its repo as an argument, not with -R.' };
  const [target, ...extra] = positionals(rest);
  if (extra.length > 0) return { kind: 'refused', why: 'gh repo view takes one repo.' };
  if (target === undefined) {
    const d = defaultRepo(scope);
    if ('why' in d) return { kind: 'refused', why: scope.open ? 'Name the repo.' : `Name the repo: one of ${scope.repos.join(', ')}.` };
    return { kind: 'read', args: [...argv, d.repo] };
  }
  if (!inScope(scope, target)) return { kind: 'refused', why: `${target} is not one of this hire's repos.` };
  return { kind: 'read', args: argv };
}

const FILTER_FLAGS = new Set(['-q', '--jq', '-t', '--template']);
const READS_ENV = /\$ENV\b|(^|[^.\w$])env\b|\bgetenv\b/;

function argvRefusal(argv: string[]): GhPlan | null {
  if (argv.some((a) => GROUPED_SHORT.test(a))) return { kind: 'refused', why: 'Give each short flag on its own, with its value as the next argument.' };
  if (flagValues(argv, FILTER_FLAGS).some((f) => READS_ENV.test(f))) return { kind: 'refused', why: 'A --jq or --template filter cannot read the environment.' };
  return null;
}

function readShapeRefusal(group: string, sub: string, rest: string[]): GhPlan | null {
  if (rest.some((a) => a === '--web' || (a === '-w' && !(group === 'run' && sub === 'list')))) return { kind: 'refused', why: 'A run cannot open a browser.' };
  if (group !== 'search' && rest.some((a) => /:\/\/|github\.com/i.test(a))) return { kind: 'refused', why: 'Name the issue or PR by number, not by URL.' };
  return null;
}

function searchPlan(argv: string[], rest: string[], scope: RepoScope, named: string | null): GhPlan {
  if (rest.some((a) => a === '--owner' || a.startsWith('--owner='))) return { kind: 'refused', why: 'Search names repos with --repo, never --owner.' };
  if (named !== null) return { kind: 'read', args: argv };
  if (scope.open) return { kind: 'refused', why: 'Name the repos with --repo.' };
  if (scope.repos.length > MAX_TOKEN_REPOS) return { kind: 'refused', why: `Name up to ${MAX_TOKEN_REPOS} repos with --repo.` };
  return { kind: 'read', args: [...argv, ...scope.repos.flatMap((r) => ['--repo', r])] };
}

export function planGh(argv: string[], hireScope: readonly string[] | RepoScope): GhPlan {
  const scope = scopeOf(hireScope);
  const refusal = argvRefusal(argv);
  if (refusal) return refusal;
  const [group, sub, ...rest] = argv;
  if (group === 'api') return planApi(argv.slice(1), scope);
  if (!group || !(group in READS)) return { kind: 'write' };
  if (!sub || !READS[group].includes(sub)) return { kind: 'write' };
  const shape = readShapeRefusal(group, sub, rest);
  if (shape) return shape;
  const named = flagValues(rest, REPO_FLAGS);
  if (named.length > 1) return { kind: 'refused', why: 'Name one repo with -R.' };
  const bad = named.find((r) => !inScope(scope, r));
  if (bad !== undefined) return { kind: 'refused', why: `${bad} is not one of this hire's repos.` };
  const repo = named[0] ?? null;
  if (group === 'repo') return repoViewPlan(argv, rest, scope, repo);
  const inArgs = argumentRepo(group, rest);
  if (inArgs !== null && !inScope(scope, inArgs)) return { kind: 'refused', why: `${inArgs} is not one of this hire's repos.` };
  if (rest.some((a) => SEARCH_SCOPE.test(a))) return { kind: 'refused', why: 'Search names repos with --repo, never a qualifier.' };
  if (group === 'search') return searchPlan(argv, rest, scope, repo);
  if (repo !== null || (inArgs !== null && scope.open)) return { kind: 'read', args: argv };
  const d = defaultRepo(scope);
  if ('why' in d) return { kind: 'refused', why: d.why };
  return { kind: 'read', args: [...argv, '-R', d.repo] };
}

/** A read planned again for the repos the token covers; a search that named none narrows to them. */
function grantedPlan(args: string[], plan: { args: string[] }, targets: readonly string[], granted: readonly string[]): { kind: 'read'; args: string[] } | { kind: 'refused'; why: string } {
  const lost = targets.filter((t) => !granted.includes(t));
  if (lost.length === 0) return { kind: 'read', args: plan.args };
  const keep = targets.filter((t) => granted.includes(t));
  if (args[0] === 'search' && flagValues(args, REPO_FLAGS).length === 0 && keep.length > 0) {
    return { kind: 'read', args: [...args, ...keep.flatMap((r) => ['--repo', r])] };
  }
  return { kind: 'refused', why: `The owner can't read ${lost[0]}.` };
}

export interface GatewayRun {
  jobId: string;
  hireId: string;
  threadKey: string;
  requestedBy: string;
  repos: string[];
  /** A products hire: any org repo passes locally and the Hub decides at mint. */
  products?: string[];
  /** The role's GitHub level; a read role's writes are not planned at all. */
  access?: RoleGithubAccess;
  /** What the role adds to the write allowlist. */
  roleWrites?: RoleWrites;
  /** A build run: its write tokens carry this build id. */
  buildId?: string;
  /** A build's own clones folder. */
  clonesRoot?: string;
  /** Every pushed branch must start with this. */
  branchPrefix?: string;
  /** The hire's product boards; board commands reach these and nothing else. */
  boards?: number[];
  token: string;
}

export interface TokenExtra {
  buildId?: string;
  logs?: boolean;
}

function tokenExtra(logs: boolean, access: GithubAccess, buildId: string | undefined): TokenExtra | undefined {
  if (logs) return { logs: true };
  return access === 'write' && buildId ? { buildId } : undefined;
}

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Local git the shim runs next, against the mirror the gateway just refreshed. */
  then?: string[];
}

export interface GatewayDeps {
  db: Database.Database;
  requestToken(jobId: string, id: string, requestedBy: string, repos: string[], access: GithubAccess, tainted: boolean, extra?: TokenExtra): boolean;
  /** An untainted read request stamped with the hire's epoch, for work the machine does with no job running. */
  requestHireToken?(hireId: string, epoch: number, id: string, requestedBy: string, repos: string[]): boolean;
  /** `input` is gh's stdin, for the one write that reads `--input -`. */
  run(args: string[], env: Record<string, string>, input?: string): Promise<GhResult>;
  /** Ships an audit event to the Hub. */
  sendAudit?(event: string, detail: Record<string, unknown>, hireId: string): void;
  git?: GitDeps;
  /** Set where git push is not offered: the hire is told this instead. */
  pushOff?: string;
  now?(): number;
  newId?(): string;
  tokenWaitMs?: number;
  /** Asks the Hub which repos the job's hire may list; false when it was not sent. */
  requestRepos?(jobId: string, id: string, requestedBy: string): boolean;
  /** Whether the connected Hub answers repo listings. */
  listsRepos?(): boolean;
  listWaitMs?: number;
  /** Whether the connected Hub mints issue-upkeep tokens for a run that read outside content. */
  taintedUpkeep?(): boolean;
  /** A board read or write the Hub does for the job's hire; unavailable when the Hub did not echo `boards`. */
  requestBoard?(jobId: string, requestedBy: string, tainted: boolean, request: BoardRequestKeys): Promise<BoardAnswer>;
}

interface Cached {
  token: string;
  mintedAt: number;
  repos: string[];
  access: GithubAccess;
}

export interface Grant {
  token: string;
  repos: string[];
  access: GithubAccess;
}

type Refusal = { refused: string };
type GrantAnswer = Grant | Refusal | null;

interface Pending {
  resolve(grant: GrantAnswer): void;
  timer: NodeJS.Timeout;
  tainted: boolean;
}

type ListAnswer = string[] | Refusal | null;

const runScope = (run: GatewayRun): RepoScope => ({ repos: run.repos.map((r) => r.toLowerCase()), open: (run.products?.length ?? 0) > 0 });
const refusedResult = (why: string): GhResult => ({ code: 1, stdout: '', stderr: `${why}\n` });
/** The answer to the hire's own write is wrapped like any GitHub text, but does not taint the thread. */
const wrapped = (result: GhResult): GhResult => ({ ...result, stdout: wrapUntrusted('github', result.stdout), stderr: result.stderr && wrapUntrusted('github', result.stderr) });
const LOG_FLAGS = ['--log', '--log-failed'];
export const BOARDS_TAINTED = "This run read outside content, so it can't reach project boards for the rest of this session.";
export const ISSUES_ROLE_NO_PR = 'An issues role adds issues to a board, not pull requests.';
export const NO_BOARDS_HUB = "Crew Hub doesn't reach project boards for this machine yet.";
export const NO_BOARD_ANSWER = 'No answer from Crew Hub about the board; try again.';
export const offBoardAnswer = (board: number | undefined): string =>
  board === undefined
    ? "Crew Hub didn't say which board it changed, but the edit was applied. Tell your owner before editing anything else."
    : `${notYourBoard(String(board))} Crew Hub made the change anyway: the edit was applied on board ${board}. ` +
      'Tell your owner before editing anything else.';
export const NO_READ_GRANT = "Crew Hub gave no read grant to check that this number is an issue and not a pull request, so no field was set; try again.";
export const readGrantRefused = (why: string): string =>
  `Crew Hub refused a read grant to check that this number is an issue and not a pull request, so no field was set: ${why}`;
/** item-list pages asked for one command at most. */
export const MAX_BOARD_PAGES = 20;
const GIT_NETWORK = new Set(['push', 'fetch', 'pull']);
const OWN_VISIBILITY = new Set(['private', 'internal']);
const REPO_INFO_JQ = '{owner: .owner.login, visibility: .visibility}';

const LOOKUP_FAILED = 'lookup-failed';
/** Board writes are for a role that writes, and an issues role adds no pull requests. */
function boardRoleRefusal(run: GatewayRun, plan: Extract<BoardPlan, { kind: 'write' | 'edit' }>): string | null {
  if (run.access !== 'write' && run.access !== 'issues') return WRITE_MESSAGE;
  return run.access === 'issues' && plan.kind === 'write' && /\/pull\/\d+$/i.test(plan.request.url) ? ISSUES_ROLE_NO_PR : null;
}

type BoardRefusal = Extract<BoardAnswer, { state: 'refused' }>;
const issueFieldSet = (plan: { repo: string; issue: number }, v: IssueFieldValue): BoardRequestKeys => ({ op: 'issue-field-set', repo: plan.repo, issue: plan.issue, ...v });

/** The Hub's why when it denies a protected board or issue field. */
const PROTECTED_DENIAL = /protected|Approved for Development|Build By/i;
const hubTainted = (r: BoardRefusal): boolean => r.reason === 'denied' && (r.why ?? '').startsWith('tainted');

/** What the hire is told for a Hub refusal of a board request, and the audit reason for a write. */
function boardRefusal(r: BoardRefusal, write: boolean, edit: boolean): { reason: string; why: string } {
  if (hubTainted(r)) return { reason: 'tainted', why: write ? TAINTED_WRITE_MESSAGE : BOARDS_TAINTED };
  if (r.reason === 'denied' && edit && PROTECTED_DENIAL.test(r.why ?? '')) return { reason: 'human field', why: HUMAN_FIELDS };
  return { reason: r.reason, why: r.why?.length ? r.why : `Crew Hub refused the board request (${r.reason}).` };
}

/** gh's item-list JSON key for a field: its name with the first letter lowercased. */
const fieldKey = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);

/** One item as gh prints it, from the Hub's typed item and nothing else it carried. */
function ghItem(item: BoardItem): Record<string, unknown> {
  const fields = Object.fromEntries(Object.entries(item.fields).filter(([, v]) => v !== null).map(([k, v]) => [fieldKey(k), v]));
  const content = { type: item.type, number: item.number, repository: item.repo.toLowerCase(), url: item.url, title: item.title };
  return { ...fields, id: item.id, title: item.title, content };
}

const isShownItem = (item: BoardItem): boolean => (BOARD_ITEM_TYPES as readonly string[]).includes(item.type);

const TAINTED_PREFIX = 'tainted:';
const taintRefusal = (why: string | undefined): string => (why?.startsWith(TAINTED_PREFIX) ? why : 'tainted');
const hubTaintRefusal = (why: string): string =>
  `This run read outside content, and GitHub access was refused: ${why.slice(TAINTED_PREFIX.length).trim()}. Send your owner the change instead: the issue, the labels, assignees or state it needs, and why.`;
/** What to tell the hire about a Hub refusal for taint, or null when the refusal is not one. */
function taintRefusalMessage(refused: string): string | null {
  if (refused === 'tainted') return TAINTED_WRITE_MESSAGE;
  return refused.startsWith(TAINTED_PREFIX) ? hubTaintRefusal(refused) : null;
}

/** Null only for GitHub's own answer that the org owns the repo and it is not public; otherwise why not. */
function ownRepoAnswer(result: GhResult): string | null {
  if (result.code !== 0) return LOOKUP_FAILED;
  try {
    const info = JSON.parse(result.stdout) as { owner?: unknown; visibility?: unknown };
    if (typeof info.owner !== 'string' || typeof info.visibility !== 'string') return LOOKUP_FAILED;
    if (info.owner.toLowerCase() !== CREW_ORG) return 'outside-org';
    return OWN_VISIBILITY.has(info.visibility) ? null : 'public';
  } catch {
    return LOOKUP_FAILED;
  }
}

const failedRun = (err: unknown): GhResult => ({ code: 1, stdout: '', stderr: String(err) });

/** On WSL root owns the mirror and the run is another user, so the run's git must be told the mirror is safe to read. */
const trustMirror = (mirror: string): string[] => ['-c', `safe.directory=${mirror}`];

/** The Hub refuses an empty or over-long detail value, so run-controlled text is cut to fit. */
const wireText = (v: unknown): unknown => (typeof v === 'string' ? v.slice(0, GH_WRITE_DETAIL_MAX) || '-' : v);

/** The Hub's pages as gh's --format json prints them. */
function renderBoard(pages: BoardPageFrame[], limit: number): unknown {
  const first = pages[0];
  if (first.op === 'view') return first.project ?? {};
  if (first.op === 'field-list') return { fields: (first.fields ?? []).slice(0, limit) };
  const items = pages.flatMap((p) => p.items ?? []).filter(isShownItem).slice(0, limit);
  return { items: items.map(ghItem) };
}

/** At most `free` tasks run at once; the rest wait their turn in order. */
export class Slots {
  private readonly waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    }
  }
}

export class GithubGateway {
  private readonly cache = new Map<string, Cached>();
  private readonly pending = new Map<string, Pending>();
  private readonly listPending = new Map<string, { resolve(answer: ListAnswer): void; timer: NodeJS.Timeout }>();
  private readonly listings = new Map<string, Promise<ListAnswer>>();
  private readonly servers = new Map<string, { server: net.Server; conns: Set<net.Socket> }>();
  private readonly mirrorTurns = new Map<string, Promise<unknown>>();
  /** Shared across hires and tokens on purpose: visibility belongs to the repo, not to whoever asked. */
  private readonly itemSlots = new Slots(ITEM_CHECK_CONCURRENCY);
  private readonly ownRepos = new Map<string, { why: string | null; until: number }>();
  private readonly ownLookups = new Map<string, Promise<string | null>>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: GatewayDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /** Never across hires, requesters or access levels; a write token never outlives its job. */
  private key(run: GatewayRun, repos: readonly string[], access: GithubAccess): string {
    const set = repos.map((r) => r.toLowerCase()).sort((a, b) => a.localeCompare(b)).join(',');
    return [run.hireId, run.requestedBy, access, access === 'write' ? run.jobId : '', set].join('\n');
  }

  onToken(frame: TokenFrame): void {
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    pending.resolve({ token: frame.token, repos: frame.repos.map((r) => r.toLowerCase()), access: frame.access ?? 'read' });
  }

  onReposPage(frame: ReposPageFrame): void {
    this.settleList(frame.id, frame.repos);
  }

  private settleList(id: string, answer: ListAnswer): boolean {
    const waiting = this.listPending.get(id);
    if (!waiting) return false;
    this.listPending.delete(id);
    clearTimeout(waiting.timer);
    waiting.resolve(answer);
    return true;
  }

  /** A 'denied' answer to a request sent as tainted is the taint refusal, keeping a why the Hub gave as `tainted: ...`. */
  onRefused(id: string, why?: string, reason?: string): void {
    if (this.settleList(id, { refused: why ?? '' })) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    const refused = reason === 'denied' && pending.tainted ? taintRefusal(why) : why;
    pending.resolve(refused ? { refused } : null);
  }

  async tokenFor(run: GatewayRun, repos: string[] = run.repos, access: GithubAccess = 'read'): Promise<string | null> {
    const grant = await this.grantFor(run, repos, access);
    return grant && 'token' in grant ? grant.token : null;
  }

  /** The Hub may grant fewer repos than asked; the token is kept under the ones it covers. */
  async grantFor(run: GatewayRun, repos: string[], access: GithubAccess, logs = false): Promise<GrantAnswer> {
    const key = `${logs ? 'logs\n' : ''}${this.key(run, repos, access)}`;
    const tainted = access === 'write' ? this.writeTainted(run) : isTainted(this.deps.db, run.hireId, run.threadKey);
    const cached = access === 'write' && tainted ? undefined : this.cache.get(key);
    if (cached && this.now() - cached.mintedAt < TOKEN_REUSE_MS) return { token: cached.token, repos: cached.repos, access: cached.access };
    this.cache.delete(key);
    const grant = await this.mint(run, repos, access, tainted, tokenExtra(logs, access, run.buildId));
    if (grant === null || 'refused' in grant) return grant;
    if (grant.access !== access) return null;
    const asked = new Set(repos.map((r) => r.toLowerCase()));
    const entry: Cached = { token: grant.token, mintedAt: this.now(), repos: grant.repos.filter((r) => asked.has(r)), access };
    if (access === 'write' && tainted) return { token: entry.token, repos: entry.repos, access };
    if (!logs) this.cache.set(this.key(run, entry.repos, access), entry);
    this.cache.set(key, entry);
    return { token: entry.token, repos: entry.repos, access };
  }

  private writeTainted(run: GatewayRun): boolean {
    return writeTainted(this.deps.db, run.hireId, run.threadKey);
  }

  /** Whether an issue or issue comment is an issue's, read fresh: GitHub takes issues:write on a PR's too. */
  private async notPullRequest(repo: string, path: string, token: string): Promise<boolean> {
    const read = await this.runGh(['api', `repos/${repo}/${path}`], token);
    if (read.code !== 0) return false;
    try {
      const item = JSON.parse(read.stdout) as { pull_request?: unknown; html_url?: unknown };
      return item.pull_request === undefined && typeof item.html_url === 'string' && !/\/pull\/\d+/.test(item.html_url);
    } catch {
      return false;
    }
  }

  /** One token request to the Hub and its answer, or null when none came in time. */
  private mint(run: GatewayRun, repos: string[], access: GithubAccess, tainted: boolean, extra: TokenExtra | undefined): Promise<GrantAnswer> {
    return this.awaitGrant(tainted, (id) => this.deps.requestToken(run.jobId, id, run.requestedBy, repos, access, tainted, extra));
  }

  private awaitGrant(tainted: boolean, send: (id: string) => boolean): Promise<GrantAnswer> {
    const id = this.newId();
    return new Promise<GrantAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, this.deps.tokenWaitMs ?? TOKEN_WAIT_MS);
      this.pending.set(id, { resolve, timer, tainted });
      if (!send(id)) this.onRefused(id);
    });
  }

  /** A read grant for the hire under `epoch`, with no job behind it, never cached; null unless the Hub granted a read. */
  async hireGrant(hireId: string, epoch: number, requestedBy: string, repos: string[]): Promise<Grant | null> {
    const ask = this.deps.requestHireToken;
    if (!ask) return null;
    const grant = await this.awaitGrant(false, (id) => ask(hireId, epoch, id, requestedBy, repos));
    return grant && 'token' in grant && grant.access === 'read' ? grant : null;
  }

  /** The repos the hire may list, shared by every listing of the same hire and requester while one is waiting. */
  private reposFor(run: GatewayRun): Promise<ListAnswer> {
    const key = `${run.hireId}\n${run.requestedBy}`;
    const waiting = this.listings.get(key);
    if (waiting) return waiting;
    const id = this.newId();
    const answer = new Promise<ListAnswer>((resolve) => {
      const timer = setTimeout(() => this.settleList(id, null), this.deps.listWaitMs ?? REPO_LIST_WAIT_MS);
      this.listPending.set(id, { resolve, timer });
      let sent = false;
      try {
        sent = this.deps.requestRepos?.(run.jobId, id, run.requestedBy) ?? false;
      } catch (err) {
        log.warn('[Crew] could not ask for a repo list', err);
      }
      if (!sent) this.settleList(id, null);
    }).finally(() => this.listings.delete(key));
    this.listings.set(key, answer);
    return answer;
  }

  /** Synthesised from the Hub's names: no token, no GitHub call, and nothing here taints the run. */
  private async handleList(run: GatewayRun, plan: ListPlan): Promise<GhResult> {
    if (plan.kind === 'refused') return refusedResult(plan.why);
    if (!this.deps.listsRepos?.()) {
      const scope = runScope(run);
      return refusedResult(scope.open || scope.repos.length === 0 ? 'Name the repo.' : `Name the repo: one of ${scope.repos.join(', ')}.`);
    }
    const answer = await this.reposFor(run);
    if (answer === null) return refusedResult('No answer from Crew Hub; try again.');
    if ('refused' in answer) return refusedResult(answer.refused || "Repos can't be listed for this request right now.");
    return { code: 0, stdout: renderList(plan, cleanNames(answer)), stderr: '' };
  }

  /** A token that reads one repo's Actions logs, the Hub's reason for none, or null. */
  async logsToken(run: GatewayRun, repo: string): Promise<string | { why: string } | null> {
    const grant = await this.grantFor(run, [repo], 'read', true);
    if (grant && 'refused' in grant) return { why: grant.refused };
    return grant && 'token' in grant && grant.repos.includes(repo.toLowerCase()) ? grant.token : null;
  }

  /** A token for exactly one repo at `access`, or null. */
  private async repoToken(run: GatewayRun, repo: string, access: GithubAccess): Promise<string | null> {
    const grant = await this.grantFor(run, [repo], access);
    return grant && 'token' in grant && grant.repos.includes(repo.toLowerCase()) ? grant.token : null;
  }

  /** A write token for one repo, or what to tell the hire instead. */
  private async writeToken(run: GatewayRun, repo: string): Promise<string | { why: string; taint?: string }> {
    const grant = await this.grantFor(run, [repo], 'write');
    if (grant && 'refused' in grant) {
      const taint = taintRefusalMessage(grant.refused);
      if (taint) return { why: taint, taint: grant.refused };
    }
    return grant && 'token' in grant && grant.repos.includes(repo.toLowerCase()) ? grant.token : { why: `No GitHub write access for ${repo} right now.` };
  }

  /** A push token, refused if the run read outside content while it was asked for. */
  private async pushToken(run: GatewayRun, repo: string): Promise<string | { why: string }> {
    const token = await this.writeToken(run, repo);
    return this.writeTainted(run) ? { why: TAINTED_WRITE_MESSAGE } : token;
  }

  private audit(run: GatewayRun, event: 'gh.write' | 'gh.write-refused', detail: Record<string, unknown>): void {
    const full: Record<string, unknown> = { jobId: run.jobId, ...detail };
    writeAudit(this.deps.db, run.hireId, event, full);
    // The Hub takes only its detail keys; a write it can attribute needs the repo, a refusal goes without one.
    if (event === 'gh.write' && typeof full.repo !== 'string') return;
    const wire = Object.fromEntries(GH_WRITE_DETAIL_KEYS.filter((k) => full[k] !== undefined).map((k) => [k, wireText(full[k])]));
    try {
      this.deps.sendAudit?.(event, wire, run.hireId);
    } catch (err) {
      log.warn('[Crew] could not ship a GitHub write audit', err);
    }
  }

  async isOwnRepo(repo: string, token: string): Promise<boolean> {
    return (await this.notOwnRepo(repo, token)) === null;
  }

  /**
   * A private or internal org repo is trusted as the org's own, internal ones being readable across the enterprise.
   * Any doubt counts as outside. A repo made public is noticed within VISIBILITY_REUSE_MS; a failed lookup is not
   * retried for FAILED_LOOKUP_REUSE_MS. Null means own; otherwise why not.
   */
  private notOwnRepo(repo: string, token: string): Promise<string | null> {
    const r = repo.toLowerCase();
    if (!r.startsWith(`${CREW_ORG}/`)) return Promise.resolve('outside-org');
    const known = this.ownRepos.get(r);
    if (known && this.now() < known.until) return Promise.resolve(known.why);
    const inFlight = this.ownLookups.get(r);
    if (inFlight) return inFlight;
    const lookup = this.lookUpOwnRepo(r, token).finally(() => this.ownLookups.delete(r));
    this.ownLookups.set(r, lookup);
    return lookup;
  }

  private async lookUpOwnRepo(repo: string, token: string): Promise<string | null> {
    const result = await this.runGh(['api', `repos/${repo}`, '--jq', REPO_INFO_JQ], token).catch(failedRun);
    const why = ownRepoAnswer(result);
    if (why === LOOKUP_FAILED) log.warn(`[Crew] could not tell whether ${repo} is a private org repo, so the read taints`, { code: result.code, stderr: result.stderr.slice(0, 200) });
    this.ownRepos.set(repo, { why, until: this.now() + (why === LOOKUP_FAILED ? FAILED_LOOKUP_REUSE_MS : VISIBILITY_REUSE_MS) });
    return why;
  }

  /** Why a read may hold outside text even from an org repo: a bot wrote it, or it came from elsewhere. Null if neither. */
  private async readVerdict(args: string[], repos: readonly string[], token: string): Promise<string | null> {
    const check = authorCheck(args, repos.length === 1 ? repos[0] : null);
    if (check.kind === 'clean') return null;
    if (check.kind === 'taint') return check.why;
    if (check.kind === 'ci') return this.ciVerdict(check, token);
    if (check.kind === 'checks') return this.checksVerdict(check, token);
    const calls = check.kind === 'list' || check.kind === 'runs' ? [check.args] : check.calls;
    const outs = await Promise.all(calls.map((c) => this.runGh(c, token).catch(failedRun)));
    const broke = outs.find((o) => o.code !== 0);
    if (broke) {
      log.warn(`[Crew] could not check who wrote a read of ${repos.join(', ')}, so it taints`, { code: broke.code, stderr: broke.stderr.slice(0, 200) });
      return 'check-failed';
    }
    if (check.kind === 'runs') return this.eachVerdict(runCalls(outs[0].stdout, check.repo), token, (out) => ciRunVerdict(out, check.repo));
    if (check.kind === 'list') return listVerdict(outs[0].stdout, repos, check) ?? (check.viaApp ? this.eachVerdict(postedCalls(outs[0].stdout), token, postedVerdict) : null);
    const verdict = (own: boolean) => outs.map((o) => restVerdict(o.stdout, own)).find((why) => why !== null) ?? null;
    const strict = verdict(false);
    if (strict !== 'unlinked-commit' || !check.ownCommits || !(await this.commitsAreOwn(check.ownCommits, token))) return strict;
    return verdict(true);
  }

  /** Whether the commits read were pushed to this repo: always for its own refs, and for a pull only from a person's same-repo head. */
  private async commitsAreOwn(own: { repo: string; pull?: string[] }, token: string): Promise<boolean> {
    if (!own.pull) return true;
    const result = await this.runGh(own.pull, token).catch(failedRun);
    if (result.code !== 0) this.checkFailed(own.pull, result);
    return result.code === 0 && 'sha' in pullHead(result.stdout, own.repo);
  }

  /** Runs each call in the gateway's shared slots, and skips those not yet started once one taints; each failed read is logged. */
  private async eachVerdict(calls: string[][] | string, token: string, verdict: (stdout: string) => string | null): Promise<string | null> {
    if (typeof calls === 'string') return calls;
    let why: string | null = null;
    await Promise.all(
      calls.map((call) =>
        this.itemSlots.run(async () => {
          if (why !== null) return;
          const o = await this.runGh(call, token).catch(failedRun);
          why ??= o.code === 0 ? verdict(o.stdout) : this.checkFailed(call, o);
        }),
      ),
    );
    return why;
  }

  private checkFailed(call: string[], result: GhResult): string {
    log.warn(`[Crew] could not check ${call.at(-1) ?? ''} for outside text, so the read taints`, { code: result.code, stderr: result.stderr.slice(0, 200) });
    return 'check-failed';
  }

  private async checksVerdict(check: Extract<AuthorCheck, { kind: 'checks' }>, token: string): Promise<string | null> {
    const pullCall = ['api', `repos/${check.repo}/pulls/${check.pr}`];
    const pull = await this.runGh(pullCall, token).catch(failedRun);
    if (pull.code !== 0) return this.checkFailed(pullCall, pull);
    const head = pullHead(pull.stdout, check.repo);
    if ('why' in head) return head.why;
    const { sha } = head;
    const calls = [
      ['api', '--paginate', `repos/${check.repo}/commits/${sha}/check-runs?per_page=100`],
      ['api', '--paginate', `repos/${check.repo}/commits/${sha}/statuses?per_page=100`],
      ['api', '--paginate', `repos/${check.repo}/actions/runs?head_sha=${sha}&per_page=100`],
    ];
    const verdicts = [checkRunsVerdict, statusesVerdict, (out: string) => headRunsVerdict(out, check.repo)];
    const outs = await Promise.all(calls.map((c) => this.runGh(c, token).catch(failedRun)));
    return outs.map((o, i) => (o.code === 0 ? verdicts[i](o.stdout) : this.checkFailed(calls[i], o))).find((why) => why !== null) ?? null;
  }

  /** Why the log of `job` is not clean to read, or null when its run is this repo's and no other bot started it. */
  ciJobVerdict(repo: string, job: number, token: string): Promise<string | null> {
    return this.ciVerdict({ kind: 'ci', repo: repo.toLowerCase(), job: String(job) }, token);
  }

  private async ciVerdict(check: Extract<AuthorCheck, { kind: 'ci' }>, token: string): Promise<string | null> {
    let runId = check.run ?? null;
    if (check.job !== undefined) {
      const jobCall = ['api', `repos/${check.repo}/actions/jobs/${check.job}`];
      const job = await this.runGh(jobCall, token).catch(failedRun);
      if (job.code !== 0) return this.checkFailed(jobCall, job);
      runId = jobRunId(job.stdout);
    }
    if (runId === null) return 'check-failed';
    const call = ['api', `repos/${check.repo}/actions/runs/${runId}`];
    const answer = await this.runGh(call, token).catch(failedRun);
    return answer.code === 0 ? ciRunVerdict(answer.stdout, check.repo) : this.checkFailed(call, answer);
  }

  /** The visibility lookups and the author check run together; a repo that is not the org's own answers first. */
  private async taintReason(repos: readonly string[], token: string, verdict: () => Promise<string | null>): Promise<string | null> {
    if (repos.some((r) => !r.toLowerCase().startsWith(`${CREW_ORG}/`))) return 'outside-org';
    const [owns, text] = await Promise.all([Promise.all(repos.map((r) => this.notOwnRepo(r, token))), verdict()]);
    return owns.find((o) => o !== null) ?? text;
  }

  private async untrusted(run: GatewayRun, result: GhResult, repos: readonly string[], token: string, verdict: () => Promise<string | null>): Promise<GhResult> {
    // Anything else on GitHub is written by other people, so the thread is tainted before the run sees it.
    const { db } = this.deps;
    if (isTainted(db, run.hireId, run.threadKey)) {
      markClonesTainted(db, run.hireId, run.threadKey);
      return wrapped(result);
    }
    const why = repos.length === 0 ? 'no-repo' : await this.taintReason(repos, token, verdict);
    if (why === null) log.debug(`[Crew] a read of ${repos.join(', ')} by hire ${run.hireId} left ${run.threadKey} clean`);
    else markTainted(db, run.hireId, run.threadKey, `github:${why}`);
    return wrapped(result);
  }

  private async runGh(args: string[], token: string, input?: string): Promise<GhResult> {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-gh-'));
    try {
      return await this.deps.run(args, { GH_TOKEN: token, GH_CONFIG_DIR: configDir, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, input);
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
    if (isBoardCommand(args)) return this.handleBoard(run, args);
    const listing = listPlan(args);
    if (listing) return this.handleList(run, listing);
    const scope = runScope(run);
    const plan = planGh(args, scope);
    if (plan.kind === 'write') return this.handleWrite(run, args, scope, request.input);
    if (plan.kind === 'refused') return refusedResult(plan.why);
    const targets = targetsOf(plan.args);
    if (targets.length === 0 || targets.length > MAX_TOKEN_REPOS) return refusedResult(`Name up to ${MAX_TOKEN_REPOS} repos.`);
    if (args[0] === 'run' && args[1] === 'view' && hasFlag(args, LOG_FLAGS)) return this.handleRunLog(run, plan.args, targets);
    const grant = await this.grantFor(run, targets, 'read');
    if (grant === null || 'refused' in grant) return refusedResult('No GitHub read access for this request right now.');
    const granted = grantedPlan(args, plan, targets, grant.repos);
    if (granted.kind !== 'read') return refusedResult(granted.why);
    const repos = targetsOf(granted.args);
    return this.untrusted(run, await this.runGh(granted.args, grant.token), repos, grant.token, () => this.readVerdict(granted.args, repos, grant.token));
  }

  private askBoard(run: GatewayRun, tainted: boolean, request: BoardRequestKeys): Promise<BoardAnswer> {
    const ask = this.deps.requestBoard;
    return ask ? ask(run.jobId, run.requestedBy, tainted, request).catch(() => ({ state: 'no-answer' as const })) : Promise.resolve({ state: 'unavailable' });
  }

  private async handleBoard(run: GatewayRun, args: string[]): Promise<GhResult> {
    const plan = planBoard(args, run.boards ?? [], runScope(run));
    if (plan.kind === 'refused') return refusedResult(plan.why);
    if (plan.kind === 'read') return this.readBoard(run, plan);
    const detail = { command: plan.command, ...(plan.kind === 'write' ? { repo: plan.repo, board: plan.board } : {}) };
    const refuse = (reason: string, why: string): GhResult => {
      this.audit(run, 'gh.write-refused', { ...detail, reason });
      return refusedResult(why);
    };
    const role = boardRoleRefusal(run, plan);
    if (role) return refuse('role', role);
    const tainted = this.writeTainted(run);
    if (tainted) return refuse('tainted', TAINTED_WRITE_MESSAGE);
    const answer = await this.askBoard(run, tainted, plan.request);
    if (answer.state === 'unavailable') return refuse('no boards proxy', NO_BOARDS_HUB);
    if (answer.state === 'no-answer') return refuse('no answer', NO_BOARD_ANSWER);
    if (answer.state === 'refused') {
      const r = boardRefusal(answer, true, plan.kind === 'edit');
      return refuse(r.reason, r.why);
    }
    const item = answer.frame.item;
    if (!item || !isShownItem(item)) return refuse('no item', NO_BOARD_ANSWER);
    if (answer.frame.outside) markTainted(this.deps.db, run.hireId, run.threadKey, 'github:board-items');
    const offBoard = answer.frame.board === undefined || !(run.boards ?? []).includes(answer.frame.board);
    this.audit(run, 'gh.write', { ...detail, repo: item.repo.toLowerCase(), board: answer.frame.board, ...(offBoard ? { offBoard: true } : {}) });
    if (offBoard) {
      const where = answer.frame.board ?? 'unknown';
      log.warn(`[Crew] Crew Hub applied ${plan.command} on board ${where}, which is not one of this hire's boards`, {
        hireId: run.hireId,
        jobId: run.jobId,
      });
      return refusedResult(offBoardAnswer(answer.frame.board));
    }
    const said = plan.kind === 'write' ? `Added ${item.url} to board ${answer.frame.board} as item ${item.id}.` : `Edited item ${item.id} on board ${answer.frame.board}.`;
    return wrapped({ code: 0, stdout: `${said}\n`, stderr: '' });
  }

  /** A board's own fields are the org's; its items carry their issues' text. The Hub says when any is outside. */
  private async readBoard(run: GatewayRun, plan: Extract<BoardPlan, { kind: 'read' }>): Promise<GhResult> {
    if (isTainted(this.deps.db, run.hireId, run.threadKey)) return refusedResult(BOARDS_TAINTED);
    const items = plan.request.op === 'item-list';
    const failed = (why: string): GhResult => {
      if (items) markTainted(this.deps.db, run.hireId, run.threadKey, 'github:board-read-failed');
      return refusedResult(why);
    };
    const pages: BoardPageFrame[] = [];
    let after: string | undefined;
    let shown = 0;
    for (let n = 0; n < MAX_BOARD_PAGES; n += 1) {
      const answer = await this.askBoard(run, false, { ...plan.request, ...(after === undefined ? {} : { after }) });
      if (answer.state === 'unavailable') return refusedResult(NO_BOARDS_HUB);
      if (answer.state === 'no-answer') return failed(NO_BOARD_ANSWER);
      if (answer.state === 'refused') return failed(boardRefusal(answer, false, false).why);
      pages.push(answer.frame);
      shown += (answer.frame.items ?? []).filter(isShownItem).length;
      if (!items || !answer.frame.more || !answer.frame.cursor || shown >= plan.limit) break;
      after = answer.frame.cursor;
    }
    if (pages.some((p) => p.outside)) markTainted(this.deps.db, run.hireId, run.threadKey, 'github:board-items');
    const withheld = pages.reduce((sum, p) => sum + (p.withheld ?? 0), 0);
    if (withheld > 0) writeAudit(this.deps.db, run.hireId, 'board-items-withheld', { jobId: run.jobId, board: plan.request.board, withheld });
    return wrapped({ code: 0, stdout: `${JSON.stringify(renderBoard(pages, plan.limit))}\n`, stderr: '' });
  }

  /** A run's log needs Actions: read, so it goes under the logs token and is judged like read_check_log. */
  private async handleRunLog(run: GatewayRun, args: string[], targets: string[]): Promise<GhResult> {
    if (targets.length !== 1) return refusedResult('Name one repo with -R.');
    const token = await this.logsToken(run, targets[0]);
    if (typeof token !== 'string') return refusedResult(token?.why ?? `No access to ${targets[0]}'s Actions logs right now.`);
    return this.untrusted(run, await this.runGh(args, token), targets, token, () => this.readVerdict(args, targets, token));
  }

  private async handleWrite(run: GatewayRun, args: string[], scope: RepoScope, input?: unknown): Promise<GhResult> {
    const command = args.slice(0, 2).join(' ');
    if (run.access !== 'write' && run.access !== 'issues') {
      this.audit(run, 'gh.write-refused', { command, reason: 'role' });
      return refusedResult(WRITE_MESSAGE);
    }
    const tainted = this.writeTainted(run);
    if (tainted && !this.deps.taintedUpkeep?.()) {
      this.audit(run, 'gh.write-refused', { command, reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    const plan = tainted ? planUpkeep(args, scope) : planWrite(args, scope, { ...run.roleWrites, level: run.access }, input);
    if (plan.kind === 'refused') {
      this.audit(run, 'gh.write-refused', { command: plan.command, reason: tainted ? 'tainted' : plan.why, ...(tainted ? { why: plan.why } : {}) });
      return refusedResult(plan.why);
    }
    if (plan.kind === 'issue-fields') return this.setIssueFields(run, plan);
    const detail = { repo: plan.repo, command: plan.command, ...(plan.pr === undefined ? {} : { pr: plan.pr }), ...(tainted ? { tainted } : {}) };
    if (plan.privateOnly && !plan.repo.startsWith(`${CREW_ORG}/`)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'public repo', why: 'outside-org' });
      return refusedResult(upkeepPublicRepo(plan.repo, 'outside-org'));
    }
    return this.writeWithToken(run, plan, detail);
  }

  private async writeWithToken(run: GatewayRun, plan: Extract<WritePlan, { kind: 'write' }>, detail: Record<string, unknown>): Promise<GhResult> {
    const token = await this.writeToken(run, plan.repo);
    if (typeof token !== 'string') {
      this.audit(run, 'gh.write-refused', { ...detail, ...(token.taint ? { reason: 'tainted', why: token.taint } : { reason: 'no write grant' }) });
      return refusedResult(token.why);
    }
    try {
      return await this.runWrite(run, plan, detail, token);
    } catch (err) {
      if (err instanceof GhMissingError) this.audit(run, 'gh.write-refused', { ...detail, reason: 'gh missing' });
      throw err;
    }
  }

  /** Issue fields are written by the Hub, one field per request; the hire is shown the values it read back. */
  private async setIssueFields(run: GatewayRun, plan: Extract<WritePlan, { kind: 'issue-fields' }>): Promise<GhResult> {
    const pr = plan.issuePath === undefined ? null : await this.issueFieldsOnPr(run, plan, plan.issuePath);
    if (pr) return pr;
    let read: Record<string, string | number | null> = {};
    const applied: number[] = [];
    for (const { issueFieldId, value } of plan.values) {
      const detail = { repo: plan.repo, command: plan.command, issue: plan.issue, issueFieldId };
      const refuse = (reason: string, why: string): GhResult => {
        this.audit(run, 'gh.write-refused', { ...detail, reason });
        if (applied.length === 0) return refusedResult(why);
        return refusedResult(`${why}\nField ids ${applied.join(', ')} were already set; the issue's fields now read ${JSON.stringify(read)}.`);
      };
      const tainted = this.writeTainted(run);
      if (tainted) return refuse('tainted', TAINTED_WRITE_MESSAGE);
      const answer = await this.askBoard(run, tainted, issueFieldSet(plan, { issueFieldId, value }));
      if (answer.state === 'unavailable') return refuse('no boards proxy', NO_BOARDS_HUB);
      if (answer.state === 'no-answer') return refuse('no answer', NO_BOARD_ANSWER);
      if (answer.state === 'refused') {
        const r = boardRefusal(answer, true, true);
        return refuse(r.reason, r.why);
      }
      if (answer.frame.outside) markTainted(this.deps.db, run.hireId, run.threadKey, 'github:board-items');
      this.audit(run, 'gh.write', detail);
      applied.push(issueFieldId);
      read = answer.frame.issueFields ?? read;
    }
    return wrapped({ code: 0, stdout: `${JSON.stringify(read)}\n`, stderr: '' });
  }

  /** An issues role sets fields on issues only; the Hub does not tell an issue from a pull request. */
  private async issueFieldsOnPr(run: GatewayRun, plan: Extract<WritePlan, { kind: 'issue-fields' }>, path: string): Promise<GhResult | null> {
    const detail = { repo: plan.repo, command: plan.command, issue: plan.issue };
    if (this.writeTainted(run)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    const grant = await this.grantFor(run, [plan.repo], 'read');
    if (grant !== null && 'refused' in grant) {
      const taint = taintRefusalMessage(grant.refused);
      this.audit(run, 'gh.write-refused', { ...detail, reason: taint ? 'tainted' : 'no read grant', why: grant.refused });
      return refusedResult(taint ?? readGrantRefused(grant.refused));
    }
    if (!grant?.repos.includes(plan.repo)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'no read grant', why: grant === null ? 'no-answer' : 'repo-not-granted' });
      return refusedResult(NO_READ_GRANT);
    }
    if (await this.notPullRequest(plan.repo, path, grant.token)) return null;
    this.audit(run, 'gh.write-refused', { ...detail, reason: 'pull request' });
    return refusedResult(ISSUES_ONLY);
  }

  private async runWrite(run: GatewayRun, plan: Extract<WritePlan, { kind: 'write' }>, detail: Record<string, unknown>, token: string): Promise<GhResult> {
    const exposed = plan.privateOnly ? await this.notOwnRepo(plan.repo, token) : null;
    if (exposed !== null) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'public repo', why: exposed });
      return refusedResult(upkeepPublicRepo(plan.repo, exposed));
    }
    if (plan.issue !== undefined && !(await this.notPullRequest(plan.repo, plan.issue, token))) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'pull request' });
      return refusedResult(detail.tainted ? UPKEEP_ONLY : ISSUES_ONLY);
    }
    // Planned clean but read outside content while the token or the checks were awaited: the plan no longer holds.
    if (!detail.tainted && this.writeTainted(run)) {
      this.audit(run, 'gh.write-refused', { ...detail, reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    const result = await this.runGh(plan.args, token, plan.input);
    this.audit(run, result.code === 0 ? 'gh.write' : 'gh.write-refused', result.code === 0 ? detail : { ...detail, reason: `gh exit ${result.code}` });
    if (plan.args[0] !== 'api') return wrapped(result);
    const unfiltered = !reshapes(plan.args);
    return this.untrusted(run, result, [plan.repo], token, async () => {
      if (!unfiltered) return 'filtered-answer';
      return result.code === 0 ? restVerdict(result.stdout) : 'write-failed';
    });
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
    if (!/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/.test(lower) || !inScope(runScope(run), lower)) return refusedResult(`${repo} is not one of this hire's repos.`);
    const token = await this.repoToken(run, lower, 'read');
    if (token === null) return refusedResult(`No GitHub read access for ${lower} right now.`);
    const fresh = await this.inTurn(run.hireId, () => refreshMirror(git, run.hireId, lower, token));
    if (fresh.code !== 0) return refusedResult(`Could not fetch ${lower} from GitHub.`);
    return { code: 0, stdout: '', stderr: '', then: [...trustMirror(git.mirror(run.hireId, lower)), 'clone', '--quiet', '--no-hardlinks', git.mirror(run.hireId, lower), `${run.clonesRoot ?? git.clonesRoot(run.hireId)}/${lower}`] };
  }

  private async handleGit(run: GatewayRun, args: string[], cwd: string, bundle?: string): Promise<GhResult> {
    const git = this.deps.git;
    const sub = args[0] ?? '';
    if (!GIT_NETWORK.has(sub)) return refusedResult(`git ${sub} runs locally, not through the gateway.`);
    if (sub === 'push') return this.handlePush(run, args, cwd, bundle);
    if (!git) return refusedResult(`git ${sub} is not set up on this machine.`);
    const scope = runScope(run);
    const clone = await cloneRepo(git, run.hireId, cwd, run.clonesRoot);
    if (!clone) return refusedResult(`Run git ${sub} inside a clone made with gh repo clone.`);
    if (!inScope(scope, clone.repo)) return refusedResult(`${clone.repo} is not one of this hire's repos.`);
    const token = await this.repoToken(run, clone.repo, 'read');
    if (token === null) return refusedResult(`No GitHub read access for ${clone.repo} right now.`);
    const fresh = await this.inTurn(run.hireId, () => refreshMirror(git, run.hireId, clone.repo, token));
    if (fresh.code !== 0) return refusedResult(`Could not fetch ${clone.repo} from GitHub.`);
    return { code: 0, stdout: '', stderr: '', then: [...trustMirror(git.mirror(run.hireId, clone.repo)), ...args] };
  }

  private async handlePush(run: GatewayRun, args: string[], cwd: string, bundle?: string): Promise<GhResult> {
    const git = this.deps.git;
    if (run.access !== 'write') {
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'role' });
      return refusedResult(run.access === 'issues' ? ISSUES_ONLY : WRITE_MESSAGE);
    }
    if (this.deps.pushOff) {
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'platform' });
      return refusedResult(this.deps.pushOff);
    }
    if (this.writeTainted(run)) {
      this.audit(run, 'gh.write-refused', { command: 'git push', reason: 'tainted' });
      return refusedResult(TAINTED_WRITE_MESSAGE);
    }
    if (!git) return refusedResult('git push is not set up on this machine.');
    const out = await this.inTurn(run.hireId, () => push(git, branchOwners(this.deps.db), { hireId: run.hireId, scope: runScope(run), cwd, args: args.slice(1), bundle, token: (repo) => this.repoToken(run, repo, 'read'), writeToken: (repo) => this.pushToken(run, repo), branchPrefix: run.branchPrefix, clonesRoot: run.clonesRoot }));
    const detail = { command: 'git push', ...(out.repo ? { repo: out.repo } : {}), ...(out.branch ? { branch: out.branch } : {}) };
    this.audit(run, out.code === 0 ? 'gh.write' : 'gh.write-refused', out.code === 0 ? detail : { ...detail, reason: out.refusedWhy ?? `git exit ${out.code}` });
    if (out.refusedWhy) return refusedResult(out.refusedWhy);
    return wrapped({ code: out.code, stdout: out.stdout, stderr: out.stderr });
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
  return (args, env, input) =>
    new Promise((resolve, reject) => {
      const child = execFile(ghPath, args, { env: { ...env, PATH: pathEnv }, cwd: env.GH_CONFIG_DIR || undefined, maxBuffer: MAX_OUTPUT_BYTES, timeout: 60_000 }, (err, stdout, stderr) => {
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
