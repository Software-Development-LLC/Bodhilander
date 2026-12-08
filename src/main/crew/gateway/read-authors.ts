/** Whether a read of an org repo returned text written by a bot or quoted from elsewhere. */
import { flagName, flagValues, ODD_ENDPOINT, positionals } from './argv';

export type AuthorCheck =
  | { kind: 'clean' }
  | { kind: 'taint'; why: string }
  /** CI output, clean only when the run that made it is this repo's and no bot but the Crew App started it. */
  | { kind: 'ci'; repo: string; run?: string; job?: string }
  /** Raw REST answers to scan for a bot author. `ownCommits` says their commits were pushed to this repo, once `pull`, if given, shows a person's same-repo head. */
  | { kind: 'rest'; calls: string[][]; ownCommits?: { repo: string; pull?: string[] } }
  /**
   * The same list or search again, answering each item's repo and, unless `authors` is false, its author.
   * `bots` says which bots' items may come back; `viaApp` that each item must be asked over REST who posted it.
   */
  | { kind: 'list'; args: string[]; authors: boolean; bots: BotsAllowed; viaApp: boolean }
  /** The same run list again with RUN_SLACK more runs, so a run gh printed stays in the window unless more than that start between the two. */
  | { kind: 'runs'; args: string[]; repo: string }
  /**
   * A pull request's checks, clean only when a person opened it from this repo, Actions or the Crew App made every check,
   * and every Actions run on the head passes as it would in `run list`.
   * The head is read after gh printed, so a push between the two is judged on the newer commit.
   */
  | { kind: 'checks'; repo: string; pr: string };

export type BotsAllowed = 'any' | 'templated' | 'none';

/**
 * The Crew GitHub App writes everything a hire writes, as `<slug>[bot]` over REST and `app/<slug>` in gh's JSON.
 * This is the slug of app 5990827, which the Hub's `github.appId` mints tokens from; another app's writes taint.
 */
export const CREW_APP_SLUG = 'bodhi-crew';
export const CREW_APP_LOGINS = new Set([`${CREW_APP_SLUG}[bot]`, `app/${CREW_APP_SLUG}`]);
/** Our own review bots, trusted like an org member though their comments can quote the code they analysed; they never start a clean CI run. */
export const REVIEW_APP_SLUGS = new Set(['bodhi-sonarqube']);
const REVIEW_APP_LOGINS = new Set([...REVIEW_APP_SLUGS].flatMap((slug) => [`${slug}[bot]`, `app/${slug}`]));
const WRITER_LOGINS = new Set([...CREW_APP_LOGINS, ...REVIEW_APP_LOGINS]);
const WRITER_SLUGS = new Set([CREW_APP_SLUG, ...REVIEW_APP_SLUGS]);
const CREW_SLUGS = new Set([CREW_APP_SLUG]);

