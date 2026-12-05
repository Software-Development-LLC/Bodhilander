/** Whether a read of an org repo returned text written by a bot or quoted from elsewhere. */
import { flagName, flagValues, positionals } from './argv';

export type AuthorCheck =
  | { kind: 'clean' }
  | { kind: 'taint' }
  /** Raw REST answers to scan for a bot author. */
  | { kind: 'rest'; calls: string[][] }
  /** The same list or search again, answering each item's author as JSON. */
  | { kind: 'list'; args: string[] };

const OUTSIDE_TEXT = /^\/?repos\/[^/]+\/[^/]+\/(issues\/\d+\/timeline|dependabot\/alerts|code-scanning|secret-scanning|security-advisories)(?:[/?#]|$)/i;
const CI_OUTPUT = /^\/?repos\/[^/]+\/[^/]+\/(actions\/|check-runs|check-suites|commits\/[^/?#]+\/(check-runs|check-suites|status|statuses))/i;
/** Output-shaping flags dropped from a re-run, so it answers plain JSON; the boolean ones take no value. */
const RESHAPE_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json', '-H', '--header', '-p', '--preview']);
const RESHAPE_SWITCHES = new Set(['-i', '--include', '--silent', '--verbose']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-p', '--preview', '--cache', '-X', '--method', '-q', '--jq', '-t', '--template']);
const LISTS = new Set(['issue list', 'pr list', 'search issues', 'search prs', 'search commits']);
const CLEAN = new Set(['run list', 'run view', 'pr checks', 'release list', 'label list', 'repo view', 'search code']);
const NESTED_AUTHORS = /(^|,)\s*(comments|reviews|latestReviews|commits)\s*(,|$)/;
const BOT_SIGNS = [/"type"\s*:\s*"Bot"/, /"login"\s*:\s*"[^"]*\[bot\]"/, /"is_bot"\s*:\s*true/, /"login"\s*:\s*"app\//];

const normalPath = (a: string): string => a.replace(/\/{2,}/g, '/');

function withoutReshaping(args: string[]): string[] {
  const out: string[] = [];
  let skipValue = false;
  for (const a of args) {
    const name = flagName(a);
    if (skipValue) skipValue = false;
    else if (RESHAPE_FLAGS.has(name)) skipValue = name === a;
    else if (!RESHAPE_SWITCHES.has(a)) out.push(a);
  }
  return out;
}

function apiCheck(args: string[]): AuthorCheck {
  const endpoint = positionals(args.slice(1), API_VALUE_FLAGS).map(normalPath)[0] ?? '';
  if (OUTSIDE_TEXT.test(endpoint)) return { kind: 'taint' };
  if (CI_OUTPUT.test(endpoint)) return { kind: 'clean' };
  return { kind: 'rest', calls: [withoutReshaping(args)] };
}

const JSON_FLAG = new Set(['--json']);

function releaseCheck(rest: string[], repo: string): AuthorCheck {
  const [tag, ...more] = positionals(rest);
  if (more.length > 0) return { kind: 'taint' };
  return { kind: 'rest', calls: [['api', tag === undefined ? `repos/${repo}/releases/latest` : `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]] };
}

const DIGITS = /^\d+$/;
const NAME = /^[\w.-]+$/;

/** The number in `N`, `#N` or `owner/repo#N`, or null. */
function selectorNumber(selector: string): string | null {
  const hash = selector.indexOf('#');
  const number = hash === -1 ? selector : selector.slice(hash + 1);
  if (!DIGITS.test(number)) return null;
  if (hash <= 0) return number;
  const names = selector.slice(0, hash).split('/');
  return names.length === 2 && names.every((n) => NAME.test(n)) ? number : null;
}

function itemNumber(rest: string[]): string | null {
  const [selector, ...more] = positionals(rest);
  if (selector === undefined || more.length > 0) return null;
  return selectorNumber(selector);
}

/** What must be checked before a read of `repo` can leave the thread clean. */
export function authorCheck(args: string[], repo: string | null): AuthorCheck {
  const [group = '', sub = '', ...rest] = args;
  if (group === 'api') return apiCheck(args);
  const command = `${group} ${sub}`;
  if (CLEAN.has(command)) return { kind: 'clean' };
  if (LISTS.has(command)) {
    if (flagValues(rest, JSON_FLAG).some((f) => NESTED_AUTHORS.test(f))) return { kind: 'taint' };
    return { kind: 'list', args: [...withoutReshaping(args), '--json', 'author'] };
  }
  if (repo === null) return { kind: 'taint' };
  if (command === 'release view') return releaseCheck(rest, repo);
  const n = itemNumber(rest);
  if (n === null) return { kind: 'taint' };
  const issue = [['api', `repos/${repo}/issues/${n}`]];
  const comments = [['api', '--paginate', `repos/${repo}/issues/${n}/comments`]];
  if (command === 'issue view') return { kind: 'rest', calls: [...issue, ...comments] };
  if (command === 'pr diff') return { kind: 'rest', calls: issue };
  if (command === 'pr view') return { kind: 'rest', calls: [...issue, ...comments, ['api', '--paginate', `repos/${repo}/pulls/${n}/comments`], ['api', '--paginate', `repos/${repo}/pulls/${n}/reviews`]] };
  return { kind: 'taint' };
}

/** A REST answer that is JSON and names no bot as any author; anything else may hide one. */
export function restHasNoBot(stdout: string): boolean {
  const body = stdout.trim();
  if (!body.startsWith('{') && !body.startsWith('[')) return false;
  return !BOT_SIGNS.some((sign) => sign.test(body));
}

/** A `--json author` answer names a person as every item's author. */
export function listHasNoBot(stdout: string): boolean {
  try {
    const items = JSON.parse(stdout) as unknown;
    if (!Array.isArray(items)) return false;
    return items.every((item) => {
      const author = (item as { author?: unknown } | null)?.author as { login?: unknown; is_bot?: unknown; type?: unknown } | null | undefined;
      if (!author || typeof author.login !== 'string') return false;
      return author.is_bot !== true && author.type !== 'Bot' && !author.login.endsWith('[bot]') && !author.login.startsWith('app/');
    });
  } catch {
    return false;
  }
}
