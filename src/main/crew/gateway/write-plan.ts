/**
 * The GitHub writes a write or issues role may make, as an allowlist. Merging, approving,
 * deleting and settings stay a person's: no installation permission can split them off.
 */
import { argumentRepo, defaultRepo, endpointRepo, flagName, flagValues, hasFlag, inScope, normalizeArgv, positionals, readArgv, REPO_FLAGS, type RepoScope } from './argv';

export type WritePlan =
  | { kind: 'write'; args: string[]; repo: string; command: string; pr?: number; issue?: string; privateOnly?: true; input?: string }
  | { kind: 'issue-fields'; repo: string; issue: number; values: IssueFieldValue[]; command: string; issuePath?: string }
  | { kind: 'refused'; why: string; command: string };
export type IssueFieldValue = { issueFieldId: number; value: string | number };

export const HARD_LINE = 'Hires never merge, approve or delete, and never change repo settings. A person does that.';

/** What the hire's role adds to the allowlist. Merge and delete stay refused for every role. */
export interface RoleWrites {
  deploys?: boolean;
  /** An issues role writes issues, their labels and comments only. Absent means write. */
  level?: 'issues' | 'write';
}
export const ISSUES_ONLY = "This hire's role writes issues only: opening, editing, commenting on, labelling and assigning them, and creating labels. This command was not run.";
export const NO_WORKFLOWS = 'A hire never starts, re-runs or cancels a workflow. Ask for a deploy with request_deploy; the Hub dispatches it once the owner approves.';
export const FILE_FLAG = "Give the text with --body or -f; the gateway can't read your files.";
export const LABEL_FORCE = 'A hire creates a new label; it never overwrites one with --force.';
export const NO_PROJECT_FLAG = 'Add an issue or PR to a board with gh project item-add, never --project or --add-project.';
export const FIELD_VALUES_INPUT = 'Set issue fields with gh api -X POST repos/<owner>/<repo>/issues/<n>/issue-field-values --input -, the body a JSON array of 1 to 10 {"field_id": <number>, "value": <option name, text or number>}.';
export const HUMAN_FIELDS = "Approved for Development and Build By are a person's approval for a build. A hire never sets them; ask your owner.";
const HUMAN_FIELD_IDS = new Set([46800985, 50331898]);
const HUMAN_FIELD_NAMES = new Set(['approvedfordevelopment', 'buildby']);
export const humanField = (s: string): boolean => HUMAN_FIELD_NAMES.has(s.toLowerCase().replace(/[^a-z]/g, '')) || (s.trim() !== '' && HUMAN_FIELD_IDS.has(Number(s)));
/** Whether any key or value anywhere in the body, or any -f field, names a human field. */
function namesHumanField(input: unknown, fields: readonly string[]): boolean {
  if (fields.some((f) => f.split('=').some(humanField))) return true;
  let body: unknown;
  try {
    body = typeof input === 'string' ? JSON.parse(input) : undefined;
  } catch {
    return false;
  }
  const seen = (v: unknown): boolean => {
    if (typeof v === 'number') return HUMAN_FIELD_IDS.has(v);
    if (typeof v === 'string') return humanField(v);
    if (typeof v !== 'object' || v === null) return false;
    return Object.entries(v).some(([k, x]) => (!Array.isArray(v) && humanField(k)) || seen(x));
  };
  return seen(body);
}
const PROJECT_FLAGS = ['--add-project', '--remove-project', '-p', '--project'];
export const BOT_REFUSED = 'A hire assigns people by login only, never @me, Copilot or another bot.';
const BOT_ASSIGNEE = /(?:^@me$)|(?:^@?copilot(?:-swe-agent)?$)|(?:\[bot\]$)/i;
const ASSIGNEE_FLAGS = new Set(['--add-assignee', '--remove-assignee', '-a', '--assignee']);
const botAssigned = (values: readonly string[]): boolean => values.some((v) => v.split(',').some((a) => BOT_ASSIGNEE.test(a.trim())));
const LABEL_PATH = /\/issues\/\d+\/labels\/(.+)$/;
const labelNameRefusal = (method: string, endpoint: string): string | null => {
  const name = method === 'DELETE' ? LABEL_PATH.exec(endpoint)?.[1] : undefined;
  return name !== undefined && (!/^[\w.-]+$/.test(name) || /^\.{1,2}$/.test(name)) ? UPKEEP_LABEL_NAME : null;
};
const assigneeFields = (fields: readonly string[]): string[] => fields.filter((f) => /^assignees?(?:\[\])?=/.test(f)).map((f) => f.slice(f.indexOf('=') + 1));

