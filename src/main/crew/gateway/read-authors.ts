/** Whether a read of an org repo returned text written by a bot or quoted from elsewhere. */
import { flagName, flagValues, ODD_ENDPOINT, positionals } from './argv';

export type AuthorCheck =
  | { kind: 'clean' }
  | { kind: 'taint' }
  /** Raw REST answers to scan for a bot author. */
  | { kind: 'rest'; calls: string[][] }
  /** The same list or search again, answering each item's repo and, unless `authors` is false, its author. */
  | { kind: 'list'; args: string[]; authors: boolean; botsHarmless: boolean };

/** The Crew GitHub App writes everything a hire writes, as `<slug>[bot]` over REST and `app/<slug>` in gh's JSON. */
export const CREW_APP_LOGINS = new Set(['bodhi-crew[bot]', 'app/bodhi-crew']);

const REPO_PATH = String.raw`^\/?repos\/[^/]+\/[^/]+\/`;
const PATH_END = String.raw`\/?(?:[?#].*)?$`;
const ISSUES = String.raw`issues(?:\/\d+(?:\/(?:comments|events))?|\/(?:comments|events)(?:\/\d+)?)?`;
const PULLS = String.raw`pulls(?:\/\d+(?:\/(?:reviews(?:\/\d+(?:\/comments)?)?|comments|commits))?|\/comments(?:\/\d+)?)?`;
const FILES = String.raw`contents(?:\/[^?#]*)?|commits(?:\/[^/?#]+)?|git\/[^?#]+|branches(?:\/[^?#]+)?|compare\/[^?#]+|releases(?:\/[^?#]+)?`;
/** The only api paths whose answer can leave the thread clean, once no bot wrote it. */
const ALLOWED_API = new RegExp(`${REPO_PATH}(?:${ISSUES}|${PULLS}|${FILES})${PATH_END}`, 'i');
const CI_LOGS = new RegExp(`${REPO_PATH}actions\\/(?:runs\\/\\d+(?:\\/attempts\\/\\d+)?|jobs\\/\\d+)\\/logs${PATH_END}`, 'i');
/** Output-shaping flags dropped from a re-run, so it answers plain JSON; the boolean ones take no value. */
const RESHAPE_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json', '-H', '--header', '-p', '--preview']);
const RESHAPE_SWITCHES = new Set(['-i', '--include', '--silent', '--verbose']);
const OUTPUT_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-p', '--preview', '--cache', '-X', '--method', '-q', '--jq', '-t', '--template', '-f', '--raw-field', '-F', '--field', '--input']);
const LISTS = new Set(['issue list', 'pr list', 'search issues', 'search prs', 'search commits']);
const BOT_HARMLESS_LISTS = new Set(['issue list', 'pr list']);
const SAFE_FIELDS = new Set(['number', 'title', 'state', 'headRefName', 'labels', 'url', 'author']);
const CLEAN = new Set(['run list', 'run view', 'pr checks', 'release list', 'label list', 'repo view']);
const NESTED_AUTHORS = /(^|,)\s*(comments|reviews|latestReviews|commits)\s*(,|$)/;
const ITEM_REPO = /^https:\/\/(?:github\.com|api\.github\.com\/repos)\/([^/]+\/[^/?#]+)\//i;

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

function apiCheck(args: string[]): AuthorCheck {
  const endpoint = apiEndpoint(args);
  if (ODD_ENDPOINT.test(endpoint)) return { kind: 'taint' };
  if (CI_LOGS.test(endpoint)) return { kind: 'clean' };
  if (!ALLOWED_API.test(endpoint)) return { kind: 'taint' };
  return { kind: 'rest', calls: [withoutFlags(args, RESHAPE_FLAGS, RESHAPE_SWITCHES)] };
}

const JSON_FLAG = new Set(['--json']);

function releaseCheck(rest: string[], repo: string): AuthorCheck {
  const [tag, ...more] = positionals(rest);
  if (more.length > 0) return { kind: 'taint' };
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

function listCheck(args: string[], command: string, rest: string[]): AuthorCheck {
  const asked = flagValues(rest, JSON_FLAG);
  if (asked.some((f) => NESTED_AUTHORS.test(f))) return { kind: 'taint' };
  const fields = asked.flatMap((f) => f.split(',')).map((f) => f.trim());
  const botsHarmless = BOT_HARMLESS_LISTS.has(command) && fields.every((f) => SAFE_FIELDS.has(f));
  return { kind: 'list', args: [...withoutFlags(args, OUTPUT_FLAGS), '--json', 'author,url'], authors: true, botsHarmless };
}

/** What must be checked before a read of `repo` can leave the thread clean. */
export function authorCheck(args: string[], repo: string | null): AuthorCheck {
  const [group = '', sub = '', ...rest] = args;
  if (group === 'api') return apiCheck(args);
  const command = `${group} ${sub}`;
  if (CLEAN.has(command)) return { kind: 'clean' };
  if (LISTS.has(command)) return listCheck(args, command, rest);
  if (command === 'search code') return { kind: 'list', args: [...withoutFlags(args, OUTPUT_FLAGS), '--json', 'url'], authors: false, botsHarmless: true };
  if (repo === null) return { kind: 'taint' };
  if (command === 'release view') return releaseCheck(rest, repo);
  const n = itemNumber(rest);
  if (n === null) return { kind: 'taint' };
  const issue = [['api', `repos/${repo}/issues/${n}`]];
  const comments = [['api', '--paginate', `repos/${repo}/issues/${n}/comments`]];
  const commits = [['api', '--paginate', `repos/${repo}/pulls/${n}/commits`]];
  if (command === 'issue view') return { kind: 'rest', calls: [...issue, ...comments] };
  if (command === 'pr diff') return { kind: 'rest', calls: [...issue, ...commits] };
  if (command === 'pr view') {
    const withCommits = flagValues(rest, JSON_FLAG).some((f) => /(^|,)\s*commits\s*(,|$)/.test(f)) ? commits : [];
    return { kind: 'rest', calls: [...issue, ...comments, ['api', '--paginate', `repos/${repo}/pulls/${n}/comments`], ['api', '--paginate', `repos/${repo}/pulls/${n}/reviews`], ...withCommits] };
  }
  return { kind: 'taint' };
}

/** The index just past the object or array opening at `start`, or -1 if it never closes. */
function valueEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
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
  for (let i = nextValue(text, 0); i < text.length; i = nextValue(text, i)) {
    if (text[i] !== '{' && text[i] !== '[') return null;
    const end = valueEnd(text, i);
    if (end === -1) return null;
    try {
      out.push(JSON.parse(text.slice(i, end)));
    } catch {
      return null;
    }
    i = end;
  }
  return out.length > 0 ? out : null;
}

/** An actor flagged as a bot that is not the Crew App. A bot with no login is never trusted. */
function untrustedBot(actor: Record<string, unknown>): boolean {
  const login = typeof actor.login === 'string' ? actor.login.toLowerCase() : null;
  const bot = actor.type === 'Bot' || actor.is_bot === true || (login !== null && (login.endsWith('[bot]') || login.startsWith('app/')));
  return bot && (login === null || !CREW_APP_LOGINS.has(login));
}

function holdsBot(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsBot);
  if (value === null || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return untrustedBot(o) || Object.values(o).some(holdsBot);
}

/** A REST answer that is JSON and names no bot but the Crew App as any author; anything else may hide one. */
export function restHasNoBot(stdout: string): boolean {
  const values = jsonValues(stdout);
  return values !== null && !values.some(holdsBot);
}

const itemRepo = (url: unknown): string | null => (typeof url === 'string' ? (ITEM_REPO.exec(url)?.[1].toLowerCase() ?? null) : null);

/** A re-run list answer whose every item is in one of `repos` and, where it matters, written by a person or the Crew App. */
export function listIsClean(stdout: string, repos: readonly string[], check: { authors: boolean; botsHarmless: boolean }): boolean {
  try {
    const items = JSON.parse(stdout) as unknown;
    if (!Array.isArray(items)) return false;
    return items.every((item) => {
      const fields = item as { author?: unknown; url?: unknown } | null;
      const repo = itemRepo(fields?.url);
      if (repo === null || !repos.includes(repo)) return false;
      if (!check.authors || check.botsHarmless) return true;
      const author = fields?.author as Record<string, unknown> | null | undefined;
      return !!author && typeof author.login === 'string' && !untrustedBot(author);
    });
  } catch {
    return false;
  }
}
