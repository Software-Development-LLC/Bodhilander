/**
 * Org project boards, read and written with the Hub's org-wide boards token. That token reaches every
 * board in the org, so this allowlist is the only limit: the hire's own product boards, nothing else.
 */
import type { Product } from '../protocol';
import { CREW_ORG, endpointRepo, flagValues, hasFlag, inScope, positionals, readArgv, type RepoScope } from './argv';

export type BoardPlan =
  | { kind: 'read'; args: string[]; board: number; items: boolean; command: string }
  | { kind: 'write'; args: string[]; command: string; board: number; repo: string }
  | { kind: 'edit'; args: string[]; command: string; projectId: string }
  | { kind: 'refused'; why: string };

export const NOT_A_BOARD_COMMAND = 'A hire reads its board with gh project view, field-list or item-list, adds an issue with item-add and moves an item with item-edit. Nothing else on boards.';
export const NO_BOARD = "This hire's products have no project board.";
export const ITEMS_AS_JSON = 'Read board items with --format json.';
export const GRAPHQL_SHAPE = `gh api graphql takes one -f query= that reads organization(login: "Software-Development-LLC") { projectV2(number: N) } on this hire's boards, with no variables, --paginate or mutation.`;
export const notYourBoard = (n: string): string => `Board ${n} is not one of this hire's boards.`;

const OUTPUT = ['--format', '-q', '--jq', '-t', '--template', '-L', '--limit'];
const EDIT_VALUES = ['--id', '--project-id', '--field-id', '--single-select-option-id', '--text', '--number', '--date', '--iteration-id'];
const VALUE_FLAGS = new Set(['--owner', '--url', ...OUTPUT, ...EDIT_VALUES]);
const ALLOWED: Record<string, ReadonlySet<string>> = {
  view: new Set(['--owner', '--format', '-q', '--jq', '-t', '--template']),
  'field-list': new Set(['--owner', ...OUTPUT]),
  'item-list': new Set(['--owner', ...OUTPUT]),
  'item-add': new Set(['--owner', '--url', '--format', '-q', '--jq']),
  'item-edit': new Set([...EDIT_VALUES, '--clear', '--format', '-q', '--jq']),
};
const ITEM_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/\d+$/i;

const refuse = (why: string): BoardPlan => ({ kind: 'refused', why });

/** Whether gh would treat this argv as a board command: anything under `gh project`, or `gh api graphql`. */
export function isBoardCommand(argv: readonly string[]): boolean {
  return argv[0] === 'project' || (argv[0] === 'api' && positionals(argv.slice(1), new Set(['-f', '--raw-field', '-F', '--field', '-q', '--jq', '-X', '--method', '-H', '--header', '-t', '--template', '--input', '--cache', '-p', '--preview'])).includes('graphql'));
}

function flagsRefusal(sub: string, argv: string[]): string | null {
  const allowed = ALLOWED[sub];
  for (const a of argv) if (a.startsWith('-') && !allowed.has(a)) return `gh project ${sub} does not take ${a} here.`;
  return null;
}

function ownerRefusal(argv: string[]): string | null {
  const owners = flagValues(argv, new Set(['--owner']));
  return owners.length === 1 && owners[0].toLowerCase() === CREW_ORG ? null : 'Name the org with --owner Software-Development-LLC.';
}

function boardOf(argv: string[], boards: readonly number[]): { board: number } | { why: string } {
  const named = positionals(argv, VALUE_FLAGS);
  if (named.length !== 1 || !/^\d{1,6}$/.test(named[0])) return { why: 'Name one board by its number.' };
  const board = Number(named[0]);
  return boards.includes(board) ? { board } : { why: notYourBoard(named[0]) };
}

function projectPlan(raw: string[], boards: readonly number[], scope: RepoScope): BoardPlan {
  const [, sub = '', ...rest] = raw;
  const command = `project ${sub}`;
  if (!(sub in ALLOWED)) return refuse(NOT_A_BOARD_COMMAND);
  const { argv, negated } = readArgv(rest, VALUE_FLAGS);
  if (negated) return refuse('Give a flag on its own to turn it on.');
  const flags = flagsRefusal(sub, argv);
  if (flags) return refuse(flags);
  if (sub === 'item-edit') {
    const ids = flagValues(argv, new Set(['--project-id']));
    if (positionals(argv, VALUE_FLAGS).length > 0 || ids.length !== 1 || !/^PVT_[\w-]{1,100}$/.test(ids[0])) return refuse('Name the board with one --project-id PVT_...');
    return { kind: 'edit', args: ['project', sub, ...argv], command, projectId: ids[0] };
  }
  const owner = ownerRefusal(argv);
  if (owner) return refuse(owner);
  const b = boardOf(argv, boards);
  if ('why' in b) return refuse(b.why);
  if (sub === 'item-add') {
    const urls = flagValues(argv, new Set(['--url']));
    const repo = urls.length === 1 ? ITEM_URL.exec(urls[0])?.[1] : undefined;
    if (!repo) return refuse('Add one issue or PR with --url https://github.com/<owner>/<repo>/issues/<n>.');
    if (!inScope(scope, repo)) return refuse(`${repo} is not one of this hire's repos.`);
    return { kind: 'write', args: ['project', sub, ...argv], command, board: b.board, repo: repo.toLowerCase() };
  }
  const items = sub === 'item-list';
  if (items && flagValues(argv, new Set(['--format']))[0] !== 'json') return refuse(ITEMS_AS_JSON);
  return { kind: 'read', args: ['project', sub, ...argv], board: b.board, items, command };
}