const WRITES: Record<string, readonly string[]> = {
  issue: ['create', 'comment', 'edit', 'close', 'reopen'],
  pr: ['create', 'edit', 'comment', 'ready', 'close', 'reopen', 'review'],
  label: ['create'],
};

const HARD: Record<string, readonly string[]> = {
  pr: ['merge'],
  issue: ['delete', 'transfer'],
  repo: ['delete', 'edit', 'rename', 'archive', 'unarchive', 'deploy-key'],
  release: ['delete', 'delete-asset'],
  label: ['delete'],
  ruleset: [],
  secret: [],
  variable: [],
  cache: ['delete'],
  run: ['delete'],
};

/** Flags gh answers by reading a local file, the local checkout, or a terminal: the gateway's, not the run's. */
const LOCAL_FLAGS = ['--body-file', '-F', '--input', '--template', '-T', '--recover', '--editor', '-e', '--web', '-w', '--fill', '--fill-first', '--fill-verbose', '-f'];
const HARD_FLAGS = ['--approve', '-a', '--delete-branch', '--delete-last', '--admin', '--auto'];

const BODY = ['-b', '--body', '-F', '--body-file'];
const EDITS = [...BODY, '-t', '--title', '-m', '--milestone', '-B', '--base', '--add-assignee', '--remove-assignee', '--add-label', '--remove-label', '--add-project', '--remove-project', '--add-reviewer', '--remove-reviewer'];
const CREATES = [...BODY, '-t', '--title', '-a', '--assignee', '-l', '--label', '-m', '--milestone', '-p', '--project', '--recover', '-T', '--template'];
const CLOSES = ['-c', '--comment'];

/** The flags of each write that take a value, as gh defines them. Every other flag is a boolean. */
const WRITE_VALUES: Record<string, readonly string[]> = {
  'pr create': [...CREATES, '-B', '--base', '-H', '--head', '-r', '--reviewer'],
  'pr edit': EDITS,
  'pr comment': BODY,
  'pr review': BODY,
  'pr close': CLOSES,
  'pr reopen': CLOSES,
  'issue create': CREATES,
  'issue edit': EDITS,
  'issue comment': BODY,
  'issue close': [...CLOSES, '-r', '--reason', '--duplicate-of'],
  'issue reopen': CLOSES,
  'label create': ['-c', '--color', '-d', '--description'],
};

const valueFlagsOf = (command: string): Set<string> => new Set([...REPO_FLAGS, ...(WRITE_VALUES[command] ?? [])]);

/** A boolean flag given a value other than true, which gh reads as off. */
export const NEGATED = 'Give a flag on its own to turn it on; a hire never sets one to false.';
export const NO_HEADER = 'A gh api write sends no headers of its own: name the method with -X.';
export const NO_PREVIEW = 'A gh api write takes no --preview: it sends an Accept header of its own.';
export const NO_QUERY = 'A gh api write takes its values as -f or -F fields, never in a query string or fragment.';

const refuse = (why: string, command: string): WritePlan => ({ kind: 'refused', why, command });

function written(args: string[], repo: string, command: string, pr: number | undefined, issue?: string): Extract<WritePlan, { kind: 'write' }> {
  return { kind: 'write', args, repo, command, ...(pr === undefined ? {} : { pr }), ...(issue === undefined ? {} : { issue }) };
}

/** The issue or issue comment an issues role writes to, which the gateway checks is no pull request's. */
export const ONE_ISSUE = 'Name one issue, by its number.';
const ISSUE_TARGET = /^issues\/(?:comments\/)?\d+/;

const TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t']);

/** The arguments less the hire's own text: a --body or --title value, unless the flag itself could be another flag's value. */
function outsideText(args: string[], valueFlags: Set<string>): string[] {
  return args.filter((a, i) => !(TEXT_FLAGS.has(args[i - 1]) && !a.startsWith('-') && !valueFlags.has(args[i - 2])));
}

