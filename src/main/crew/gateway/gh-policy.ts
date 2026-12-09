/**
 * What the gateway still decides about a run's `gh` argv. gh runs with the owner's token outside the sandbox, so anything
 * that would hand the token out, or read or write the gateway's own disk, is refused. Reads are open. Writes are an
 * allowlist of the families a hire works in, so any other write, a new admin endpoint included, is refused as NO_ADMIN.
 */
import { CREW_ORG, flagName, readArgv } from './argv';

export const APPROVED_FIELD_ID = 46800985;
export const APPROVED_FIELD_NODE_ID = 'IFSS_kgDOAsogWQ';
export const APPROVED_OPTION_ID = 81923198;

export const TAINTED_WRITE_MESSAGE = "This run read outside content, such as a public repo or a web page, so it can't write to GitHub. Send your owner the change instead: the issue, the files, the diff, and what you tested.";
export const TOKEN_SAFETY = "The gateway runs gh with your owner's token, so this form is not run. Give text inline with --body or -f, and stdin with --input -.";
export const NO_ADMIN_MERGE = 'gh pr merge --admin skips branch protection, so it is never run. Merge without it.';
export const NO_ADMIN = "A hire writes code, issues, comments, pull requests, labels, milestones, releases and boards. Repo and org administration (settings, hooks, keys, collaborators, secrets, variables, protection and the rest) is the owner's, so this is not run. Ask your owner.";
export const MERGE_ONLY_BY_PR = 'A pull request is merged only with gh pr merge, which checks branch protection first.';
export const NO_WORKFLOWS = 'A hire never starts, re-runs or cancels a workflow. Ask for a deploy with request_deploy; the Hub dispatches it once the owner approves.';
export const NO_APPROVED = "Approved for Development = Approved is a person's approval for a build. A hire never sets it; Needs Review and Not Approved are fine. Ask your owner.";
export const NO_PR_APPROVAL = "A hire never approves a pull request: under the owner's token it would count as the owner's review. Ask your owner to review it.";
export const ISSUE_FIELD_FORM =
  'Set issue fields only with a JSON array of {"field_id": <plain number>, "value": "<option name>"} on stdin: echo \'[{"field_id":19848835,"value":"High"}]\' | gh api -X POST repos/<owner>/<repo>/issues/<n>/issue-field-values --input -. Any other form is not run, so Approved for Development can never be set by accident.';
export const CODE_BY_PUSH = 'Code reaches GitHub only through git push, which checks the branch first. Commit in your clone and push a branch.';
export const NO_WEB = 'A run cannot open a browser.';
export const NO_URL_ENDPOINT = 'gh api takes a path on github.com, not a URL.';
export const NO_ENV_FILTER = 'A --jq or --template filter cannot read the environment.';
export const NO_DOT_PATH = 'gh api takes a plain path: no . or .. segments, and no encoded dots or slashes.';
export const NO_WRITE_QUERY = 'A write takes its values as fields (-f, -F or --input -), never as a ? query string on the path.';
export const NO_RELEASE = 'A hire never creates, edits or deletes a release: publishing one can start a deploy. Ask your owner to do it.';
export const NO_DELETE = 'A hire never deletes a label or a comment. Ask your owner to do it.';
export const NO_DEPLOY_BASE = 'A merge into production or a release/ branch can start a deploy, so a hire never merges into one or retargets a pull request at one. Ask your owner.';
export const MERGE_MOVED = "The pull request's base or head changed while the merge was being checked, so it was not merged. Read it again and retry.";
/** Branches whose merges can deploy. */
export const DEPLOY_BASE = /^(?:refs\/heads\/)?(?:production|release\/.+)$/i;

/** Flags whose next argument is their value, so normalising never reads a value as a flag. */
const VALUE_FLAGS = new Set([
  '-R', '--repo', '-q', '--jq', '-t', '--template', '--json', '-L', '--limit', '-s', '--state', '-S', '--search', '-A', '--author', '-a', '--assignee',
  '-l', '--label', '-B', '--base', '-H', '--head', '--header', '-w', '--workflow', '-u', '--user', '-c', '--commit', '-e', '--event', '-j', '--job',
  '--attempt', '-O', '--order', '--sort', '--created', '-m', '--milestone', '--app', '--mention', '-b', '--body', '-T', '--title', '-f', '--raw-field',
  '-F', '--field', '--input', '-X', '--method', '-p', '--preview', '--cache', '--owner', '--format', '--hostname', '--body-file', '--output', '-o',
  '--id', '--field-id', '--project-id', '--single-select-option-id', '--text', '--number', '--date', '--iteration-id', '--url', '-D', '--dir',
  '--add-label', '--remove-label', '--add-assignee', '--remove-assignee', '--add-reviewer', '--remove-reviewer', '-r', '--reviewer',
  '--add-project', '--remove-project', '--subject', '--match-head-commit', '--color', '-d', '--description', '--name', '--ref', '--visibility',
  '--recover',
]);

/** Short flags that take no value under these commands, though the same letter does elsewhere. */
const BOOLEAN_SHORTS: Record<string, readonly string[]> = {
  'pr create': ['-d'],
  'pr list': ['-d'],
  'pr merge': ['-d'],
  'pr review': ['-a', '-c', '-r'],
  'pr view': ['-c'],
  'issue view': ['-c'],
  'release create': ['-d'],
  'repo create': ['-c'],
};

function valueFlagsFor(args: readonly string[]): ReadonlySet<string> {
  const booleans = BOOLEAN_SHORTS[`${args[0]} ${args[1]}`];
  return booleans ? new Set([...VALUE_FLAGS].filter((f) => !booleans.includes(f))) : VALUE_FLAGS;
}