const REPO_PATH = String.raw`^\/?repos\/([^/?#]+\/[^/?#]+)\/`;
const PATH_END = String.raw`\/?(?:[?#].*)?$`;
const ISSUES = String.raw`issues(?:\/\d+(?:\/(?:comments|events))?|\/(?:comments|events)(?:\/\d+)?)?`;
const PULLS = String.raw`pulls(?:\/\d+(?:\/(?:reviews(?:\/\d+(?:\/comments)?)?|comments|commits))?|\/comments(?:\/\d+)?)?`;
const FILES = String.raw`readme(?:\/[^?#]*)?|contents(?:\/[^?#]*)?|commits(?:\/[^/?#]+)?|git\/[^?#]+|branches(?:\/[^?#]+)?|compare\/[^?#]+|releases(?:\/[^?#]+)?`;
/** The only api paths whose answer can leave the thread clean, once no bot wrote it. */
const ALLOWED_API = new RegExp(`${REPO_PATH}(?:${ISSUES}|${PULLS}|${FILES})${PATH_END}`, 'i');
const CI_LOGS = new RegExp(`${REPO_PATH}actions\\/(?:runs\\/(\\d+)(?:\\/attempts\\/\\d+)?|jobs\\/(\\d+))\\/logs${PATH_END}`, 'i');
/** Output-shaping flags dropped from a re-run, so it answers plain JSON; the boolean ones take no value. */
const RESHAPE_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json', '-H', '--header', '-p', '--preview']);
const RESHAPE_SWITCHES = new Set(['-i', '--include', '--silent', '--verbose']);
const OUTPUT_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-p', '--preview', '--cache', '-X', '--method', '-q', '--jq', '-t', '--template', '-f', '--raw-field', '-F', '--field', '--input']);
const LISTS = new Set(['issue list', 'pr list', 'search issues', 'search prs', 'search commits']);
const BOT_HARMLESS_LISTS = new Set(['issue list', 'pr list']);
const POSTED_LISTS = new Set(['issue list', 'pr list', 'search issues', 'search prs']);
const NO_TEXT_FIELDS = new Set(['number', 'state', 'url', 'author']);
/**
 * Dependabot builds its pr titles, branches and labels from a template, so only those of its fields may come back.
 * The package names in them come from upstream, but only for packages the repo's own manifests already name.
 */
