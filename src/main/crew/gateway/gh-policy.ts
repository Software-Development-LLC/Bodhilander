/**
 * What the gateway still decides about a run's `gh` argv. gh runs with the owner's token outside the sandbox, so anything
 * that would hand the token out, or read or write the gateway's own disk, is refused. Beyond that GitHub decides, except
 * for the owner's own acts: --admin merges, workflows, Approved for Development, PR approvals, protection, repo edits.
 */
import { CREW_ORG, flagName, readArgv } from './argv';

export const APPROVED_FIELD_ID = 46800985;
export const APPROVED_FIELD_NODE_ID = 'IFSS_kgDOAsogWQ';
export const APPROVED_OPTION_ID = 81923198;

export const TAINTED_WRITE_MESSAGE = "This run read outside content, such as a public repo or a web page, so it can't write to GitHub. Send your owner the change instead: the issue, the files, the diff, and what you tested.";
export const TOKEN_SAFETY = "The gateway runs gh with your owner's token, so this form is not run. Give text inline with --body or -f, and stdin with --input -.";
export const NO_ADMIN = 'gh pr merge --admin skips branch protection, so it is never run. Merge without it.';
export const MERGE_ONLY_BY_PR = 'A pull request is merged only with gh pr merge, which checks branch protection first.';
export const NO_WORKFLOWS = 'A hire never starts, re-runs or cancels a workflow. Ask for a deploy with request_deploy; the Hub dispatches it once the owner approves.';
export const NO_APPROVED = "Approved for Development = Approved is a person's approval for a build. A hire never sets it; Needs Review and Not Approved are fine. Ask your owner.";
export const NO_PR_APPROVAL = "A hire never approves a pull request: under the owner's token it would count as the owner's review. Ask your owner to review it.";
export const NO_PROTECTION = 'A hire never changes branch protection or rulesets. Ask your owner.';
export const NO_REPO_EDIT = 'A hire never edits, renames, archives, transfers or deletes a repo. Ask your owner.';
export const NO_WEB = 'A run cannot open a browser.';
export const NO_URL_ENDPOINT = 'gh api takes a path on github.com, not a URL.';
export const NO_ENV_FILTER = 'A --jq or --template filter cannot read the environment.';
export const NO_DOT_PATH = 'gh api takes a plain path: no . or .. segments, and no encoded dots or slashes.';