const REFUSED_GROUPS = new Set(['auth', 'extension', 'alias', 'codespace', 'browse', 'config', 'completion', 'gpg-key', 'ssh-key']);
const REFUSED_SUBS: Record<string, readonly string[]> = {
  repo: ['clone'],
  run: ['download', 'rerun', 'cancel', 'delete'],
  pr: ['checkout'],
  release: ['download', 'upload'],
  gist: ['clone', 'create', 'edit'],
  workflow: ['run', 'enable', 'disable'],
  attestation: ['download'],
};
const DISK_FLAGS = new Set(['--body-file', '--output', '-o', '-D', '--dir', '--hostname', '--env-file', '--clone', '--notes-file', '--template-file', '--recover']);
/** Flags that name a file on the gateway's disk only under these commands; elsewhere the same letter means something else. */
const SUB_DISK_FLAGS: Record<string, ReadonlySet<string>> = {
  'secret set': new Set(['-f', '--env-file']),
  'variable set': new Set(['-f', '--env-file']),
  'repo create': new Set(['--source']),
};
const FIELD_FLAGS = new Set(['-f', '--raw-field', '-F', '--field']);
const TYPED_FIELD_FLAGS = new Set(['-F', '--field']);
const READS_ENV = /\$ENV\b|(^|[^.\w$])env\b|\bgetenv\b/;
const FILTER_FLAGS = new Set(['-q', '--jq', '-t', '--template']);
/** Workflow, run and dispatch paths. Other Actions writes, such as secrets and variables, are admin. */
const WORKFLOW_PATH = /^\/?repos\/[^/]+\/[^/]+\/(actions\/(?:workflows|runs|jobs)\/|dispatches(?:[/?#]|$)|check-suites\/[^/]+\/rerequest|check-runs\/[^/]+\/rerequest)/i;
const MERGE_PATH = /^\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?(?:[?#]|$)/i;
const MERGE_MUTATIONS = /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/;
const WORKFLOW_MUTATIONS = /\b(rerequestCheckSuite|createWorkflowDispatch|cancelWorkflowRun|rerunWorkflowRun|enableWorkflow|disableWorkflow)\b/;
const REVIEW_PATH = /^\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews(?:[/?#]|$)/i;
const REVIEW_MUTATIONS = /\b(addPullRequestReview|submitPullRequestReview)\b/;
const APPROVE_ENUM = /\bAPPROVE\b/;
const APPROVE_EVENT = /\bevent["']?\s*[:=]\s*["']?approve\b/i;
const GH_ORIGIN = /:\/\//;
const DOT_PATH = /(?:^|\/)\.{1,2}(?:[/?#]|$)|%2e|%2f|%5c|\\/i;

export interface GhCall {
  /** argv as gh reads it: grouped short flags split, `--flag=value` given as flag then value. */
  argv: string[];
  group: string;
  sub: string;
  /** Every value of every -f/-F field, for the checks that read bodies. */
  fields: string[];
  /** The arguments that are not flags or flag values, after group and sub. */
  positional: string[];
  method: string | null;
  endpoint: string | null;
}

const valuesOf = (argv: readonly string[], names: ReadonlySet<string>): string[] => {
  const out: string[] = [];
  for (let i = 0; i < argv.length - 1; i += 1) if (names.has(argv[i])) out.push(argv[i + 1]);
  return out;
};

export function readCall(args: readonly string[]): GhCall {
  const valueFlags = valueFlagsFor(args);
  const argv = readArgv(args, valueFlags).argv;
  const plain: string[] = [];
  let valueNext = false;
  for (const [i, a] of argv.entries()) {
    if (valueNext) {
      valueNext = false;
      continue;
    }
    if (a === '--') {
      plain.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a !== '-') valueNext = valueFlags.has(a);
    else plain.push(a);
  }
  const [group = '', rawSub = '', ...rest] = plain;
  const sub = group === 'api' && !/^[a-z][\w+.-]*:\/\//i.test(rawSub) ? rawSub.replaceAll(/\/{2,}/g, '/') : rawSub;
  const method = valuesOf(argv, new Set(['-X', '--method'])).at(-1)?.toUpperCase() ?? null;
  return { argv, group, sub, fields: valuesOf(argv, FIELD_FLAGS), positional: rest, method, endpoint: group === 'api' ? (sub || null) : (rest[0] ?? null) };
}

/** gh api sends a write when a method other than GET is named, or when fields or a body go with no method. */
export function apiWrites(call: GhCall): boolean {
  if (call.method !== null) return call.method !== 'GET' && call.method !== 'HEAD';
  if (call.endpoint === 'graphql') return true;
  return call.fields.length > 0 || call.argv.includes('--input');
}

const READ_SUBS: Record<string, readonly string[]> = {
  issue: ['list', 'view', 'status'],
  pr: ['list', 'view', 'diff', 'checks', 'status'],
  repo: ['list', 'view'],
  release: ['list', 'view'],
  run: ['list', 'view', 'watch'],
  workflow: ['list', 'view'],
  search: ['issues', 'prs', 'code', 'commits', 'repos'],
  label: ['list'],
  project: ['list', 'view', 'field-list', 'item-list'],
  org: ['list'],
  cache: ['list'],
  ruleset: ['list', 'view', 'check'],
  gist: ['list', 'view'],
  variable: ['list', 'get'],
  secret: ['list'],
};

/** A read changes nothing on GitHub. A graphql call is a write unless its query is plainly not a mutation. */
export function isRead(call: GhCall, input?: string): boolean {
  if (call.group === 'status') return true;
  if (call.group === 'api') {
    if (call.endpoint === 'graphql') {
      const text = [...call.fields, input ?? ''].map((t) => unescaped(t) ?? 'mutation').join('\n');
      if (/\bmutation\b/i.test(text) || call.argv.includes('--input')) return false;
      return call.method === null || !apiWrites(call);
    }
    return !apiWrites(call);
  }
  return READ_SUBS[call.group]?.includes(call.sub) ?? false;
}

function tokenSafety(call: GhCall): string | null {
  if (call.argv.some((a) => DISK_FLAGS.has(flagName(a)))) return TOKEN_SAFETY;
  if (readsLocalFile(call)) return TOKEN_SAFETY;
  if (call.group !== 'api' && call.argv.includes('-F')) return TOKEN_SAFETY;
  if (call.group === 'release' && call.sub === 'create' && call.positional.length > 1) return TOKEN_SAFETY;
  for (let i = 0; i < call.argv.length - 1; i += 1) {
    if (TYPED_FIELD_FLAGS.has(call.argv[i]) && call.argv[i + 1].includes('=@')) return TOKEN_SAFETY;
    if (call.argv[i] === '--input' && call.argv[i + 1] !== '-') return TOKEN_SAFETY;
  }
  if (valuesOf(call.argv, FILTER_FLAGS).some((f) => READS_ENV.test(f))) return NO_ENV_FILTER;
  if (call.group === 'api' && call.endpoint !== null && GH_ORIGIN.test(call.endpoint)) return NO_URL_ENDPOINT;
  if (call.group === 'api' && call.endpoint !== null && DOT_PATH.test(call.endpoint)) return NO_DOT_PATH;
  return null;
}

function readsLocalFile(call: GhCall): boolean {
  const flags = SUB_DISK_FLAGS[`${call.group} ${call.sub}`];
  return flags !== undefined && call.argv.some((a) => flags.has(flagName(a)));
}

function webRefusal(call: GhCall): string | null {
  if (call.argv.includes('--web')) return NO_WEB;
  const workflowFlag = (call.group === 'run' && call.sub === 'list') || (call.group === 'workflow' && call.sub === 'list');
  return call.argv.includes('-w') && !workflowFlag ? NO_WEB : null;
}

function workflowRefusal(call: GhCall, input: string | undefined): string | null {
  if ((call.group === 'workflow' && ['run', 'enable', 'disable'].includes(call.sub)) || (call.group === 'run' && ['rerun', 'cancel', 'delete'].includes(call.sub))) return NO_WORKFLOWS;
  if (call.group !== 'api') return null;
  if (call.endpoint === 'graphql') return WORKFLOW_MUTATIONS.test([...call.fields, input ?? ''].join('\n')) ? NO_WORKFLOWS : null;
  return call.endpoint !== null && apiWrites(call) && WORKFLOW_PATH.test(call.endpoint) ? NO_WORKFLOWS : null;
}

const APPROVED_VALUE = new RegExp(`(?<!not[\\s_-]*)\\bapproved\\b|(^|[^\\d])${APPROVED_OPTION_ID}([^\\d]|$)`, 'i');

const UNICODE_ESCAPE = /\\u(?:\{([0-9a-f]{1,6})\}|([0-9a-f]{4}))/gi;
const MAX_DECODE_ROUNDS = 8;

/** The text as GitHub reads it, with JSON and GraphQL \u escapes undone at any depth; null when it never settles. */
export function unescaped(text: string): string | null {
  let cur = text;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = cur
      .replace(UNICODE_ESCAPE, (m, braced: string | undefined, plain: string | undefined) => {
        const cp = Number.parseInt(braced ?? plain ?? '', 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      })
      .replaceAll('\\\\', '\\');
    if (next === cur) return cur;
    cur = next;
  }
  return null;
}

const FIELD_VALUES_PATH = /\/issues\/[^/]+\/issue-field-values(?:\/([^/?#]*))?\/?(?:[?#].*)?$/i;
const FIELD_KEY = /field/i;
const SAFE_APPROVED_VALUES = /^(?:needs review|not approved)$/i;
const CANONICAL_ID = /^[1-9]\d*$/;

const decodedPath = (endpoint: string): string | null => {
  try {
    return decodeURIComponent(endpoint);
  } catch {
    return null;
  }
};

/** A field id as GitHub would read it, or null when it is not a plain positive integer. */
function fieldId(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : null;
  return typeof v === 'string' && CANONICAL_ID.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
}

/** One `{field_id, value}` entry is provably not Approved = Approved. */
function entrySafe(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  if (!keys.includes('field_id') || keys.some((k) => k !== 'field_id' && k !== 'value')) return false;
  const { field_id: raw, value } = entry as { field_id: unknown; value: unknown };
  const id = fieldId(raw);
  if (id === null) return false;
  return id !== APPROVED_FIELD_ID || (typeof value === 'string' && SAFE_APPROVED_VALUES.test(value));
}

function fieldEntries(call: GhCall, input: string | undefined): unknown[] | null {
  if (call.argv.includes('--input')) {
    if (call.fields.length > 0 || input === undefined) return null;
    try {
      const body = JSON.parse(input) as unknown;
      if (Array.isArray(body)) return body;
      const keys = typeof body === 'object' && body !== null ? Object.keys(body) : [];
      const list = (body as { issue_field_values?: unknown } | null)?.issue_field_values;
      return keys.length === 1 && Array.isArray(list) ? list : null;
    } catch {
      return null;
    }
  }
  const entry: Record<string, string> = {};
  for (const f of call.fields) {
    const eq = f.indexOf('=');
    const key = eq < 0 ? f : f.slice(0, eq);
    if (key in entry) return null;
    entry[key] = f.slice(eq + 1);
  }
  return [entry];
}

/** Whether any -f/-F key or JSON body key, at any depth, names a field. */
function namesFieldKey(call: GhCall, input: string | undefined): boolean {
  if (call.fields.some((f) => FIELD_KEY.test(f.split('=', 1)[0]))) return true;
  if (input === undefined || !call.argv.includes('--input')) return false;
  const walk = (v: unknown): boolean =>
    typeof v === 'object' && v !== null && (Array.isArray(v) ? v.some(walk) : Object.entries(v).some(([k, x]) => FIELD_KEY.test(k) || walk(x)));
  try {
    return walk(JSON.parse(input));
  } catch {
    return FIELD_KEY.test(unescaped(input) ?? 'field');
  }
}

function restFieldRefusal(call: GhCall, input: string | undefined): string | null {
  const endpoint = decodedPath(call.endpoint ?? '');
  if (endpoint === null) return ISSUE_FIELD_FORM;
  const path = FIELD_VALUES_PATH.exec(endpoint);
  if (!path) return namesFieldKey(call, input) ? ISSUE_FIELD_FORM : null;
  if (path[1]) {
    const id = fieldId(path[1]);
    if (id === null) return ISSUE_FIELD_FORM;
    return id === APPROVED_FIELD_ID ? NO_APPROVED : null;
  }
  const entries = fieldEntries(call, input);
  if (entries === null || entries.length === 0) return ISSUE_FIELD_FORM;
  if (entries.every(entrySafe)) return null;
  return entries.some((e) => fieldId((e as { field_id?: unknown } | null)?.field_id) === APPROVED_FIELD_ID) ? NO_APPROVED : ISSUE_FIELD_FORM;
}

const BOARD_PATH = /^\/?(?:orgs|users)\/[^/]+\/projectsV2(?:[/?#]|$)/i;

/** A board's own Approved column is unused, but setting it is refused all the same. */
function boardApproved(texts: readonly string[]): string | null {
  const decoded = texts.map(unescaped);
  if (decoded.includes(null)) return NO_APPROVED;
  return (decoded as string[]).some((t) => APPROVED_VALUE.test(t)) ? NO_APPROVED : null;
}

/**
 * Fail closed on issue fields: a write is let through only when every field it sets is proven, as GitHub parses
 * numbers, not to be Approved for Development set to Approved. GraphQL issue-field writes cannot be proven, so they
 * are refused. A board item edit naming Approved or its option id is refused too.
 */
export function issueFieldRefusal(call: GhCall, input: string | undefined): string | null {
  if (call.group === 'project' && call.sub === 'item-edit') return boardApproved(call.argv);
  if (call.group !== 'api' || call.endpoint === null) return null;
  if (BOARD_PATH.test(call.endpoint)) return boardApproved([...call.fields, input ?? '']);
  if (call.endpoint === 'graphql') {
    const decoded = [...call.fields, input ?? ''].map(unescaped);
    if (decoded.includes(null)) return NO_APPROVED;
    return (decoded as string[]).some((t) => /issue_?field/i.test(t) || t.includes(APPROVED_FIELD_NODE_ID)) ? ISSUE_FIELD_FORM : null;
  }
  return restFieldRefusal(call, input);
}

function mergesOutsidePr(call: GhCall, input: string | undefined): boolean {
  if (call.group !== 'api' || call.endpoint === null) return false;
  if (call.endpoint !== 'graphql') return apiWrites(call) && MERGE_PATH.test(call.endpoint);
  return [...call.fields, input ?? ''].some((t) => MERGE_MUTATIONS.test(unescaped(t) ?? ''));
}

const decodedBody = (call: GhCall, input: string | undefined): string => [...call.fields, input ?? ''].map((t) => unescaped(t) ?? t).join('\n');

/** gh pr review's own flags: -a approves; -b, -F and -R take a value. */
const PR_REVIEW_VALUES = new Set(['-b', '--body', '-F', '--body-file', '-R', '--repo']);

function approvesPr(args: readonly string[], call: GhCall, input: string | undefined): boolean {
  if (call.group === 'pr' && call.sub === 'review') {
    const argv = readArgv(args, PR_REVIEW_VALUES).argv;
    for (let i = 0; i < argv.length; i += PR_REVIEW_VALUES.has(argv[i]) ? 2 : 1) if (argv[i] === '-a' || flagName(argv[i]) === '--approve') return true;
    return false;
  }
  if (call.group !== 'api' || call.endpoint === null) return false;
  const body = decodedBody(call, input);
  const approves = APPROVE_ENUM.test(body) || APPROVE_EVENT.test(body);
  if (call.endpoint === 'graphql') return approves && REVIEW_MUTATIONS.test(body);
  return approves && apiWrites(call) && REVIEW_PATH.test(call.endpoint);
}

/** The write families a hire works in. Anything not listed is administration, and so is refused by default. */
const WRITE_SUBS: Record<string, readonly string[]> = {
  issue: ['create', 'comment', 'edit', 'close', 'reopen', 'lock', 'unlock', 'pin', 'unpin'],
  pr: ['create', 'edit', 'merge', 'comment', 'review', 'close', 'reopen', 'ready', 'lock', 'unlock', 'update-branch'],
  label: ['create', 'edit', 'clone'],
};
const WRITE_PATH = new RegExp(
  '^/?(?:repos/[^/]+/[^/]+/(?:issues|pulls|labels|milestones|comments|commits/[^/?#]+/comments)' +
    '|(?:orgs|users)/[^/]+/projectsV2/\\d+/items)(?:[/?#]|$)',
  'i',
);
const DISMISS_PATH = /\/reviews\/[^/]+\/dismissals(?:[/?#]|$)/i;
const WRITE_MUTATIONS = new Set([
  'createIssue', 'updateIssue', 'closeIssue', 'reopenIssue', 'pinIssue', 'unpinIssue', 'lockLockable', 'unlockLockable', 'addSubIssue',
  'removeSubIssue', 'reprioritizeSubIssue', 'addBlockedBy', 'removeBlockedBy', 'updateIssueIssueType', 'setIssueFieldValue',
  'addAssigneesToAssignable', 'removeAssigneesFromAssignable', 'replaceActorsForAssignable',
  'addComment', 'updateIssueComment', 'addReaction', 'removeReaction', 'minimizeComment', 'unminimizeComment',
  'createPullRequest', 'updatePullRequest', 'closePullRequest', 'reopenPullRequest', 'markPullRequestReadyForReview', 'convertPullRequestToDraft',
  'disablePullRequestAutoMerge', 'updatePullRequestBranch', 'requestReviews',
  'addPullRequestReview', 'submitPullRequestReview', 'updatePullRequestReview', 'deletePullRequestReview', 'addPullRequestReviewComment',
  'addPullRequestReviewThread', 'addPullRequestReviewThreadReply', 'updatePullRequestReviewComment',
  'resolveReviewThread', 'unresolveReviewThread', 'markFileAsViewed', 'unmarkFileAsViewed',
  'addLabelsToLabelable', 'removeLabelsFromLabelable', 'clearLabelsFromLabelable', 'createLabel', 'updateLabel', '__typename',
]);
const PROJECT_SUBS: readonly string[] = ['item-add', 'item-edit', 'item-archive'];
const PROJECT_MUTATION = /^(?:addProjectV2ItemById|updateProjectV2ItemFieldValue|clearProjectV2ItemFieldValue|archiveProjectV2Item|unarchiveProjectV2Item|updateProjectV2ItemPosition)$/;
const CODE_PATH = /^\/?repos\/[^/]+\/[^/]+\/(?:git|contents|merges|merge-upstream)(?:[/?#]|$)/i;
const CODE_MUTATIONS = /\b(?:createCommitOnBranch|createRef|updateRefs?|deleteRef|mergeBranch|createLinkedBranch|revertPullRequest)\b/;
/** Commands that make a branch or commit on GitHub without a push. */
const CODE_SUBS: Record<string, readonly string[]> = { repo: ['sync'], pr: ['revert'], issue: ['develop'] };

const GQL_SKIP = [/[\s,﻿]+/y, /#[^\n\r]*/y];
const GQL_STRING = [/"""(?:\\"""|(?!""")[\s\S])*"""/y, /"(?:\\.|[^"\\\n\r])*"/y];
const GQL_LEXEMES = [/\.\.\./y, /[_A-Za-z]\w*/y, /-?\d[\d.eE+-]*/y, /[{}()[\]:!$=@|&]/y];
const GQL_NAME = /^[_A-Za-z]/;

function lexeme(doc: string, at: number, patterns: readonly RegExp[]): string | null {
  for (const re of patterns) {
    re.lastIndex = at;
    const m = re.exec(doc);
    if (m) return m[0];
  }
  return null;
}

function gqlTokens(doc: string): string[] | null {
  const out: string[] = [];
  let at = 0;
  while (at < doc.length) {
    const skip = lexeme(doc, at, GQL_SKIP);
    const str = skip === null ? lexeme(doc, at, GQL_STRING) : null;
    const t = skip ?? str ?? lexeme(doc, at, GQL_LEXEMES);
    if (t === null) return null;
    if (skip === null) out.push(str === null ? t : '"');
    at += t.length;
  }
  return out;
}

interface GqlScan { depth: number; paren: number; op: string; atStart: boolean; fields: string[] }

function scanBrace(s: GqlScan, t: string): boolean {
  s.depth += t === '{' ? 1 : -1;
  if (s.depth === 0) [s.op, s.atStart] = ['', true];
  return s.depth >= 0;
}

function scanToken(s: GqlScan, tokens: readonly string[], k: number): boolean {
  const t = tokens[k];
  if (t === '(' || t === ')') {
    s.paren += t === '(' ? 1 : -1;
    return s.paren >= 0;
  }
  if (s.paren > 0) return true;
  if (t === '{' || t === '}') return scanBrace(s, t);
  if (s.depth === 0 && s.atStart) {
    [s.op, s.atStart] = [t, false];
    return ['query', 'mutation', 'subscription', 'fragment'].includes(t);
  }
  if (s.depth !== 1 || s.op !== 'mutation') return true;
  if (t === '...') return false;
  if (GQL_NAME.test(t) && tokens[k - 1] !== '@' && tokens[k + 1] !== ':') s.fields.push(t);
  return true;
}

/** The root fields of every mutation in a GraphQL document, or null when it cannot be read with certainty. */
export function mutationFields(doc: string): string[] | null {
  const tokens = gqlTokens(doc);
  if (!tokens) return null;
  const s: GqlScan = { depth: 0, paren: 0, op: '', atStart: true, fields: [] };
  for (const k of tokens.keys()) if (!scanToken(s, tokens, k)) return null;
  return s.depth === 0 && s.paren === 0 ? s.fields : null;
}

function graphqlDocuments(call: GhCall, input: string | undefined): string[] {
  const docs = call.fields.filter((f) => f.startsWith('query=')).map((f) => f.slice('query='.length));
  if (input === undefined || !call.argv.includes('--input')) return docs;
  try {
    const body = JSON.parse(input) as unknown;
    for (const op of Array.isArray(body) ? body : [body]) {
      const query = (op as { query?: unknown } | null)?.query;
      docs.push(typeof query === 'string' ? query : '!');
    }
  } catch {
    docs.push(input);
  }
  return docs;
}

function writesOnlyAllowedMutations(call: GhCall, input: string | undefined): boolean {
  const docs = graphqlDocuments(call, input);
  if (docs.length === 0) return false;
  return docs.every((doc) => {
    const fields = mutationFields(doc);
    return fields !== null && fields.length > 0 && fields.every((f) => WRITE_MUTATIONS.has(f) || PROJECT_MUTATION.test(f));
  });
}

function writesCode(call: GhCall, input: string | undefined): boolean {
  if (CODE_SUBS[call.group]?.includes(call.sub)) return true;
  if (call.group !== 'api' || call.endpoint === null) return false;
  if (call.endpoint === 'graphql') return CODE_MUTATIONS.test(decodedBody(call, input));
  return CODE_PATH.test(call.endpoint);
}

function isAllowedWrite(call: GhCall, input: string | undefined): boolean {
  if (call.group === 'project') return PROJECT_SUBS.includes(call.sub);
  if (call.group !== 'api') return WRITE_SUBS[call.group]?.includes(call.sub) ?? false;
  if (call.endpoint === null) return false;
  if (call.endpoint === 'graphql') return writesOnlyAllowedMutations(call, input);
  return WRITE_PATH.test(call.endpoint) && !DISMISS_PATH.test(call.endpoint);
}

const notRun = (call: GhCall): string => {
  const command = [call.group, call.sub].filter(Boolean).join(' ');
  return `gh ${command} is not run from a hire's gateway.`;
};

const RELEASE_PATH = /^\/?repos\/[^/]+\/[^/]+\/releases(?:[/?#]|$)/i;
const RELEASE_MUTATIONS = /\b(?:createRelease|updateRelease|deleteRelease)\b/;
/** A label itself, not a label on an issue. */
const LABEL_PATH = /^\/?repos\/[^/]+\/[^/]+\/labels\/[^/?#]+\/?(?:[?#].*)?$/i;
const COMMENT_PATH = /^\/?repos\/[^/]+\/[^/]+\/(?:issues\/|pulls\/)?comments\/\d+\/?(?:[?#].*)?$/i;
const DELETE_MUTATIONS = /\b(?:deleteLabel|deleteIssueComment|deletePullRequestReviewComment|deleteDiscussionComment|deleteCommitComment)\b/;

/** Writes that publish a release, or delete a label or a comment: the owner's to make. */
function ownerOnlyWrite(call: GhCall, input: string | undefined): string | null {
  if (call.group === 'release' && ['create', 'edit', 'delete', 'delete-asset'].includes(call.sub)) return NO_RELEASE;
  if (call.group === 'label' && call.sub === 'delete') return NO_DELETE;
  if (call.group !== 'api' || call.endpoint === null) return null;
  if (call.endpoint === 'graphql') {
    const body = decodedBody(call, input);
    if (RELEASE_MUTATIONS.test(body)) return NO_RELEASE;
    return DELETE_MUTATIONS.test(body) ? NO_DELETE : null;
  }
  if (!apiWrites(call)) return null;
  if (RELEASE_PATH.test(call.endpoint)) return NO_RELEASE;
  return call.method === 'DELETE' && (LABEL_PATH.test(call.endpoint) || COMMENT_PATH.test(call.endpoint)) ? NO_DELETE : null;
}

const PR_PATH = /^\/?repos\/[^/]+\/[^/]+\/pulls(?:\/\d+)?\/?(?:[?#].*)?$/i;
const BASE_FIELD = /^base=(.*)$/s;
const GQL_BASE = /\bbaseRefName\b\s*:\s*"([^"]*)"|"baseRefName"\s*:\s*"([^"]*)"/g;

/** A pull request opened against, or retargeted at, a branch whose merges deploy. */
function deployBase(call: GhCall, input: string | undefined): boolean {
  if (call.group === 'pr' && (call.sub === 'edit' || call.sub === 'create')) return valuesOf(call.argv, new Set(['-B', '--base'])).some((b) => DEPLOY_BASE.test(b));
  if (call.group !== 'api' || call.endpoint === null) return false;
  if (call.endpoint === 'graphql') return [...decodedBody(call, input).matchAll(GQL_BASE)].some((m) => DEPLOY_BASE.test(m[1] ?? m[2] ?? ''));
  if (!PR_PATH.test(call.endpoint)) return false;
  const fields = call.fields.map((f) => BASE_FIELD.exec(f)?.[1]).filter((b): b is string => b !== undefined);
  let body: unknown = null;
  try {
    body = input !== undefined && call.argv.includes('--input') ? JSON.parse(input) : null;
  } catch {
    return true;
  }
  const inBody = (body as { base?: unknown } | null)?.base;
  return [...fields, ...(typeof inBody === 'string' ? [inBody] : [])].some((b) => DEPLOY_BASE.test(b));
}

/** The pull request a `gh pr merge` names, read back for its base and head: its number, URL or branch, and its repo flag. */
export function mergeLookup(call: GhCall): string[] | null {
  if (call.group !== 'pr' || call.sub !== 'merge') return null;
  const repo = valuesOf(call.argv, new Set(['-R', '--repo'])).at(-1);
  return ['pr', 'view', ...call.positional.slice(0, 1), ...(repo ? ['-R', repo] : []), '--json', 'baseRefName,headRefOid'];
}

export type MergeTarget = { base: string; head: string };

/** A merge lookup's answer, or null when it names no base or no full head sha. */
export function mergeTarget(stdout: string): MergeTarget | null {
  try {
    const { baseRefName, headRefOid } = JSON.parse(stdout) as { baseRefName?: unknown; headRefOid?: unknown };
    if (typeof baseRefName !== 'string' || baseRefName === '' || typeof headRefOid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headRefOid)) return null;
    return { base: baseRefName, head: headRefOid };
  } catch {
    return null;
  }
}

/** The merge argv pinned to the head that was checked; null when it cannot be pinned or the hire pinned a different head. */
export function pinnedMerge(args: readonly string[], head: string): string[] | null {
  if (args[0] !== 'pr' || args[1] !== 'merge') return null;
  const given = valuesOf(readCall(args).argv, new Set(['--match-head-commit']));
  if (given.length === 0) return ['pr', 'merge', '--match-head-commit', head, ...args.slice(2)];
  return given.every((g) => g.toLowerCase() === head) ? [...args] : null;
}

export type GhVerdict = { kind: 'refused'; why: string } | { kind: 'read' } | { kind: 'write' };

export function judgeGh(args: readonly string[], input?: string): GhVerdict {
  const call = readCall(args);
  if (call.group === '') return { kind: 'refused', why: 'Give gh a command.' };
  if (REFUSED_GROUPS.has(call.group) || (REFUSED_SUBS[call.group]?.includes(call.sub) && !workflowRefusal(call, input))) {
    return { kind: 'refused', why: call.group === 'repo' && call.sub === 'clone' ? TOKEN_SAFETY : notRun(call) };
  }
  const why = tokenSafety(call) ?? webRefusal(call) ?? workflowRefusal(call, input);
  if (why) return { kind: 'refused', why };
  if (call.group === 'pr' && call.sub === 'merge' && call.argv.includes('--admin')) return { kind: 'refused', why: NO_ADMIN_MERGE };
  if (mergesOutsidePr(call, input)) return { kind: 'refused', why: MERGE_ONLY_BY_PR };
  if (approvesPr(args, call, input)) return { kind: 'refused', why: NO_PR_APPROVAL };
  if (isRead(call, input)) return { kind: 'read' };
  const fieldWhy = issueFieldRefusal(call, input) ?? ownerOnlyWrite(call, input);
  if (fieldWhy) return { kind: 'refused', why: fieldWhy };
  if (deployBase(call, input)) return { kind: 'refused', why: NO_DEPLOY_BASE };
  if (writesCode(call, input)) return { kind: 'refused', why: CODE_BY_PUSH };
  if (!isAllowedWrite(call, input)) return { kind: 'refused', why: NO_ADMIN };
  return call.group === 'api' && call.endpoint?.includes('?') ? { kind: 'refused', why: NO_WRITE_QUERY } : { kind: 'write' };
}

const ISSUE_SUBS: Record<string, readonly string[]> = { issue: ['create', 'comment', 'edit', 'close', 'reopen'], pr: ['comment'], project: ['item-add', 'item-edit'] };
const ISSUE_PATH = /^\/?repos\/[^/]+\/[^/]+\/issues(\/.*)?$/i;
const ISSUE_TAILS = /^(?:\/\d+(?:\/(?:comments|issue-field-values|labels|assignees))?|\/comments\/\d+)?\/?$/i;
function isIssueApi(endpoint: string): boolean {
  const m = ISSUE_PATH.exec(endpoint);
  return m !== null && ISSUE_TAILS.test(m[1] ?? '');
}
const PR_URL = /\/pull\/\d+/i;

/** A write an issues-level role may make: an issue, a comment, an issue field or a board item, never a pull request on a board. */
export function isIssueWrite(call: GhCall): boolean {
  if (call.group === 'api') return call.endpoint !== null && isIssueApi(call.endpoint);
  if (call.group === 'project' && call.sub === 'item-add' && valuesOf(call.argv, new Set(['--url'])).some((u) => PR_URL.test(u))) return false;
  return ISSUE_SUBS[call.group]?.includes(call.sub) ?? false;
}

const REPO_ARG = /^([\w.-]+\/[\w.-]+)(?:#\d+)?$/;
const GITHUB_URL = /github\.com\/([\w.-]+\/[\w.-]+)/i;
const API_REPO = /^\/?repos\/([^/]+\/[^/?#]+)/i;
/** A board's items: their bodies are written by whoever opened each issue. */
const ORG_ITEMS_PATH = new RegExp(`^/?orgs/${CREW_ORG}/projectsV2/[^/?#]+/items(?:/[^/?#]+)?/?(?:[?#].*)?$`, 'i');
/** Org paths whose answers only org members write: the org itself, its teams, members, repo list and boards. */
const CLEAN_ORG_PATH = new RegExp(`^/?orgs/${CREW_ORG}(?:/(?:members|repos|projectsV2(?:/[^?#]*)?|teams(?:/[^/?#]+(?:/(?:members|repos))?)?))?/?(?:[?#].*)?$`, 'i');
/** The caller's own identity and rate limit. */
const SELF_PATH = /^\/?(?:user|rate_limit)\/?(?:[?#].*)?$/i;

/** The repos a call names, lowercased: -R/--repo, an api repos/ path, an owner/name argument or a github.com URL. */
export function namedRepos(call: GhCall): string[] {
  const out = new Set<string>();
  for (const r of valuesOf(call.argv, new Set(['-R', '--repo']))) if (!GITHUB_URL.test(r)) out.add(r.toLowerCase());
  if (call.group === 'api' && call.endpoint) {
    const m = API_REPO.exec(call.endpoint);
    if (m) out.add(m[1].toLowerCase());
  }
  for (const a of [...valuesOf(call.argv, new Set(['-R', '--repo'])), ...call.positional]) {
    const url = GITHUB_URL.exec(a);
    if (url) out.add(url[1].replace(/\.git$/, '').toLowerCase());
    else if (!a.startsWith('-') && call.group !== 'api' && call.group !== 'search' && REPO_ARG.test(a) && a.includes('/')) out.add(REPO_ARG.exec(a)![1].toLowerCase());
  }
  return [...out];
}

/** A second read of the same conversation that says who wrote each part and where each cross-reference came from. */
export interface ThreadTrace {
  args: string[];
  /** `head` reads which repo a pull request's or run's head came from: a fork's diff or log is outside text. `board` reads a board's items. */
  shape: 'rest' | 'graphql' | 'head' | 'board';
  repo?: string;
}

export type ReadSource =
  /** `trace` is set when the text is a conversation, and null when one is but cannot be traced. */
  | { kind: 'repos'; repos: string[]; trace?: ThreadTrace | null }
  /** No repo named: the gateway runs `companion` and reads which repos, and with `author` who, the answer came from. */
  | { kind: 'search'; companion: string[]; key: 'repository' | 'fullName'; check: 'repo' | 'author' | 'untraceable' }
  /** `trace` is set when the answer can hold item bodies, and null when they cannot be traced to their authors. */
  | { kind: 'org'; trace?: ThreadTrace | null }
  | { kind: 'unknown' };

const SEARCH_JSON: Record<string, string> = { issues: 'repository', prs: 'repository', commits: 'repository', code: 'repository', repos: 'fullName' };
const SEARCH_FLAGS = new Set(['-S', '--search']);
/** Search kinds whose answers are written by an author GitHub can name: issues and pull requests. Commits name only a git author. */
const SEARCH_AUTHORS = new Set(['issues', 'prs']);
/** Code is read off a repo's own branches, and a repo's description is its admins'. */
const SEARCH_BY_REPO = new Set(['code', 'repos']);
/** A search qualifier that widens a list beyond its -R repo: GitHub ORs it with the repo the list names. */
const SCOPE_QUALIFIER = /(?:^|[\s"'(-])(?:repo|org|user|owner)\s*:/i;
const COMPANION_DROP = new Set(['--json', '-q', '--jq', '-t', '--template']);
const COMPANION_SWITCHES = new Set(['--web', '-i', '--include', '--silent', '--verbose']);

function companionArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  let dropNext = false;
  for (const a of argv) {
    if (dropNext) dropNext = false;
    else if (COMPANION_DROP.has(a)) dropNext = true;
    else if (!COMPANION_SWITCHES.has(a)) out.push(a);
  }
  return out;
}

/** REST reads of an issue's or pull request's conversation: its timeline, comments or reviews. */
const THREAD_PATH = /^\/?repos\/[^/]+\/[^/?#]+\/(?:[^?#]*\/)?(?:timeline|comments|reviews)(?:\/\d+)?\/?(?:[?#].*)?$/i;
const VIEW_NUMBER = /^#?(\d+)$|\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/i;
const WHO = 'pageInfo { hasNextPage } nodes { authorAssociation author { __typename } }';
const CROSS_REFS =
  'timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) { pageInfo { hasNextPage } nodes { __typename ... on CrossReferencedEvent { source { __typename ... on Issue { repository { nameWithOwner } } ... on PullRequest { repository { nameWithOwner } } } } } }';
export const THREAD_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) { __typename ' +
  `... on Issue { authorAssociation author { __typename } comments(first: 100) { ${WHO} } ${CROSS_REFS} } ` +
  `... on PullRequest { authorAssociation author { __typename } comments(first: 100) { ${WHO} } reviews(first: 100) { pageInfo { hasNextPage } nodes { authorAssociation author { __typename } comments(first: 100) { ${WHO} } } } ${CROSS_REFS} } } } }`;

const graphqlTrace = (repo: string, number: string): ThreadTrace => {
  const [owner, name] = repo.split('/');
  return { args: ['api', 'graphql', '-f', `query=${THREAD_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`], shape: 'graphql' };
};

/** A REST read of one issue or pull request, with no tail: traced as its whole conversation. */
const ITEM_PATH = /^\/?repos\/([^/]+\/[^/?#]+)\/(?:issues|pulls)\/(\d+)\/?(?:[?#].*)?$/i;
/** One workflow run: its title, branch and commit message are the head's author's. */
const RUN_PATH = /^\/?repos\/([^/]+\/[^/?#]+)\/actions\/runs\/(\d+)\/?(?:[?#].*)?$/i;

function apiTrace(call: GhCall): ThreadTrace | undefined {
  if (call.endpoint === null) return undefined;
  if (THREAD_PATH.test(call.endpoint)) {
    const args = companionArgs(call.argv);
    return { args: args.includes('--paginate') && !args.includes('--slurp') ? [...args, '--slurp'] : args, shape: 'rest' };
  }
  const item = ITEM_PATH.exec(call.endpoint);
  if (item) return graphqlTrace(item[1].toLowerCase(), item[2]);
  const run = RUN_PATH.exec(call.endpoint);
  return run ? { args: ['api', `repos/${run[1].toLowerCase()}/actions/runs/${run[2]}`], shape: 'head', repo: run[1].toLowerCase() } : undefined;
}

/** A pr diff or a run log is outside text when its head is a fork: the trace reads where the head came from. */
function headTrace(call: GhCall, repo: string): ThreadTrace | null | undefined {
  const id = call.positional[0] ?? '';
  if (call.group === 'pr' && (call.sub === 'diff' || call.sub === 'checks')) {
    const m = VIEW_NUMBER.exec(id);
    return m ? { args: ['api', `repos/${repo}/pulls/${m[1] ?? m[2]}`], shape: 'head', repo } : null;
  }
  if (call.group !== 'run' || call.sub !== 'view') return undefined;
  return /^\d+$/.test(id) && !call.argv.includes('--job') && !call.argv.includes('-j') ? { args: ['api', `repos/${repo}/actions/runs/${id}`], shape: 'head', repo } : null;
}

function threadTrace(call: GhCall, repos: readonly string[]): ThreadTrace | null | undefined {
  if (call.group === 'api') return apiTrace(call);
  const head = repos.length === 1 ? headTrace(call, repos[0]) : undefined;
  if (head !== undefined) return head;
  if ((call.group !== 'issue' && call.group !== 'pr') || call.sub !== 'view') return undefined;
  const m = VIEW_NUMBER.exec(call.positional[0] ?? '');
  if (repos.length !== 1 || !m) return null;
  return graphqlTrace(repos[0], m[1] ?? m[2]);
}

/** REST paths under a repo whose answers carry no conversation text: code on its own branches, refs, branches, and workflows. */
const CLEAN_API_TAIL = new RegExp(
  '^(?:/(?:(?:contents|readme|git/(?:refs?|matching-refs)|branches|tags|labels|milestones|releases)(?:/[^?#]*)?' +
    '|languages|topics|actions/workflows(?:/[^/?#]+)?))?/?(?:[?#].*)?$',
  'i',
);
/** A ref that can name a fork's commit: a pull request ref or a bare sha. */
const FORK_REF = /^(?:refs\/)?pull\/|^[0-9a-f]{7,40}$/i;

function refsAreOwn(call: GhCall): boolean {
  const query = call.endpoint?.split('?')[1] ?? '';
  const refs = [...new URLSearchParams(query.split('#')[0]).getAll('ref'), ...call.fields.flatMap((f) => (f.startsWith('ref=') ? [f.slice(4)] : []))];
  return refs.every((r) => !FORK_REF.test(r));
}
/** gh commands whose answer is metadata, status or code, never an issue, pull request or comment. */
const CLEAN_SUBS: Record<string, readonly string[]> = {
  repo: ['view'],
  release: ['list', 'view'],
  workflow: ['list'],
  label: ['list'],
  cache: ['list'],
  ruleset: ['list', 'view', 'check'],
  variable: ['list', 'get'],
  secret: ['list'],
};
/** `--json` fields of a list that hold no text a person wrote. */
const CLEAN_LIST_FIELDS = new Set([
  'number', 'id', 'url', 'state', 'stateReason', 'closed', 'closedAt', 'createdAt', 'updatedAt', 'mergedAt', 'isDraft', 'isPinned',
  'labels', 'milestone', 'assignees', 'reviewDecision', 'mergeable', 'baseRefName', 'additions', 'deletions', 'changedFiles',
]);

/** The same for `gh search`. */
const CLEAN_SEARCH_FIELDS = new Set([...CLEAN_LIST_FIELDS, 'repository', 'isPullRequest', 'isLocked', 'commentsCount', 'sha']);

/** The same for `gh run list`: no title, branch, workflow or commit text. */
const CLEAN_RUN_FIELDS = new Set(['databaseId', 'number', 'attempt', 'status', 'conclusion', 'event', 'createdAt', 'updatedAt', 'startedAt', 'url', 'headSha', 'workflowDatabaseId']);

function listIsClean(call: GhCall, fields: ReadonlySet<string> = CLEAN_LIST_FIELDS): boolean {
  const json = valuesOf(call.argv, new Set(['--json']));
  if (json.length === 0 || call.argv.some((a) => a === '-t' || a === '--template')) return false;
  return json.every((v) => v.split(',').every((f) => fields.has(f.trim())));
}

/** Fail closed: a read counts as clean only in a shape known to return no conversation text. */
function cleanShape(call: GhCall, repos: readonly string[]): boolean {
  if (call.group === 'api') {
    const m = call.endpoint === null ? null : API_REPO.exec(call.endpoint);
    return m !== null && repos.length === 1 && CLEAN_API_TAIL.test(call.endpoint!.replace(/^\/?/, '').slice(`repos/${m[1]}`.length)) && refsAreOwn(call);
  }
  if ((call.group === 'issue' || call.group === 'pr') && call.sub === 'list') return listIsClean(call);
  if (call.group === 'run' && call.sub === 'list') return listIsClean(call, CLEAN_RUN_FIELDS);
  return CLEAN_SUBS[call.group]?.includes(call.sub) ?? false;
}

/** Where a read's text came from, so the gateway can tell whether a person outside the org could have written it. */
export function readSource(call: GhCall): ReadSource {
  if (call.group !== 'search' && valuesOf(call.argv, SEARCH_FLAGS).some((q) => SCOPE_QUALIFIER.test(q))) return { kind: 'unknown' };
  if (call.group === 'search') {
    const key = SEARCH_JSON[call.sub] as 'repository' | 'fullName' | undefined;
    if (!key) return { kind: 'unknown' };
    const check = SEARCH_BY_REPO.has(call.sub) || listIsClean(call, CLEAN_SEARCH_FIELDS) ? 'repo' : SEARCH_AUTHORS.has(call.sub) ? 'author' : 'untraceable';
    const fields = check === 'author' ? `${key},authorAssociation,author` : key;
    return { kind: 'search', companion: [...companionArgs(call.argv), '--json', fields], key, check };
  }
  const repos = namedRepos(call);
  if (repos.length > 0) {
    const trace = threadTrace(call, repos);
    if (trace !== undefined) return { kind: 'repos', repos, trace };
    return cleanShape(call, repos) ? { kind: 'repos', repos } : { kind: 'repos', repos, trace: null };
  }
  if (call.group === 'project') {
    if (!READ_SUBS.project.includes(call.sub)) return { kind: 'org' };
    if (valuesOf(call.argv, new Set(['--owner'])).at(-1)?.toLowerCase() !== CREW_ORG) return { kind: 'unknown' };
    return call.sub === 'item-list' && boardBodies(call) ? { kind: 'org', trace: null } : { kind: 'org' };
  }
  if (call.group === 'org' || (call.group === 'repo' && call.sub === 'list' && call.endpoint?.toLowerCase() === CREW_ORG)) return { kind: 'org' };
  if (call.group === 'api' && call.endpoint && ORG_ITEMS_PATH.test(call.endpoint)) return { kind: 'org', trace: boardTrace(call) };
  if (call.group === 'api' && call.endpoint && (CLEAN_ORG_PATH.test(call.endpoint) || SELF_PATH.test(call.endpoint))) return { kind: 'org' };
  return { kind: 'unknown' };
}

/** `gh project item-list` prints titles, numbers and repos; its JSON adds each item's body, with no author. */
function boardBodies(call: GhCall): boolean {
  return valuesOf(call.argv, new Set(['--format'])).some((f) => f.toLowerCase() === 'json') || call.argv.some((a) => FILTER_FLAGS.has(a));
}

function boardTrace(call: GhCall): ThreadTrace {
  const args = companionArgs(call.argv);
  return { args: args.includes('--paginate') && !args.includes('--slurp') ? [...args, '--slurp'] : args, shape: 'board' };
}

/** Why a search answer could hold text from outside the org: a repo outside the clean set or, where traced, an author outside it. */
export function searchOutsider(stdout: string, source: Extract<ReadSource, { kind: 'search' }>, isClean: (repo: string) => boolean): string | null {
  if (source.check === 'untraceable') return 'untraced-author';
  const repos = companionRepos(stdout, source);
  if (repos === null) return 'check-failed';
  const outside = repos.find((r) => !isClean(r));
  if (outside !== undefined) return outside;
  if (source.check !== 'author') return null;
  const rows = JSON.parse(stdout) as Record<string, unknown>[];
  return rows.every((row) => (typeof row.authorAssociation === 'string' && MEMBER_ROLES.has(row.authorAssociation)) || searchBot(row)) ? null : 'outside-author';
}

const searchBot = (row: Record<string, unknown>): boolean => {
  const a = row.author as { is_bot?: unknown; type?: unknown } | null | undefined;
  return a?.is_bot === true || a?.type === 'Bot';
};

/** A board item's body is outside text unless a member or a bot wrote it; a body with no author is outside text. */
function boardOutsider(v: unknown): string | null {
  if (Array.isArray(v)) {
    for (const x of v) {
      const why = boardOutsider(x);
      if (why) return why;
    }
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const role = o.author_association ?? o.authorAssociation;
  if (typeof o.body === 'string' && o.body !== '' && !(typeof role === 'string' && MEMBER_ROLES.has(role)) && !isBot(o)) return 'outside-author';
  return boardOutsider(Object.values(o));
}

/** The repos in a companion answer, or null when it could not be read. */
export function companionRepos(stdout: string, source: Extract<ReadSource, { kind: 'search' }>): string[] | null {
  try {
    const data = JSON.parse(stdout) as unknown;
    if (!Array.isArray(data)) return null;
    return data.map((row) => {
      const v = (row as Record<string, unknown>)[source.key];
      const name = typeof v === 'string' ? v : (v as { nameWithOwner?: unknown } | undefined)?.nameWithOwner;
      return typeof name === 'string' ? name.toLowerCase() : '';
    });
  } catch {
    return null;
  }
}

const MEMBER_ROLES = new Set(['OWNER', 'MEMBER']);
const isBot = (o: Record<string, unknown>): boolean =>
  [o.user, o.actor, o.author].some((a) => {
    const who = a as { type?: unknown; __typename?: unknown } | null | undefined;
    return who?.type === 'Bot' || who?.__typename === 'Bot';
  });

function crossRefRepo(o: Record<string, unknown>): string | null | undefined {
  const source = o.source as { issue?: { repository?: { full_name?: unknown } }; repository?: { nameWithOwner?: unknown } } | null | undefined;
  if (o.event === 'cross-referenced') return typeof source?.issue?.repository?.full_name === 'string' ? source.issue.repository.full_name : null;
  if (o.__typename === 'CrossReferencedEvent') return typeof source?.repository?.nameWithOwner === 'string' ? source.repository.nameWithOwner : null;
  return undefined;
}

function outsider(v: unknown, isClean: (repo: string) => boolean): string | null {
  if (Array.isArray(v)) {
    for (const x of v) {
      const why = outsider(x, isClean);
      if (why) return why;
    }
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.hasNextPage === true) return 'check-failed';
  const key = ['author_association', 'authorAssociation'].find((k) => k in o);
  if (key !== undefined && !(typeof o[key] === 'string' && MEMBER_ROLES.has(o[key])) && !isBot(o)) return 'outside-author';
  const ref = crossRefRepo(o);
  if (ref === null) return 'check-failed';
  if (ref !== undefined && !isClean(ref.toLowerCase())) return ref.toLowerCase();
  return outsider(Object.values(o), isClean);
}

/** Why a traced conversation could hold text from outside the org, or null when every author and cross-reference is the org's. */
export function threadOutsider(stdout: string, trace: ThreadTrace, isClean: (repo: string) => boolean): string | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return 'check-failed';
  }
  if (trace.shape === 'board') return boardOutsider(data);
  if (trace.shape === 'head') {
    const d = data as { head?: { repo?: { full_name?: unknown } | null }; head_repository?: { full_name?: unknown } | null } | null;
    const head = d?.head?.repo?.full_name ?? d?.head_repository?.full_name;
    if (typeof head !== 'string') return 'check-failed';
    return head.toLowerCase() === trace.repo || isClean(head.toLowerCase()) ? null : 'fork';
  }
  if (trace.shape === 'graphql') {
    const d = data as { errors?: unknown; data?: { repository?: { issueOrPullRequest?: unknown } } } | null;
    const node = d?.data?.repository?.issueOrPullRequest;
    if (d?.errors !== undefined || typeof node !== 'object' || node === null) return 'check-failed';
  }
  return outsider(data, isClean);
}

const ORG_ITEM_URL = new RegExp(`^https://github\\.com/(${CREW_ORG}/[a-z0-9._-]+)/(?:issues|pull)/\\d+(?:#(?:issuecomment|discussion_r|pullrequestreview)-\\d+)?$`, 'i');

/** The issue, pull request or comment URL a write made in `repo`, read from gh's one-line answer or the API's html_url. */
export function createdUrl(stdout: string, repo: string | undefined): string | null {
  const text = stdout.trim();
  let url = text;
  if (!ORG_ITEM_URL.test(text)) {
    try {
      const v = (JSON.parse(text) as { html_url?: unknown } | null)?.html_url;
      url = typeof v === 'string' ? v : '';
    } catch {
      return null;
    }
  }
  const m = ORG_ITEM_URL.exec(url);
  return m && repo !== undefined && m[1].toLowerCase() === repo.toLowerCase() ? url : null;
}