function hardShape(group: string, sub: string, rest: string[]): boolean {
  const hard = HARD[group];
  if (hard && (hard.length === 0 || hard.includes(sub))) return true;
  if (group === 'pr' && sub === 'review') return hasFlag(rest, ['--approve', '-a']);
  if (group === 'pr' && sub === 'close' && hasFlag(rest, ['-d'])) return true;
  return hasFlag(rest, HARD_FLAGS.filter((f) => f !== '-a'));
}

function repoOf(group: string, rest: string[], scope: RepoScope, command: string): { repo: string; args: string[] } | WritePlan {
  const named = flagValues(rest, REPO_FLAGS);
  if (named.length > 1) return refuse('Name one repo with -R.', command);
  const inArgs = group === 'label' ? null : argumentRepo(group, rest);
  const given = named[0] ?? inArgs;
  if (given === null) {
    const d = defaultRepo(scope);
    if ('why' in d) return refuse(d.why, command);
    return { repo: d.repo, args: [...rest, '-R', d.repo] };
  }
  if (!inScope(scope, given)) return refuse(`${given} is not one of this hire's repos.`, command);
  if (named[0] !== undefined && inArgs !== null && inArgs.toLowerCase() !== named[0].toLowerCase()) return refuse(`${inArgs} is not the repo -R names.`, command);
  return { repo: given.toLowerCase(), args: rest };
}