const GRAPHQL_FORBIDDEN = /\b(?:mutation|subscription|fragment|projectV2ById|projectsV2|viewer|enterprise)\b|\b(?:node|nodes|repository|repositoryOwner|search|user|resource)\s*\(|\$|@|\.\.\.(?!\s*on\s)/;
const PROJECT_ARG = /\bprojectV2\s*\(\s*number\s*:\s*(\d{1,6})\s*\)/g;

/** A read-only query rooted at the org, naming only the hire's boards by literal number. */
function graphqlPlan(raw: string[], boards: readonly number[]): BoardPlan {
  const valueFlags = new Set(['-f', '--raw-field', '-q', '--jq']);
  const { argv } = readArgv(raw.slice(1), valueFlags);
  if (argv.some((a, i) => a.startsWith('-') && !valueFlags.has(a) && !valueFlags.has(argv[i - 1]))) return refuse(GRAPHQL_SHAPE);
  if (positionals(argv, valueFlags).join(' ') !== 'graphql') return refuse(GRAPHQL_SHAPE);
  const fields = flagValues(argv, new Set(['-f', '--raw-field']));
  if (fields.length !== 1 || !fields[0].startsWith('query=')) return refuse(GRAPHQL_SHAPE);
  const query = fields[0].slice('query='.length);
  // The login is the one string the query may hold, so nothing can hide inside a literal or a comment.
  if (query.includes('#') || (query.match(/"/g) ?? []).length !== 2) return refuse(GRAPHQL_SHAPE);
  if (GRAPHQL_FORBIDDEN.test(query) || !/^\s*(query\b[^{(]*)?\{\s*organization\s*\(\s*login\s*:\s*"software-development-llc"\s*\)/i.test(query)) return refuse(GRAPHQL_SHAPE);
  if ((query.match(/\borganization\b/g) ?? []).length !== 1) return refuse(GRAPHQL_SHAPE);
  const named = [...query.matchAll(PROJECT_ARG)].map((m) => m[1]);
  if (named.length === 0 || named.length !== (query.match(/\bprojectV2\b/g) ?? []).length) return refuse(GRAPHQL_SHAPE);
  const outside = named.find((n) => !boards.includes(Number(n)));
  if (outside !== undefined) return refuse(notYourBoard(outside));
  return { kind: 'read', args: ['api', 'graphql', ...argv], board: Number(named[0]), items: true, command: 'api graphql' };
}

/** The boards of the hire's products, in catalog order, each once. */
export function productBoards(products: readonly string[], catalog: readonly Product[] | null): { label: string; board: number; repos: string[] }[] {
  const seen = new Set<number>();
  const out: { label: string; board: number; repos: string[] }[] = [];
  for (const p of catalog ?? []) {
    if (!products.includes(p.id) || p.board === undefined || seen.has(p.board)) continue;
    seen.add(p.board);
    out.push({ label: p.label, board: p.board, repos: (p.repos ?? []).map((r) => (r.includes('/') ? r : `${CREW_ORG}/${r}`).toLowerCase()) });
  }
  return out;
}

/** What a board command may do for a hire whose boards are `boards`. */
export function planBoard(argv: string[], boards: readonly number[], scope: RepoScope): BoardPlan {
  if (boards.length === 0) return refuse(NO_BOARD);
  if (hasFlag(argv, ['--hostname', '--web', '-w'])) return refuse('gh reaches github.com only, and a run cannot open a browser.');
  if (argv[0] === 'api') return graphqlPlan(argv, boards);
  return projectPlan(argv, boards, scope);
}

/** The repos behind an item-list answer, or null when an item names none (a draft) or the answer cannot be read. */
export function itemRepos(stdout: string): string[] | null {
  try {
    const body = JSON.parse(stdout) as { items?: { content?: { repository?: unknown } | null }[] };
    if (!Array.isArray(body.items)) return null;
    const repos = new Set<string>();
    for (const item of body.items) {
      const repo = item.content?.repository;
      if (typeof repo !== 'string' || endpointRepo(`repos/${repo}/x`) === null) return null;
      repos.add(repo.toLowerCase());
    }
    return [...repos];
  } catch {
    return null;
  }
}
