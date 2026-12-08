/**
 * Org project boards, read and written by the Hub on a hire's behalf. A board command is parsed here into
 * the typed keys of a board_request; the Hub checks the owner's access again and never runs this argv.
 */
import type { BoardRequestKeys } from '../hub-client';
import type { Product } from '../protocol';
import { CREW_ORG, flagValues, hasFlag, inScope, positionals, readArgv, type RepoScope } from './argv';

export type BoardPlan =
  | { kind: 'read'; request: BoardRequestKeys & { board: number }; command: string; limit: number }
  | { kind: 'write'; request: BoardRequestKeys & { board: number; url: string }; command: string; board: number; repo: string }
  | { kind: 'edit'; request: BoardRequestKeys; command: string; projectId: string; fieldId: string }
  | { kind: 'refused'; why: string };

export const NOT_A_BOARD_COMMAND = 'A hire reads its board with gh project view, field-list or item-list, adds an issue with item-add and moves an item with item-edit. Nothing else on boards.';
export const NO_BOARD = "This hire's products have no project board.";
export const ITEMS_AS_JSON = 'Read board items with --format json.';
export const NO_GRAPHQL = 'gh api graphql is not available, for boards or anything else: read a board with gh project view, field-list or item-list, and issues, pull requests and repos with gh issue, gh pr or gh api REST paths.';
export const notYourBoard = (n: string): string => `Board ${n} is not one of this hire's boards.`;

const OUTPUT = ['--format', '-L', '--limit'];
const EDIT_VALUES = ['--id', '--project-id', '--field-id', '--single-select-option-id', '--text', '--number', '--date', '--iteration-id'];
const VALUE_FLAGS = new Set(['--owner', '--url', ...OUTPUT, ...EDIT_VALUES]);
const ALLOWED: Record<string, ReadonlySet<string>> = {
  view: new Set(['--owner', '--format']),
  'field-list': new Set(['--owner', ...OUTPUT]),
  'item-list': new Set(['--owner', ...OUTPUT]),
  'item-add': new Set(['--owner', '--url']),
  'item-edit': new Set([...EDIT_VALUES, '--clear']),
};
const ITEM_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/\d+$/i;
/** gh's own default for item-list and field-list without --limit. */
export const GH_DEFAULT_LIMIT = 30;
export const MAX_BOARD_LIMIT = 1000;
const NODE_ID = /^[A-Za-z]{1,10}_[\w-]{1,100}$/;
/** Option and iteration ids are plain hex, with no node-id prefix. */
const VALUE_ID = /^[\w-]{1,100}$/;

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

const EDIT_KEYS: [string, 'text' | 'number' | 'date' | 'singleSelectOptionId' | 'iterationId'][] = [
  ['--text', 'text'],
  ['--number', 'number'],
  ['--date', 'date'],
  ['--single-select-option-id', 'singleSelectOptionId'],
  ['--iteration-id', 'iterationId'],
];
const ONE_VALUE = 'Set one value with --text, --number, --date, --single-select-option-id or --iteration-id, or --clear.';

/** The one value an item-edit sets, or --clear, as board_request keys. */
type EditValue = Pick<BoardRequestKeys, 'text' | 'number' | 'date' | 'singleSelectOptionId' | 'iterationId' | 'clear'>;