/** Flags whose next argument is their value, so normalising never reads a value as a flag. */
const VALUE_FLAGS = new Set([
  '-R', '--repo', '-q', '--jq', '-t', '--template', '--json', '-L', '--limit', '-s', '--state', '-S', '--search', '-A', '--author', '-a', '--assignee',
  '-l', '--label', '-B', '--base', '-H', '--head', '--header', '-w', '--workflow', '-u', '--user', '-c', '--commit', '-e', '--event', '-j', '--job',
  '--attempt', '-O', '--order', '--sort', '--created', '-m', '--milestone', '--app', '--mention', '-b', '--body', '-T', '--title', '-f', '--raw-field',
  '-F', '--field', '--input', '-X', '--method', '-p', '--preview', '--cache', '--owner', '--format', '--hostname', '--body-file', '--output', '-o',
  '--id', '--field-id', '--project-id', '--single-select-option-id', '--text', '--number', '--date', '--iteration-id', '--url', '-D', '--dir',
  '--add-label', '--remove-label', '--add-assignee', '--remove-assignee', '--add-reviewer', '--remove-reviewer', '-r', '--reviewer',
  '--add-project', '--remove-project', '--subject', '--match-head-commit', '--color', '-d', '--description', '--name', '--ref', '--visibility',
]);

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
const DISK_FLAGS = new Set(['--body-file', '--output', '-o', '-D', '--dir', '--hostname', '--env-file', '--clone', '--notes-file', '--template-file']);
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
/** Repo settings, Actions and dispatch paths: the run's token never changes them, whatever the App holds. */
const WORKFLOW_PATH = /^\/?repos\/[^/]+\/[^/]+\/(actions\/|dispatches(?:[/?#]|$)|check-suites\/[^/]+\/rerequest|check-runs\/[^/]+\/rerequest)/i;
const MERGE_PATH = /^\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?(?:[?#]|$)/i;
const MERGE_MUTATIONS = /\bmergePullRequest\b/;
const WORKFLOW_MUTATIONS = /\b(rerequestCheckSuite|createWorkflowDispatch|cancelWorkflowRun|rerunWorkflowRun|enableWorkflow|disableWorkflow)\b/;
const REVIEW_PATH = /^\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews(?:[/?#]|$)/i;
const REVIEW_MUTATIONS = /\b(addPullRequestReview|submitPullRequestReview)\b/;
const APPROVE_ENUM = /\bAPPROVE\b/;
const APPROVE_EVENT = /\bevent["']?\s*[:=]\s*["']?approve\b/i;
const PROTECTION_PATH = /^\/?(?:repos\/[^/]+\/[^/]+\/(?:branches\/[^?#]+\/protection|tags\/protection|rulesets)|orgs\/[^/]+\/rulesets)(?:[/?#]|$)/i;
const PROTECTION_MUTATIONS = /\b(?:create|update|delete)(?:BranchProtectionRule|RepositoryRuleset)\b/;
const REPO_PATH = /^\/?repos\/[^/]+\/[^/?#]+\/?(?:[?#]|$)/i;
const TRANSFER_PATH = /^\/?repos\/[^/]+\/[^/]+\/transfer\/?(?:[?#]|$)/i;
const REPO_MUTATIONS = /\b(?:updateRepository|archiveRepository|unarchiveRepository|transferRepository|deleteRepository)\b/;
const REPO_EDIT_SUBS = new Set(['edit', 'delete', 'archive', 'unarchive', 'rename']);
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
  const argv = readArgv(args, VALUE_FLAGS).argv;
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
    if (a.startsWith('-') && a !== '-') valueNext = VALUE_FLAGS.has(a);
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
    if (call.endpoint === 'graphql' && call.method === null) {
      const text = [...call.fields, input ?? ''].join('\n');
      return !/\bmutation\b/i.test(text) && !call.argv.includes('--input');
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

const NAMES_FIELD = new RegExp(`(^|[^\\d])${APPROVED_FIELD_ID}([^\\d]|$)|${APPROVED_FIELD_NODE_ID}`);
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

/**
 * Fail closed: any write whose endpoint, fields or body names the Approved for Development field, and anywhere
 * holds the value Approved or its option id, is refused. Matching runs on decoded text. Needs Review and Not Approved never match.
 */
export function setsApproved(call: GhCall, input: string | undefined): boolean {
  const raw = [call.endpoint ?? '', ...call.fields, input ?? ''];
  if (call.group === 'project' && call.sub === 'item-edit') raw.push(...call.argv);
  const decoded = raw.map(unescaped);
  if (decoded.includes(null)) return true;
  const texts = decoded as string[];
  const named = texts.some((t) => NAMES_FIELD.test(t)) || (call.group === 'project' && call.sub === 'item-edit');
  if (!named) return false;
  return texts.some((t) => APPROVED_VALUE.test(t.replace(new RegExp(APPROVED_FIELD_NODE_ID, 'g'), '')));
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

function changesProtection(call: GhCall, input: string | undefined): boolean {
  if (call.group === 'ruleset') return !isRead(call, input);
  if (call.group !== 'api' || call.endpoint === null) return false;
  if (call.endpoint === 'graphql') return PROTECTION_MUTATIONS.test(decodedBody(call, input));
  return apiWrites(call) && PROTECTION_PATH.test(call.endpoint);
}

function editsRepo(call: GhCall, input: string | undefined): boolean {
  if (call.group === 'repo') return REPO_EDIT_SUBS.has(call.sub);
  if (call.group !== 'api' || call.endpoint === null) return false;
  if (call.endpoint === 'graphql') return REPO_MUTATIONS.test(decodedBody(call, input));
  return apiWrites(call) && (REPO_PATH.test(call.endpoint) || TRANSFER_PATH.test(call.endpoint));
}

const notRun = (call: GhCall): string => {
  const command = [call.group, call.sub].filter(Boolean).join(' ');
  return `gh ${command} is not run from a hire's gateway.`;
};

export type GhVerdict = { kind: 'refused'; why: string } | { kind: 'read' } | { kind: 'write' };

export function judgeGh(args: readonly string[], input?: string): GhVerdict {
  const call = readCall(args);
  if (call.group === '') return { kind: 'refused', why: 'Give gh a command.' };
  if (REFUSED_GROUPS.has(call.group) || (REFUSED_SUBS[call.group]?.includes(call.sub) && !workflowRefusal(call, input))) {
    return { kind: 'refused', why: call.group === 'repo' && call.sub === 'clone' ? TOKEN_SAFETY : notRun(call) };
  }
  const why = tokenSafety(call) ?? webRefusal(call) ?? workflowRefusal(call, input);
  if (why) return { kind: 'refused', why };
  if (call.group === 'pr' && call.sub === 'merge' && call.argv.includes('--admin')) return { kind: 'refused', why: NO_ADMIN };
  if (mergesOutsidePr(call, input)) return { kind: 'refused', why: MERGE_ONLY_BY_PR };
  if (approvesPr(args, call, input)) return { kind: 'refused', why: NO_PR_APPROVAL };
  if (changesProtection(call, input)) return { kind: 'refused', why: NO_PROTECTION };
  if (editsRepo(call, input)) return { kind: 'refused', why: NO_REPO_EDIT };
  const read = isRead(call, input);
  if (!read && setsApproved(call, input)) return { kind: 'refused', why: NO_APPROVED };
  return read ? { kind: 'read' } : { kind: 'write' };
}

const ISSUE_SUBS: Record<string, readonly string[]> = { issue: ['create', 'comment', 'edit', 'close', 'reopen'], pr: ['comment'] };
const ISSUE_API = /^\/?repos\/[^/]+\/[^/]+\/issues(?:\/\d+(?:\/comments)?|\/comments\/\d+)?\/?$/i;

/** A write an issues-level role may make: an issue or a comment, by gh subcommand or REST path. */
export function isIssueWrite(call: GhCall): boolean {
  if (call.group === 'api') return call.endpoint !== null && ISSUE_API.test(call.endpoint);
  return ISSUE_SUBS[call.group]?.includes(call.sub) ?? false;
}

const REPO_ARG = /^([\w.-]+\/[\w.-]+)(?:#\d+)?$/;
const GITHUB_URL = /github\.com\/([\w.-]+\/[\w.-]+)/i;
const API_REPO = /^\/?repos\/([^/]+\/[^/?#]+)/i;
/** Org paths whose answers only org members write: the org itself, its teams, members and repo list. */
const CLEAN_ORG_PATH = new RegExp(`^/?orgs/${CREW_ORG}(?:/(?:members|repos|teams(?:/[^/?#]+(?:/(?:members|repos))?)?))?/?(?:[?#].*)?$`, 'i');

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

export type ReadSource =
  | { kind: 'repos'; repos: string[] }
  /** No repo named: the gateway runs `companion` and reads which repos the answer came from. */
  | { kind: 'search'; companion: string[]; key: 'repository' | 'fullName' }
  | { kind: 'board'; companion: string[] }
  | { kind: 'org' }
  | { kind: 'unknown' };

const SEARCH_JSON: Record<string, string> = { issues: 'repository', prs: 'repository', commits: 'repository', code: 'repository', repos: 'fullName' };
const SEARCH_FLAGS = new Set(['-S', '--search']);
/** A search qualifier that widens a list beyond its -R repo: GitHub ORs it with the repo the list names. */
const SCOPE_QUALIFIER = /(?:^|[\s"'(-])(?:repo|org|user|owner)\s*:/i;
const COMPANION_DROP = new Set(['--json', '-q', '--jq', '-t', '--template', '--web']);

function companionArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  let dropNext = false;
  for (const a of argv) {
    if (dropNext) dropNext = false;
    else if (COMPANION_DROP.has(a)) dropNext = a !== '--web';
    else out.push(a);
  }
  return out;
}

/** Where a read's text came from, so the gateway can tell whether a person outside the org could have written it. */
export function readSource(call: GhCall): ReadSource {
  if (call.group !== 'search' && valuesOf(call.argv, SEARCH_FLAGS).some((q) => SCOPE_QUALIFIER.test(q))) return { kind: 'unknown' };
  if (call.group === 'search') {
    const key = SEARCH_JSON[call.sub] as 'repository' | 'fullName' | undefined;
    return key ? { kind: 'search', companion: [...companionArgs(call.argv), '--json', key], key } : { kind: 'unknown' };
  }
  const repos = namedRepos(call);
  if (repos.length > 0) return { kind: 'repos', repos };
  if (call.group === 'project') {
    const owner = valuesOf(call.argv, new Set(['--owner'])).at(-1)?.toLowerCase();
    if (owner !== CREW_ORG) return { kind: 'unknown' };
    if (call.sub !== 'item-list') return { kind: 'org' };
    return { kind: 'board', companion: [...companionArgs(call.argv).filter((a) => a !== '--format' && a !== 'json'), '--format', 'json'] };
  }
  if (call.group === 'org' || (call.group === 'repo' && call.sub === 'list' && call.endpoint?.toLowerCase() === CREW_ORG)) return { kind: 'org' };
  if (call.group === 'api' && call.endpoint && CLEAN_ORG_PATH.test(call.endpoint)) return { kind: 'org' };
  return { kind: 'unknown' };
}

/** The repos in a companion answer, or null when it could not be read. */
export function companionRepos(stdout: string, source: Extract<ReadSource, { kind: 'search' | 'board' }>): string[] | null {
  try {
    const data = JSON.parse(stdout) as unknown;
    if (source.kind === 'board') {
      const items = (data as { items?: unknown }).items;
      if (!Array.isArray(items)) return null;
      return items.flatMap((i) => {
        const repo = (i as { content?: { repository?: unknown } }).content?.repository;
        return typeof repo === 'string' && repo ? [repo.toLowerCase()] : [];
      });
    }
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
