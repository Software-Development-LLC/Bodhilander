/** `gh repo list` and the org/user repo listings, answered from the Hub's list of a hire's repos. */
import { CREW_ORG } from './argv';

export const LIST_DEFAULT = 30;
export const PAGE_MAX = 100;

const NAMES_ONLY = 'Listing knows repo names only. Use `gh repo list --limit 1000`, or `gh repo list --json nameWithOwner`.';
const OTHER_OWNER = `Only ${CREW_ORG} repos are listed.`;
const JSON_FIELDS = new Set(['name', 'nameWithOwner', 'owner', 'url']);
const API_VALUE_FLAGS = new Set(['-X', '--method', '-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '-f', '-F', '--field', '--raw-field', '--input', '--hostname']);
const ORG_REPO = /^[a-z0-9-]{1,39}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/;

export type ListPlan =
  | { kind: 'cli'; limit: number; json: string[] | null }
  | { kind: 'api'; perPage: number; page: number; paginate: boolean }
  | { kind: 'refused'; why: string };

const count = (raw: string | undefined): number | null => (raw !== undefined && /^\d{1,7}$/.test(raw) ? Number(raw) : null);
const split = (a: string): [string, string | undefined] => (a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]);

function cliPlan(rest: string[]): ListPlan {
  const queue = [...rest];
  let limit = LIST_DEFAULT;
  let json: string[] | null = null;
  let owner: string | null = null;
  while (queue.length > 0) {
    const [flag, inline] = split(queue.shift() ?? '');
    if (flag === '-L' || flag === '--limit') {
      const n = count(inline ?? queue.shift());
      if (n === null || n < 1) return { kind: 'refused', why: 'Give --limit a whole number above 0.' };
      limit = n;
    } else if (flag === '--json') {
      json = (inline ?? queue.shift() ?? '').split(',').filter(Boolean);
      if (json.length === 0 || json.some((f) => !JSON_FIELDS.has(f))) return { kind: 'refused', why: `--json takes ${[...JSON_FIELDS].join(', ')}.` };
    } else if (flag.startsWith('-')) {
      return { kind: 'refused', why: NAMES_ONLY };
    } else if (owner === null) {
      owner = flag;
    } else {
      return { kind: 'refused', why: 'gh repo list takes one owner.' };
    }
  }
  if (owner !== null && owner.toLowerCase() !== CREW_ORG) return { kind: 'refused', why: OTHER_OWNER };
  return { kind: 'cli', limit, json };
}

/** The endpoint a `gh api` argv names, or null when it names none. */
function apiEndpoint(rest: string[]): string | null {
  const queue = [...rest];
  while (queue.length > 0) {
    const [flag, inline] = split(queue.shift() ?? '');
    if (!flag.startsWith('-')) return flag;
    if (API_VALUE_FLAGS.has(flag) && inline === undefined) queue.shift();
  }
  return null;
}

const LIST_ENDPOINT = /^\/?(?:orgs\/([^/?]+)|user)\/repos(?:\?(.*))?$/i;

/** Whether `--paginate` was given, or why a flag is refused. */
function apiFlags(rest: string[], endpoint: string): boolean | { why: string } {
  const queue = [...rest];
  let paginate = false;
  while (queue.length > 0) {
    const [flag, inline] = split(queue.shift() ?? '');
    if (flag === endpoint) continue;
    if (flag === '--paginate') paginate = true;
    else if (flag !== '-X' && flag !== '--method') return { why: NAMES_ONLY };
    else if ((inline ?? queue.shift() ?? '').toUpperCase() !== 'GET') return { why: 'Repo listings are read only.' };
  }
  return paginate;
}

function apiPlan(rest: string[]): ListPlan | null {
  const endpoint = apiEndpoint(rest);
  const m = endpoint === null ? null : LIST_ENDPOINT.exec(endpoint);
  if (!m || endpoint === null) return null;
  if (m[1] !== undefined && m[1].toLowerCase() !== CREW_ORG) return { kind: 'refused', why: OTHER_OWNER };
  const paginate = apiFlags(rest, endpoint);
  if (typeof paginate !== 'boolean') return { kind: 'refused', why: paginate.why };
  let perPage = LIST_DEFAULT;
  let page = 1;
  for (const pair of (m[2] ?? '').split('&').filter(Boolean)) {
    const [key, value] = pair.split('=');
    const n = count(value);
    if (key === 'per_page' && n !== null) perPage = Math.min(Math.max(n, 1), PAGE_MAX);
    else if (key === 'page' && n !== null) page = Math.max(n, 1);
    else return { kind: 'refused', why: `${key} is not a listing parameter here: use per_page and page.` };
  }
  return { kind: 'api', perPage, page, paginate };
}

/** The plan for a repo listing, or null when the argv is not one. */
export function listPlan(args: readonly string[]): ListPlan | null {
  if (args[0] === 'repo' && args[1] === 'list') return cliPlan(args.slice(2));
  if (args[0] === 'api') return apiPlan(args.slice(1));
  return null;
}

/** The Hub's names in the org, distinct and well formed, in the order it sent them. */
export function cleanNames(repos: readonly string[]): string[] {
  const seen = new Set<string>();
  return repos.filter((r) => {
    const lower = r.toLowerCase();
    if (!ORG_REPO.test(lower) || !lower.startsWith(`${CREW_ORG}/`) || seen.has(lower)) return false;
    seen.add(lower);
    return true;
  });
}

const fields = (full: string): { name: string; owner: string } => ({ owner: full.slice(0, full.indexOf('/')), name: full.slice(full.indexOf('/') + 1) });

export function renderList(plan: Exclude<ListPlan, { kind: 'refused' }>, repos: readonly string[]): string {
  if (plan.kind === 'api') {
    const start = (plan.page - 1) * plan.perPage;
    const shown = plan.paginate ? repos.slice(start) : repos.slice(start, start + plan.perPage);
    return `${JSON.stringify(shown.map((full) => ({ name: fields(full).name, full_name: full, owner: { login: fields(full).owner } })))}\n`;
  }
  const shown = repos.slice(0, plan.limit);
  if (plan.json === null) return shown.map((r) => `${r}\n`).join('');
  const one = (full: string): Record<string, unknown> => {
    const all: Record<string, unknown> = { name: fields(full).name, nameWithOwner: full, owner: { login: fields(full).owner }, url: `https://github.com/${full}` };
    return Object.fromEntries((plan.json ?? []).map((k) => [k, all[k]]));
  };
  return `${JSON.stringify(shown.map(one), null, 2)}\n`;
}