function editValue(argv: string[]): EditValue | { why: string } {
  const given = EDIT_KEYS.flatMap(([flag, key]) => flagValues(argv, new Set([flag])).map((v) => [key, v] as const));
  const clear = hasFlag(argv, ['--clear']);
  if (given.length + (clear ? 1 : 0) !== 1) return { why: ONE_VALUE };
  if (clear) return { clear: true };
  const [key, raw] = given[0];
  if (key === 'number') {
    const n = Number(raw);
    return raw.trim() !== '' && Number.isFinite(n) ? { number: n } : { why: 'Give --number a number.' };
  }
  if (key === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? { date: raw } : { why: 'Give --date as YYYY-MM-DD.' };
  if (key === 'text') return raw.length <= 1024 ? { text: raw } : { why: 'Keep --text to 1024 characters.' };
  return VALUE_ID.test(raw) ? ({ [key]: raw } as EditValue) : { why: `${raw} is not an id from gh project field-list.` };
}

function editPlan(argv: string[], command: string): BoardPlan {
  const ids = flagValues(argv, new Set(['--project-id']));
  if (positionals(argv, VALUE_FLAGS).length > 0 || ids.length !== 1 || !/^PVT_[\w-]{1,100}$/.test(ids[0])) return refuse('Name the board with one --project-id PVT_...');
  const items = flagValues(argv, new Set(['--id']));
  if (items.length !== 1 || !/^PVTI_[\w-]{1,100}$/.test(items[0])) return refuse('Name the item with one --id PVTI_... from gh project item-list.');
  const fields = flagValues(argv, new Set(['--field-id']));
  if (fields.length !== 1 || !NODE_ID.test(fields[0])) return refuse('Name the field with one --field-id from gh project field-list.');
  const value = editValue(argv);
  if ('why' in value) return refuse(value.why);
  return { kind: 'edit', request: { op: 'item-edit', projectId: ids[0], itemId: items[0], fieldId: fields[0], ...value }, command, projectId: ids[0], fieldId: fields[0] };
}

function limitOf(argv: string[]): number | { why: string } {
  const limits = flagValues(argv, new Set(['-L', '--limit']));
  if (limits.length === 0) return GH_DEFAULT_LIMIT;
  const n = Number(limits[0]);
  return limits.length === 1 && Number.isSafeInteger(n) && n > 0 && n <= MAX_BOARD_LIMIT ? n : { why: `Give one --limit from 1 to ${MAX_BOARD_LIMIT}.` };
}

function projectPlan(raw: string[], boards: readonly number[], scope: RepoScope): BoardPlan {
  const [, sub = '', ...rest] = raw;
  const command = `project ${sub}`;
  if (!(sub in ALLOWED)) return refuse(NOT_A_BOARD_COMMAND);
  const { argv, negated } = readArgv(rest, VALUE_FLAGS);
  if (negated) return refuse('Give a flag on its own to turn it on.');
  const flags = flagsRefusal(sub, argv);
  if (flags) return refuse(flags);
  if (sub === 'item-edit') return editPlan(argv, command);
  const owner = ownerRefusal(argv);
  if (owner) return refuse(owner);
  const b = boardOf(argv, boards);
  if ('why' in b) return refuse(b.why);
  if (sub === 'item-add') {
    const urls = flagValues(argv, new Set(['--url']));
    const repo = urls.length === 1 ? ITEM_URL.exec(urls[0])?.[1] : undefined;
    if (!repo) return refuse('Add one issue or PR with --url https://github.com/<owner>/<repo>/issues/<n>.');
    if (!inScope(scope, repo)) return refuse(`${repo} is not one of this hire's repos.`);
    return { kind: 'write', request: { op: 'item-add', board: b.board, url: urls[0] }, command, board: b.board, repo: repo.toLowerCase() };
  }
  const formats = flagValues(argv, new Set(['--format']));
  if (sub === 'item-list' && formats[0] !== 'json') return refuse(ITEMS_AS_JSON);
  if (formats.some((f) => f !== 'json')) return refuse('Board answers come as --format json.');
  const limit = limitOf(argv);
  if (typeof limit !== 'number') return refuse(limit.why);
  return { kind: 'read', request: { op: sub as 'view' | 'field-list' | 'item-list', board: b.board }, command, limit };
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
  if (argv[0] === 'api') return refuse(NO_GRAPHQL);
  if (boards.length === 0) return refuse(NO_BOARD);
  if (hasFlag(argv, ['--hostname', '--web', '-w'])) return refuse('gh reaches github.com only, and a run cannot open a browser.');
  return projectPlan(argv, boards, scope);
}