function prNumber(rest: string[], valueFlags: Set<string>): number | undefined {
  const n = positionals(rest, valueFlags).map((p) => /^(?:[\w.-]+\/[\w.-]+#|#)?(\d+)$/.exec(p)?.[1]).find((p) => p !== undefined);
  return n === undefined ? undefined : Number(n);
}

const REVIEW_FLAGS = ['--comment', '-c', '--request-changes', '-r'];

function reviewRefusal(rest: string[]): string | null {
  return hasFlag(rest, REVIEW_FLAGS) ? null : 'A hire reviews with --comment or --request-changes.';
}

/** Why a gh subcommand is refused before its repo is resolved, or null. */
function cliRefusal(group: string, sub: string, rest: string[], role: RoleWrites, valueFlags: Set<string>, negated: boolean): string | null {
  if (hardShape(group, sub, rest)) return HARD_LINE;
  if (!WRITES[group]?.includes(sub)) return `gh ${group} ${sub} is not one of the GitHub writes a hire makes.`;
  if (role.level === 'issues' && group === 'pr') return ISSUES_ONLY;
  if (negated) return NEGATED;
  if (group === 'label' && hasFlag(rest, ['-f', '--force'])) return LABEL_FORCE;
  if (group !== 'label' && outsideText(rest, valueFlags).some((a) => /:\/\/|github\.com/i.test(a))) return 'Name the issue or PR by number, not by URL.';
  if (botAssigned(flagValues(rest, ASSIGNEE_FLAGS))) return BOT_REFUSED;
  if (hasFlag(rest, PROJECT_FLAGS)) return NO_PROJECT_FLAG;
  if (hasFlag(rest, LOCAL_FLAGS)) return FILE_FLAG;
  return group === 'pr' && sub === 'review' ? reviewRefusal(rest) : null;
}

function headRefusal(rest: string[]): string | null {
  const head = flagValues(rest, new Set(['-H', '--head']));
  return head.length !== 1 || head[0] === '' || head[0].includes(':') ? 'Name the pushed branch with --head <branch>.' : null;
}

const WORKFLOW_RUNS = new Set(['workflow run', 'run rerun', 'run cancel']);

function cliWrite(group: string, sub: string, raw: string[], scope: RepoScope, role: RoleWrites): WritePlan {
  const command = `${group} ${sub}`;
  if (WORKFLOW_RUNS.has(command)) return refuse(NO_WORKFLOWS, command);
  const valueFlags = valueFlagsOf(command);
  const { argv: rest, negated } = readArgv(raw, valueFlags);
  const why = cliRefusal(group, sub, rest, role, valueFlags, negated);
  if (why !== null) return refuse(why, command);
  const target = repoOf(group, rest, scope, command);
  if ('kind' in target) return target;
  const head = group === 'pr' && sub === 'create' ? headRefusal(rest) : null;
  if (head !== null) return refuse(head, command);
  const oneIssue = role.level === 'issues' && group === 'issue' && sub !== 'create';
  const n = oneIssue && positionals(rest, valueFlags).length === 1 ? prNumber(rest, valueFlags) : undefined;
  if (oneIssue && n === undefined) return refuse(ONE_ISSUE, command);
  return written([group, sub, ...target.args], target.repo, command, group === 'pr' ? prNumber(rest, valueFlags) : undefined, n === undefined ? undefined : `issues/${n}`);
}

const FIELD_VALUES = /^issues\/\d+\/issue-field-values$/;
const API_WRITES: Record<string, readonly RegExp[]> = {
  POST: [/^issues$/, FIELD_VALUES, /^issues\/\d+\/comments$/, /^issues\/\d+\/labels$/, /^issues\/\d+\/assignees$/, /^labels$/, /^pulls$/, /^pulls\/\d+\/comments$/, /^pulls\/\d+\/comments\/\d+\/replies$/, /^pulls\/\d+\/reviews$/],
  PATCH: [/^issues\/\d+$/, /^pulls\/\d+$/, /^issues\/comments\/\d+$/, /^pulls\/comments\/\d+$/],
  DELETE: [/^issues\/\d+\/assignees$/, /^issues\/\d+\/labels\/[\w.-]+$/],
};
const API_FIELD_FLAGS = new Set(['-f', '--raw-field', '-F', '--field']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '-X', '--method', '--input', '--hostname', ...API_FIELD_FLAGS]);
const ISSUE_API = /^issues(?:\/|$)/;
const WORKFLOW_API = /^actions\/(?:workflows\/[^/]+\/dispatches|runs\/\d+\/(?:rerun|rerun-failed-jobs|cancel|force-cancel)|jobs\/\d+\/rerun)$/;
const REVIEW_EVENTS = new Set(['COMMENT', 'REQUEST_CHANGES']);

/** The endpoint less its repos/<owner>/<repo>/ prefix and any query or fragment. */
function endpointTail(endpoint: string): string {
  const path = endpoint.startsWith('/') ? endpoint.slice(1) : endpoint;
  const tail = path.split('/').slice(3).join('/');
  const cut = tail.search(/[?#]/);
  return cut === -1 ? tail : tail.slice(0, cut);
}

type ApiRequest = { why: string } | { method: string; fields: string[]; endpoint: string; stdin: boolean };

/** `--input -` is the one input a write may give, its body from the run's stdin. */
function apiRequest(rest: string[]): ApiRequest {
  if (hasFlag(rest, ['--hostname'])) return { why: FILE_FLAG };
  const inputs = flagValues(rest, new Set(['--input']));
  if (inputs.some((i) => i !== '-') || inputs.length > 1) return { why: FILE_FLAG };
  if (hasFlag(rest, ['-H', '--header'])) return { why: NO_HEADER };
  if (hasFlag(rest, ['-p', '--preview'])) return { why: NO_PREVIEW };
  const fields = flagValues(rest, API_FIELD_FLAGS);
  const typed = flagValues(rest, new Set(['-F', '--field']));
  if (typed.some((f) => f.slice(f.indexOf('=') + 1).startsWith('@'))) return { why: FILE_FLAG };
  const methods = flagValues(rest, new Set(['-X', '--method']));
  const method = (methods.at(-1) ?? (fields.length > 0 ? 'POST' : 'GET')).toUpperCase();
  const endpoints = positionals(rest, API_VALUE_FLAGS);
  if (endpoints.length !== 1) return { why: 'gh api takes one endpoint.' };
  return { method, fields, endpoint: endpoints[0], stdin: inputs.length === 1 };
}

/** The body as GitHub will get it: 1 to 10 {field_id, value} objects with nothing else in them, or null. */
export function fieldValuesBody(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 16_384) return null;
  let body: unknown;
  try {
    body = JSON.parse(input);
  } catch {
    return null;
  }
  if (!Array.isArray(body) || body.length < 1 || body.length > 10) return null;
  const clean = body.map((v: unknown) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const { field_id, value, ...extra } = v as Record<string, unknown>;
    if (Object.keys(extra).length > 0 || !Number.isSafeInteger(field_id) || (field_id as number) <= 0) return null;
    if (!(typeof value === 'string' && value.length <= 1024) && !(typeof value === 'number' && Number.isFinite(value))) return null;
    return { field_id, value };
  });
  return clean.every((c) => c !== null) ? JSON.stringify(clean) : null;
}

/** An issue-field-values write takes its validated body from stdin and never names a human field. */
function fieldValuesPlan(input: unknown, fields: readonly string[], stdin: boolean): { why: string } | { input: string } {
  if (namesHumanField(input, fields)) return { why: HUMAN_FIELDS };
  const body = stdin && fields.length === 0 ? fieldValuesBody(input) : null;
  return body === null ? { why: FIELD_VALUES_INPUT } : { input: body };
}

function apiShapeRefusal(method: string, tail: string, role: RoleWrites): string | null {
  if (!(API_WRITES[method] ?? []).some((re) => re.test(tail))) {
    return method === 'DELETE' || method === 'PUT' ? HARD_LINE : `gh api ${method} ${tail || '/'} is not one of the GitHub writes a hire makes.`;
  }
  return role.level === 'issues' && !ISSUE_API.test(tail) && tail !== 'labels' ? ISSUES_ONLY : null;
}

function reviewEventRefusal(tail: string, fields: string[]): string | null {
  if (!/^pulls\/\d+\/reviews$/.test(tail)) return null;
  const events = fields.filter((f) => f.startsWith('event=')).map((f) => f.slice(6).toUpperCase());
  return events.length > 0 && events.every((e) => REVIEW_EVENTS.has(e)) ? null : 'A hire reviews with event=COMMENT or event=REQUEST_CHANGES, never APPROVE.';
}

function apiWrite(raw: string[], scope: RepoScope, role: RoleWrites, input?: unknown): WritePlan {
  const command = 'api';
  const rest = normalizeArgv(raw, API_VALUE_FLAGS);
  const req = apiRequest(rest);
  if ('why' in req) return refuse(req.why, command);
  const { method, fields, endpoint, stdin } = req;
  const label = labelNameRefusal(method, endpoint);
  if (label !== null) return refuse(label, command);
  const repo = endpointRepo(endpoint);
  if (!repo) return refuse('gh api writes go under repos/<owner>/<repo>/ only.', command);
  if (/[?#]/.test(endpoint)) return refuse(NO_QUERY, command);
  if (!inScope(scope, repo)) return refuse(`${repo} is not one of this hire's repos.`, command);
  const tail = endpointTail(endpoint);
  if (WORKFLOW_API.test(tail)) return refuse(NO_WORKFLOWS, command);
  const why = apiShapeRefusal(method, tail, role) ?? reviewEventRefusal(tail, fields);
  if (why !== null) return refuse(why, command);
  if (botAssigned(assigneeFields(fields))) return refuse(BOT_REFUSED, command);
  const fieldValues = FIELD_VALUES.test(tail);
  const body = fieldValues ? fieldValuesPlan(input, fields, stdin) : null;
  if (body !== null && 'why' in body) return refuse(body.why, command);
  if (stdin && !fieldValues) return refuse(FILE_FLAG, command);
  const pr = /^(?:pulls|issues)\/(\d+)/.exec(tail)?.[1];
  const issue = role.level === 'issues' ? ISSUE_TARGET.exec(tail)?.[0] : undefined;
  if (body !== null) {
    const values = (JSON.parse(body.input) as { field_id: number; value: string | number }[]).map((v) => ({ issueFieldId: v.field_id, value: v.value }));
    return { kind: 'issue-fields', repo: repo.toLowerCase(), issue: Number(pr), values, command: `api ${method} ${tail.replace(/\d+/g, 'N')}`, ...(issue ? { issuePath: issue } : {}) };
  }
  return written(['api', ...rest], repo.toLowerCase(), `api ${method} ${tail.replace(/\/labels\/[\w.-]+$/, '/labels/NAME').replace(/\d+/g, 'N')}`, pr ? Number(pr) : undefined, issue);
}

/** Plan an argv the read planner called a write. Every write names exactly one repo. */
export function planWrite(argv: string[], scope: RepoScope, role: RoleWrites = {}, input?: unknown): WritePlan {
  if (argv.some((a) => flagName(a) === '--hostname')) return refuse('gh reaches github.com only.', argv.slice(0, 2).join(' '));
  const [group = '', sub = '', ...rest] = argv;
  if (group === 'api') return apiWrite(argv.slice(1), scope, role, input);
  return cliWrite(group, sub, rest, scope, role);
}

export const TAINTED_WRITE_MESSAGE = "This run read outside content, such as a public repo or a web page, so it can't write to GitHub. Send your owner the change instead: the issue, the files, the diff, and what you tested.";
export const UPKEEP_ONLY =
  'This run read outside content, such as a public repo or a web page, so on GitHub it may only label, assign, comment on, close or reopen an issue, or create a label. For anything else, send your owner the change instead.';
export const UPKEEP_LABEL_NAME =
  'gh api removes a label only when its name is letters, digits, ".", "_" or "-", and not "." or "..". For any other name use gh issue edit N --remove-label NAME.';
export const UPKEEP_BODY = 'Give the comment with --body.';
export const upkeepPublicRepo = (repo: string, why: string): string =>
  `This run read outside content, so it can't change issues on ${repo}: ${UPKEEP_REPO_WHY[why] ?? 'the repo is public'}. Send your owner the change instead: the issue, the labels, assignees or state it needs, and why.`;
const UPKEEP_REPO_WHY: Record<string, string> = {
  'lookup-failed': "GitHub didn't confirm it is a private org repo, so it counts as public",
  'outside-org': "it isn't one of the org's own repos",
};
export const UPKEEP_LINK =
  "This run read outside content, so text it writes to GitHub can't carry a link, an image or HTML: no //, www., ![, ](, <tag>, a [ref]: line (in a quote or list too), or an &# or &name; character reference. Write it as plain text, or send your owner the text instead.";
/** Text a reader's browser would fetch or follow: a URL or www. host, an image, an inline or reference link, any HTML tag, or any of those spelled with character references. */
const LINK_TEXT = /\/\/|!\[|\]\(|\bwww\.|<[a-z!/?]|^[ \t>*+\-\d.)]*\[[^\]\n]*\]:|&(?:#|[a-z][a-z\d]{0,31};)/im;

/** What a run that read outside content may still write: issue upkeep, never text that edits an issue or a label. */
const UPKEEP_CLI: Record<string, readonly string[]> = {
  'issue edit': ['--add-label', '--remove-label', '--add-assignee', '--remove-assignee'],
  'issue comment': ['-b', '--body'],
  'issue close': ['-c', '--comment', '-r', '--reason'],
  'issue reopen': ['-c', '--comment'],
  'label create': ['-c', '--color', '-d', '--description'],
};

const UPKEEP_API: readonly { method: string; path: RegExp; fields: readonly string[] }[] = [
  { method: 'POST', path: /^issues\/\d+\/comments$/, fields: ['body'] },
  { method: 'POST', path: /^issues\/\d+\/labels$/, fields: ['labels[]'] },
  { method: 'DELETE', path: /^issues\/\d+\/labels\/[\w.-]+$/, fields: [] },
  { method: 'POST', path: /^issues\/\d+\/assignees$/, fields: ['assignees[]'] },
  { method: 'DELETE', path: /^issues\/\d+\/assignees$/, fields: ['assignees[]'] },
  { method: 'PATCH', path: /^issues\/\d+$/, fields: ['state', 'state_reason'] },
  { method: 'POST', path: /^labels$/, fields: ['name', 'color', 'description'] },
];

/** The flags and positionals of an upkeep argv, or why it is refused. Every flag allowed here takes a value. */
function upkeepArgs(rest: string[], valueFlags: Set<string>): { flags: string[]; positionals: string[] } | { why: string } {
  const flags: string[] = [];
  const named: string[] = [];
  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    if (valueFlags.has(a)) {
      if (i + 1 >= rest.length) return { why: UPKEEP_ONLY };
      flags.push(a, rest[i + 1]);
      i += 2;
    } else if (a.startsWith('-')) return { why: UPKEEP_ONLY };
    else {
      named.push(a);
      i += 1;
    }
  }
  return { flags, positionals: named };
}

function upkeepCli(group: string, sub: string, raw: string[], scope: RepoScope): WritePlan {
  const command = `${group} ${sub}`;
  const allowed = UPKEEP_CLI[command];
  if (!allowed) return refuse(UPKEEP_ONLY, command);
  const valueFlags = new Set([...REPO_FLAGS, ...allowed]);
  const rest = readArgv(raw, valueFlags).argv;
  const read = upkeepArgs(rest, valueFlags);
  if ('why' in read) return refuse(read.why, command);
  const label = group === 'label';
  if (read.positionals.length !== 1 || (label ? read.positionals[0] === '' : !/^\d+$/.test(read.positionals[0]))) return refuse(label ? 'Name one label.' : ONE_ISSUE, command);
  if (command === 'issue comment' && !hasFlag(read.flags, ['-b', '--body'])) return refuse(UPKEEP_BODY, command);
  if (botAssigned(flagValues(read.flags, ASSIGNEE_FLAGS))) return refuse(BOT_REFUSED, command);
  if ([...read.positionals, ...read.flags].some((a) => LINK_TEXT.test(a))) return refuse(UPKEEP_LINK, command);
  const named = flagValues(rest, REPO_FLAGS);
  if (named.length > 1) return refuse('Name one repo with -R.', command);
  let repo: string;
  let args = rest;
  if (named.length === 1) {
    if (!inScope(scope, named[0])) return refuse(`${named[0]} is not one of this hire's repos.`, command);
    repo = named[0].toLowerCase();
  } else {
    const d = defaultRepo(scope);
    if ('why' in d) return refuse(d.why, command);
    repo = d.repo;
    args = [...rest, '-R', repo];
  }
  const issue = label ? undefined : `issues/${read.positionals[0]}`;
  const plan = written([group, sub, ...args], repo, command, undefined, issue);
  return { ...plan, privateOnly: true };
}

function upkeepApi(raw: string[], scope: RepoScope): WritePlan {
  const command = 'api';
  const rest = normalizeArgv(raw, API_VALUE_FLAGS);
  const req = apiRequest(rest);
  if ('why' in req) return refuse(req.why, command);
  const { method, fields, endpoint, stdin } = req;
  if (stdin) return refuse(UPKEEP_ONLY, command);
  const label = labelNameRefusal(method, endpoint);
  if (label !== null) return refuse(label, command);
  const repo = endpointRepo(endpoint);
  if (!repo) return refuse('gh api writes go under repos/<owner>/<repo>/ only.', command);
  if (/[?#]/.test(endpoint)) return refuse(NO_QUERY, command);
  if (!inScope(scope, repo)) return refuse(`${repo} is not one of this hire's repos.`, command);
  const tail = endpointTail(endpoint);
  const shape = UPKEEP_API.find((s) => s.method === method && s.path.test(tail));
  if (!shape) return refuse(UPKEEP_ONLY, command);
  if (fields.some((f) => !f.includes('=') || !shape.fields.includes(f.slice(0, f.indexOf('='))))) return refuse(UPKEEP_ONLY, command);
  if (botAssigned(assigneeFields(fields))) return refuse(BOT_REFUSED, command);
  if (fields.some((f) => LINK_TEXT.test(f.slice(f.indexOf('=') + 1)))) return refuse(UPKEEP_LINK, command);
  const issue = /^issues\/\d+/.exec(tail)?.[0];
  const plan = written(['api', ...rest], repo.toLowerCase(), `api ${method} ${tail.replace(/\/labels\/[\w.-]+$/, '/labels/NAME').replace(/\d+/g, 'N')}`, undefined, issue);
  return { ...plan, privateOnly: true };
}

/** Plan a write on a run that read outside content: issue upkeep in the hire's repos, and nothing else. */
export function planUpkeep(argv: string[], scope: RepoScope): WritePlan {
  if (argv.some((a) => flagName(a) === '--hostname')) return refuse('gh reaches github.com only.', argv.slice(0, 2).join(' '));
  const [group = '', sub = '', ...rest] = argv;
  if (group === 'api') return upkeepApi(argv.slice(1), scope);
  return upkeepCli(group, sub, rest, scope);
}