const TEMPLATED_FIELDS = new Set([...NO_TEXT_FIELDS, 'title', 'headRefName', 'labels']);
const TEMPLATED_BOTS = new Set(['app/dependabot', 'dependabot[bot]']);
const CLEAN = new Set(['label list', 'repo view']);
/** Run fields with no text a run's trigger chose; a workflow's name can come from a fork's own workflow file. */
const RUN_FIELDS = new Set(['databaseId', 'number', 'status', 'conclusion', 'createdAt', 'startedAt', 'updatedAt', 'url', 'attempt', 'headSha', 'event', 'workflowDatabaseId']);
/** Check fields with no text the check's app chose; `link` is a url the app picks. */
const CHECK_FIELDS = new Set(['bucket', 'state', 'startedAt', 'completedAt', 'event']);
const TRUSTED_CHECK_APPS = new Set(['github-actions', CREW_APP_SLUG]);
/** Release fields with no prose; a tag name is a ref, held to git's ref grammar like the branch names a hire already reads. */
const RELEASE_FIELDS = new Set(['tagName', 'publishedAt', 'isLatest', 'isDraft', 'isPrerelease', 'createdAt']);
const RELEASE_FILTERS = new Set(['--exclude-drafts', '--exclude-pre-releases']);
const LIMIT_FLAGS = new Set(['-L', '--limit']);
const ORDER_FLAGS = new Set(['-O', '--order']);
const JOB_FLAGS = new Set(['-j', '--job']);
const NESTED_AUTHORS = /(^|,)\s*(comments|reviews|latestReviews|commits)\s*(,|$)/;
const ITEM_REPO = /^https:\/\/(?:github\.com|api\.github\.com\/repos)\/([^/]+\/[^/?#]+)\//i;
const ITEM_NUMBER = /^https:\/\/(?:github\.com|api\.github\.com\/repos)\/([^/]+\/[^/?#]+)\/(?:issues|pulls?)\/(\d+)$/i;
/** Each item is asked once over REST, so a longer list taints rather than fan out further. */
export const MAX_ITEM_CHECKS = 30;
export const RUN_SLACK = 5;

const normalPath = (a: string): string => a.replace(/\/{2,}/g, '/');
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** Whether an api call's flags change what it prints, so its answer is not the raw JSON. */
export const reshapes = (args: string[]): boolean => args.some((a) => RESHAPE_FLAGS.has(flagName(a)) || RESHAPE_SWITCHES.has(a));

function withoutFlags(args: string[], valued: Set<string>, switches: Set<string> = new Set()): string[] {
  const out: string[] = [];
  let skipValue = false;
  for (const a of args) {
    const name = flagName(a);
    if (skipValue) skipValue = false;
    else if (valued.has(name)) skipValue = name === a;
    else if (!switches.has(a)) out.push(a);
  }
  return out;
}

const apiEndpoint = (args: string[]): string => positionals(args.slice(1), API_VALUE_FLAGS).map(normalPath)[0] ?? '';

const OUTSIDE_ENDPOINT: AuthorCheck = { kind: 'taint', why: 'outside-endpoint' };
const UNCHECKED: AuthorCheck = { kind: 'taint', why: 'unchecked-read' };

function apiCheck(args: string[]): AuthorCheck {
  const endpoint = apiEndpoint(args);
  if (ODD_ENDPOINT.test(endpoint)) return OUTSIDE_ENDPOINT;
  const logs = CI_LOGS.exec(endpoint);
  if (logs) return { kind: 'ci', repo: logs[1].toLowerCase(), run: logs[2], job: logs[3] };
  if (!ALLOWED_API.test(endpoint)) return OUTSIDE_ENDPOINT;
  const calls = [withoutFlags(args, RESHAPE_FLAGS, RESHAPE_SWITCHES)];
  const ownCommits = ownCommitsOf(endpoint, args);
  return ownCommits ? { kind: 'rest', calls, ownCommits } : { kind: 'rest', calls };
}

const FIELD_FLAGS = new Set(['-f', '--raw-field', '-F', '--field']);
const COMMIT_READ = new RegExp(String.raw`${REPO_PATH}(?:branches(?:\/[^?#]+)?|commits(?:\/([^/?#]+))?|compare\/([^?#]+)|pulls\/(\d+)\/commits)${PATH_END}`, 'i');
/** A plain branch or tag name; a sha, `owner:ref`, a pull's ref or a revision suffix can name a fork's commit through this repo. */
const ownRef = (ref: string): boolean => /^[\w./-]+$/.test(ref) && !/^[0-9a-f]{7,40}$/i.test(ref) && !/^(?:refs\/)?pull\//i.test(ref);

function ownCommitsOf(endpoint: string, args: string[]): { repo: string; pull?: string[] } | null {
  const m = COMMIT_READ.exec(endpoint);
  if (!m || flagValues(args, FIELD_FLAGS).length > 0) return null;
  const repo = m[1].toLowerCase();
  const shas = [...endpoint.matchAll(/[?&]sha=([^&#]*)/g)].map((q) => q[1]);
  if (m[4] !== undefined) return { repo, pull: ['api', `repos/${repo}/pulls/${m[4]}`] };
  if (m[3] !== undefined) return m[3].split(/\.{2,3}/).every(ownRef) ? { repo } : null;
  return (m[2] === undefined || ownRef(m[2])) && shas.length <= 1 && shas.every(ownRef) ? { repo } : null;
}

const JSON_FLAG = new Set(['--json']);

function releaseCheck(rest: string[], repo: string): AuthorCheck {
  const [tag, ...more] = positionals(rest);
  if (more.length > 0) return UNCHECKED;
  return { kind: 'rest', calls: [['api', tag === undefined ? `repos/${repo}/releases/latest` : `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]] };
}

function itemNumber(rest: string[]): string | null {
  const [selector, ...more] = positionals(rest);
  if (selector === undefined || more.length > 0) return null;
  const hash = selector.lastIndexOf('#');
  const n = selector.slice(hash + 1);
  if (!/^\d+$/.test(n)) return null;
  return hash <= 0 || REPO_NAME.test(selector.slice(0, hash)) ? n : null;
}

const jsonFields = (rest: string[]): string[] => flagValues(rest, JSON_FLAG).flatMap((f) => f.split(',')).map((f) => f.trim());

/** Whether a command asked only for fields in `safe`; with no `--json` it prints text. */
function onlyFields(rest: string[], safe: Set<string>): boolean {
  const fields = jsonFields(rest);
  return fields.length > 0 && fields.every((f) => safe.has(f));
}

/**
 * REST lists releases newest first by creation, as gh's GraphQL CREATED_AT order does, so the newest 100 cover an unfiltered list of up to 100.
 * gh drops drafts and pre-releases after fetching and pages on to fill the limit, which can reach past those 100.
 */
function releaseListCheck(rest: string[], repo: string): AuthorCheck {
  if (onlyFields(rest, RELEASE_FIELDS)) return { kind: 'clean' };
  const [limit = '30', ...more] = flagValues(rest, LIMIT_FLAGS);
  if (rest.some((a) => RELEASE_FILTERS.has(flagName(a))) || more.length > 0 || !/^\d+$/.test(limit) || Number(limit) > 100 || flagValues(rest, ORDER_FLAGS).some((o) => o !== 'desc')) return UNCHECKED;
  return { kind: 'rest', calls: [['api', `repos/${repo}/releases?per_page=100`]] };
}

/** The re-run is a second query, so an item that moves out of a `-L` window between the two is not seen. */
function listCheck(args: string[], command: string, rest: string[]): AuthorCheck {
  if (flagValues(rest, JSON_FLAG).some((f) => NESTED_AUTHORS.test(f))) return UNCHECKED;
  const fields = jsonFields(rest);
  const text = fields.length === 0 || fields.some((f) => !NO_TEXT_FIELDS.has(f));
  return { kind: 'list', args: [...withoutFlags(args, OUTPUT_FLAGS), '--json', 'author,url'], authors: true, bots: botsAllowed(command, fields, text), viaApp: text && POSTED_LISTS.has(command) };
}

/** With no `--json`, a list prints titles, so it is read as asking for text. */
function botsAllowed(command: string, fields: string[], text: boolean): BotsAllowed {
  if (BOT_HARMLESS_LISTS.has(command) && !text) return 'any';
  if (command === 'pr list' && fields.every((f) => TEMPLATED_FIELDS.has(f))) return 'templated';
  return 'none';
}

/** A run's annotations are written by its own steps, as its logs are, so both are judged by the run. */
const RERUN_DROPS = new Set([...OUTPUT_FLAGS, ...LIMIT_FLAGS]);

function runListCheck(args: string[], rest: string[], repo: string): AuthorCheck {
  if (onlyFields(rest, RUN_FIELDS)) return { kind: 'clean' };
  const [limit = '20', ...more] = flagValues(rest, LIMIT_FLAGS);
  if (more.length > 0 || !/^\d+$/.test(limit)) return UNCHECKED;
  return { kind: 'runs', args: [...withoutFlags(args, RERUN_DROPS), '-L', String(Number(limit) + RUN_SLACK), '--json', 'databaseId'], repo: repo.toLowerCase() };
}

function runViewCheck(rest: string[], repo: string): AuthorCheck {
  const [job, ...moreJobs] = flagValues(rest, JOB_FLAGS);
  const [run, ...more] = positionals(rest);
  if (moreJobs.length > 0 || more.length > 0) return UNCHECKED;
  if (job !== undefined) return /^\d+$/.test(job) ? { kind: 'ci', repo: repo.toLowerCase(), job } : UNCHECKED;
  return run !== undefined && /^\d+$/.test(run) ? { kind: 'ci', repo: repo.toLowerCase(), run } : UNCHECKED;
}

/** What must be checked before a read of `repo` can leave the thread clean. */
export function authorCheck(args: string[], repo: string | null): AuthorCheck {
  const [group = '', sub = '', ...rest] = args;
  if (group === 'api') return apiCheck(args);
  const command = `${group} ${sub}`;
  if (CLEAN.has(command)) return { kind: 'clean' };
  if (LISTS.has(command)) return listCheck(args, command, rest);
  if (command === 'search code') return { kind: 'list', args: [...withoutFlags(args, OUTPUT_FLAGS), '--json', 'url'], authors: false, bots: 'any', viaApp: false };
  if (repo === null) return UNCHECKED;
  if (command === 'release view') return releaseCheck(rest, repo);
  if (command === 'run view') return runViewCheck(rest, repo);
  if (command === 'release list') return releaseListCheck(rest, repo);
  if (command === 'run list') return runListCheck(args, rest, repo);
  if (command === 'pr checks' && onlyFields(rest, CHECK_FIELDS)) return { kind: 'clean' };
  const n = itemNumber(rest);
  if (n === null) return UNCHECKED;
  if (command === 'pr checks') return { kind: 'checks', repo: repo.toLowerCase(), pr: n };
  return itemCheck(command, rest, repo, n);
}

function itemCheck(command: string, rest: string[], repo: string, n: string): AuthorCheck {
  const issue = [['api', `repos/${repo}/issues/${n}`]];
  const comments = [['api', '--paginate', `repos/${repo}/issues/${n}/comments`]];
  const commits = [['api', '--paginate', `repos/${repo}/pulls/${n}/commits`]];
  const ownCommits = { repo: repo.toLowerCase(), pull: ['api', `repos/${repo}/pulls/${n}`] };
  if (command === 'issue view') return { kind: 'rest', calls: [...issue, ...comments] };
  if (command === 'pr diff') return { kind: 'rest', calls: [...issue, ...commits], ownCommits };
  if (command === 'pr view') {
    const withCommits = flagValues(rest, JSON_FLAG).some((f) => /(^|,)\s*commits\s*(,|$)/.test(f)) ? commits : [];
    const calls = [...issue, ...comments, ['api', '--paginate', `repos/${repo}/pulls/${n}/comments`], ['api', '--paginate', `repos/${repo}/pulls/${n}/reviews`], ...withCommits];
    return withCommits.length > 0 ? { kind: 'rest', calls, ownCommits } : { kind: 'rest', calls };
  }
  return UNCHECKED;
}

/** The index just past the object or array opening at `start`, or -1 if it never closes. */
function valueEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (escaped) escaped = false;
    else if (inString) {
      escaped = c === '\\';
      inString = c !== '"';
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') depth -= 1;
    if (depth === 0) return i + 1;
  }
  return -1;
}

const nextValue = (text: string, from: number): number => {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
};

/** Each top-level JSON object or array in `text`, which `--paginate` prints back to back; null if anything else is there. */
function jsonValues(text: string): unknown[] | null {
  const out: unknown[] = [];
  let i = nextValue(text, 0);
  while (i < text.length) {
    if (text[i] !== '{' && text[i] !== '[') return null;
    const end = valueEnd(text, i);
    if (end === -1) return null;
    try {
      out.push(JSON.parse(text.slice(i, end)));
    } catch {
      return null;
    }
    i = nextValue(text, end);
  }
  return out.length > 0 ? out : null;
}

/** An actor flagged as a bot that is not one of `trusted`. A bot with no login is never trusted. */
function untrustedBot(actor: Record<string, unknown>, trusted: ReadonlySet<string> = WRITER_LOGINS): boolean {
  const login = typeof actor.login === 'string' ? actor.login.toLowerCase() : null;
  const bot = actor.type === 'Bot' || actor.is_bot === true || (login !== null && (login.endsWith('[bot]') || login.startsWith('app/')));
  return bot && (login === null || !trusted.has(login));
}

/** A person's text posted through another app, such as an issue tracker sync, is that app's text. */
function viaOtherApp(o: Record<string, unknown>, trusted: ReadonlySet<string> = WRITER_SLUGS): boolean {
  const app = o.performed_via_github_app as { slug?: unknown } | null | undefined;
  return !!app && !trusted.has(app.slug as string);
}

const isCommit = (o: Record<string, unknown>): boolean => typeof o.sha === 'string' && typeof o.commit === 'object' && o.commit !== null;
/** A user, or a comment's or review's author, GitHub could not name, such as a deleted account, is not a person. */
const unnamedAuthor = (o: Record<string, unknown>): boolean => o.user === null || (o.author === null && !isCommit(o));
/** A commit whose email links to no account; it is a writer's only when the commit was pushed to this repo. */
const unlinkedCommit = (o: Record<string, unknown>): boolean => isCommit(o) && o.author === null;

function holds(value: unknown, found: (o: Record<string, unknown>) => boolean): boolean {
  if (Array.isArray(value)) return value.some((v) => holds(v, found));
  if (value === null || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return found(o) || Object.values(o).some((v) => holds(v, found));
}

const holdsBot = (value: unknown): boolean => holds(value, (o) => untrustedBot(o) || viaOtherApp(o));
const holdsNonCrewBot = (value: unknown): boolean => holds(value, (o) => untrustedBot(o, CREW_APP_LOGINS) || viaOtherApp(o, CREW_SLUGS));

/** Why a REST answer may hold outside text; with `ownCommits`, its commits were pushed to this repo, so only a writer made them. */
export function restVerdict(stdout: string, ownCommits = false): 'unreadable' | 'bot' | 'unnamed-author' | 'unlinked-commit' | null {
  const values = jsonValues(stdout);
  if (values === null) return 'unreadable';
  if (values.some(holdsBot)) return 'bot';
  if (values.some((v) => holds(v, unnamedAuthor))) return 'unnamed-author';
  return !ownCommits && values.some((v) => holds(v, unlinkedCommit)) ? 'unlinked-commit' : null;
}

type Run = { actor?: unknown; triggering_actor?: unknown; head_repository?: { full_name?: unknown } | null };

/** A workflow run is clean only if this repo's own code ran and a named person or the Crew App started it. */
function runVerdict(run: unknown, repo: string): string | null {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) return 'unreadable';
  if (holdsNonCrewBot(run)) return 'bot';
  const r = run as Run;
  if (r.actor === null || r.triggering_actor === null) return 'unnamed-author';
  const head = r.head_repository?.full_name;
  return typeof head === 'string' && head.toLowerCase() === repo ? null : 'outside-run';
}

export function ciRunVerdict(stdout: string, repo: string): string | null {
  const values = jsonValues(stdout);
  return values?.length === 1 ? runVerdict(values[0], repo) : 'unreadable';
}

/** Every Actions run on a pull's head, judged as `run list` judges each, so both reads of one run agree. */
export function headRunsVerdict(stdout: string, repo: string): string | null {
  const runs = jsonValues(stdout)?.map((p) => (p as { workflow_runs?: unknown } | null)?.workflow_runs);
  if (!runs?.every(Array.isArray)) return 'unreadable';
  return (runs as unknown[][]).flat().map((r) => runVerdict(r, repo)).find((why) => why !== null) ?? null;
}

/** The run a job belongs to, from GitHub's answer for that job. */
export function jobRunId(stdout: string): string | null {
  try {
    const id = (JSON.parse(stdout) as { run_id?: unknown }).run_id;
    return typeof id === 'number' && Number.isInteger(id) ? String(id) : null;
  } catch {
    return null;
  }
}

const itemRepo = (url: unknown): string | null => (typeof url === 'string' ? (ITEM_REPO.exec(url)?.[1].toLowerCase() ?? null) : null);

const templatedBot = (author: unknown): boolean => {
  const login = (author as { login?: unknown } | null)?.login;
  return typeof login === 'string' && TEMPLATED_BOTS.has(login.toLowerCase());
};

type ListItem = { author?: unknown; url?: unknown } | null;

/** Why a re-run list answer may hold outside text: an item from another repo, or one a bot wrote where that matters. */
export function listVerdict(stdout: string, repos: readonly string[], check: { authors: boolean; bots: BotsAllowed }): string | null {
  let items: unknown;
  try {
    items = JSON.parse(stdout);
  } catch {
    return 'unreadable';
  }
  if (!Array.isArray(items)) return 'unreadable';
  const fields = items as ListItem[];
  if (!fields.every((item) => repos.includes(itemRepo(item?.url) ?? ''))) return 'outside-item';
  if (!check.authors || check.bots === 'any') return null;
  if (!fields.every((item) => typeof (item?.author as { login?: unknown } | null | undefined)?.login === 'string')) return 'unnamed-author';
  const person = (author: unknown): boolean => !!author && typeof (author as { login?: unknown }).login === 'string' && !untrustedBot(author as Record<string, unknown>);
  return fields.every((item) => person(item?.author) || (check.bots === 'templated' && templatedBot(item?.author))) ? null : 'bot';
}

/** The REST reads that say whether another app posted each item of a list `listVerdict` passed, or why they cannot be made. */
export function postedCalls(stdout: string): string[][] | string {
  const items = (JSON.parse(stdout) as ListItem[]).filter((item) => !templatedBot(item?.author));
  if (items.length > MAX_ITEM_CHECKS) return 'too-many-items';
  const calls: string[][] = [];
  for (const item of items) {
    const m = typeof item?.url === 'string' ? ITEM_NUMBER.exec(item.url) : null;
    if (!m) return 'unchecked-item';
    calls.push(['api', `repos/${m[1].toLowerCase()}/issues/${m[2]}`]);
  }
  return calls;
}

/** Why one item's REST answer may hold outside text: not one JSON object, or another app posted it. */
export function postedVerdict(stdout: string): string | null {
  const values = jsonValues(stdout);
  const item = values?.length === 1 ? values[0] : null;
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return 'unreadable';
  return viaOtherApp(item as Record<string, unknown>) ? 'via-app' : null;
}

/** The REST reads of each run a `run list` re-run answered, or why they cannot be made. */
export function runCalls(stdout: string, repo: string): string[][] | string {
  let runs: unknown;
  try {
    runs = JSON.parse(stdout);
  } catch {
    return 'unreadable';
  }
  if (!Array.isArray(runs)) return 'unreadable';
  if (runs.length > MAX_ITEM_CHECKS + RUN_SLACK) return 'too-many-items';
  const ids = runs.map((r) => (r as { databaseId?: unknown } | null)?.databaseId);
  if (!ids.every((id) => typeof id === 'number' && Number.isInteger(id))) return 'unreadable';
  return ids.map((id) => ['api', `repos/${repo}/actions/runs/${id as number}`]);
}

type Pull = { user?: unknown; head?: { sha?: unknown; repo?: { full_name?: unknown } | null } | null } | null;

/** The commit a pull request's checks ran on, or why its checks carry outside text: who opened it, or where its head is. */
export function pullHead(stdout: string, repo: string): { sha: string } | { why: string } {
  const values = jsonValues(stdout);
  const pull = (values?.length === 1 ? values[0] : null) as Pull;
  const sha = pull?.head?.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return { why: 'unreadable' };
  const author = pull?.user;
  if (typeof (author as { login?: unknown } | null | undefined)?.login !== 'string') return { why: 'unnamed-author' };
  if (untrustedBot(author as Record<string, unknown>, CREW_APP_LOGINS)) return { why: 'bot' };
  const head = pull?.head?.repo?.full_name;
  return typeof head === 'string' && head.toLowerCase() === repo ? { sha } : { why: 'outside-run' };
}

/** A check run another app made carries that app's text; GitHub Actions' runs carry the repo's own. */
export function checkRunsVerdict(stdout: string): string | null {
  const pages = jsonValues(stdout);
  const runs = pages?.map((p) => (p as { check_runs?: unknown } | null)?.check_runs);
  if (!runs?.every(Array.isArray)) return 'unreadable';
  const slug = (r: unknown): unknown => (r as { app?: { slug?: unknown } | null } | null)?.app?.slug;
  return (runs as unknown[][]).flat().every((r) => TRUSTED_CHECK_APPS.has(slug(r) as string)) ? null : 'check-app';
}

/** A commit status may be posted by any token holder, and gh cannot say whose, so any taints. */
export function statusesVerdict(stdout: string): string | null {
  const pages = jsonValues(stdout);
  if (!pages?.every(Array.isArray)) return 'unreadable';
  return (pages as unknown[][]).every((p) => p.length === 0) ? null : 'commit-status';
}
