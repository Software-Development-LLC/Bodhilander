/**
 * The GitHub writes a write role may make, as an allowlist. Merging, approving,
 * deleting and settings stay a person's: no installation permission can split them off.
 */
import { argumentRepo, defaultRepo, endpointRepo, flagName, flagValues, hasFlag, inScope, positionals, REPO_FLAGS, WRITE_VALUE_FLAGS, type RepoScope } from './argv';

export type WritePlan =
  | { kind: 'write'; args: string[]; repo: string; command: string; pr?: number; defaultRef?: string }
  | { kind: 'refused'; why: string; command: string };

export const HARD_LINE = 'Hires never merge, approve or delete, and never change repo settings. A person does that.';

/** What the hire's role adds to the allowlist. Merge and delete stay refused for every role. */
export interface RoleWrites {
  approvesPrs?: boolean;
  deploys?: boolean;
}
export const FILE_FLAG = "Give the text with --body or -f; the gateway can't read your files.";

const WRITES: Record<string, readonly string[]> = {
  issue: ['create', 'comment', 'edit', 'close', 'reopen'],
  pr: ['create', 'edit', 'comment', 'ready', 'close', 'reopen', 'review'],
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
const DEPLOY_WRITES: Record<string, readonly string[]> = { workflow: ['run'], run: ['rerun'] };
const HARD_FLAGS = ['--approve', '-a', '--delete-branch', '--delete-last', '--admin', '--auto'];

const refuse = (why: string, command: string): WritePlan => ({ kind: 'refused', why, command });

export const DISPATCH_REFS = new Set(['development', 'production']);
export const DISPATCH_REF_REFUSED = "A workflow is started only on the repo's default branch, development or production.";

/** A dispatch ref: allowed outright, refused, or allowed only if it is the repo's default branch. */
function dispatchRef(ref: string): { ok: true } | { defaultRef: string } | { why: string } {
  const branch = ref.replace(/^refs\/heads\//, '');
  if (branch === '' || branch.startsWith('refs/') || branch.startsWith('crew/')) return { why: DISPATCH_REF_REFUSED };
  return DISPATCH_REFS.has(branch) ? { ok: true } : { defaultRef: branch };
}

const TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t']);

/** The arguments less the hire's own text: a --body or --title value, unless the flag itself could be another flag's value. */
function outsideText(args: string[]): string[] {
  return args.filter((a, i) => {
    if (a.startsWith('--') && a.includes('=') && TEXT_FLAGS.has(flagName(a))) return false;
    return !(TEXT_FLAGS.has(args[i - 1]) && !a.startsWith('-') && !WRITE_VALUE_FLAGS.has(args[i - 2]));
  });
}

function hardShape(group: string, sub: string, rest: string[], role: RoleWrites): boolean {
  const hard = HARD[group];
  if (hard && (hard.length === 0 || hard.includes(sub))) return true;
  if (group === 'pr' && sub === 'review') return !role.approvesPrs && hasFlag(rest, ['--approve', '-a']);
  if (group === 'pr' && sub === 'close' && hasFlag(rest, ['-d'])) return true;
  return hasFlag(rest, HARD_FLAGS.filter((f) => f !== '-a'));
}

function repoOf(group: string, rest: string[], scope: RepoScope, command: string): { repo: string; args: string[] } | WritePlan {
  const named = flagValues(rest, REPO_FLAGS);
  if (named.length > 1) return refuse('Name one repo with -R.', command);
  const inArgs = argumentRepo(group, rest);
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

function prNumber(rest: string[]): number | undefined {
  const n = positionals(rest, WRITE_VALUE_FLAGS).map((p) => /^(?:[\w.-]+\/[\w.-]+#)?(\d+)$/.exec(p)?.[1]).find((p) => p !== undefined);
  return n === undefined ? undefined : Number(n);
}

function cliWrite(group: string, sub: string, rest: string[], scope: RepoScope, role: RoleWrites): WritePlan {
  const command = `${group} ${sub}`;
  if (hardShape(group, sub, rest, role)) return refuse(HARD_LINE, command);
  const allowed = WRITES[group]?.includes(sub) || (role.deploys === true && DEPLOY_WRITES[group]?.includes(sub));
  if (!allowed) return refuse(`gh ${command} is not one of the GitHub writes a hire makes.`, command);
  if (outsideText(rest).some((a) => /:\/\/|github\.com/i.test(a))) return refuse('Name the issue or PR by number, not by URL.', command);
  if (hasFlag(rest, LOCAL_FLAGS)) return refuse(FILE_FLAG, command);
  if (group === 'pr' && sub === 'review' && !hasFlag(rest, ['--comment', '-c', '--request-changes', '-r', ...(role.approvesPrs ? ['--approve', '-a'] : [])])) return refuse(role.approvesPrs ? 'A review needs --approve, --comment or --request-changes.' : 'A hire reviews with --comment or --request-changes.', command);
  const target = repoOf(group, rest, scope, command);
  if ('kind' in target) return target;
  if (group === 'pr' && sub === 'create') {
    const head = flagValues(rest, new Set(['-H', '--head']));
    if (head.length !== 1 || head[0] === '' || head[0].includes(':')) return refuse('Name the pushed branch with --head <branch>.', command);
  }
  let defaultRef: string | undefined;
  if (group === 'workflow' && sub === 'run') {
    const refs = flagValues(rest, new Set(['--ref', '-r']));
    if (refs.length > 1) return refuse('Name one --ref.', command);
    const checked = refs.length === 0 ? { ok: true as const } : dispatchRef(refs[0]);
    if ('why' in checked) return refuse(checked.why, command);
    if ('defaultRef' in checked) defaultRef = checked.defaultRef;
  }
  const pr = group === 'pr' ? prNumber(rest) : undefined;
  return { kind: 'write', args: [group, sub, ...target.args], repo: target.repo, command, ...(pr === undefined ? {} : { pr }), ...(defaultRef === undefined ? {} : { defaultRef }) };
}

const API_WRITES: Record<string, readonly RegExp[]> = {
  POST: [/^issues$/, /^issues\/\d+\/comments$/, /^issues\/\d+\/labels$/, /^pulls$/, /^pulls\/\d+\/comments$/, /^pulls\/\d+\/comments\/\d+\/replies$/, /^pulls\/\d+\/reviews$/],
  PATCH: [/^issues\/\d+$/, /^pulls\/\d+$/, /^issues\/comments\/\d+$/, /^pulls\/comments\/\d+$/],
};
const API_FIELD_FLAGS = new Set(['-f', '--raw-field', '-F', '--field']);
const API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '-X', '--method', ...API_FIELD_FLAGS]);
const DISPATCH_API = /^actions\/workflows\/[\w.-]+\/dispatches$/;
const DEPLOY_API: readonly RegExp[] = [DISPATCH_API, /^actions\/runs\/\d+\/rerun(?:-failed-jobs)?$/, /^actions\/jobs\/\d+\/rerun$/];
const NEVER_DELETED = /^actions\/(?:runs|artifacts)(?:\/|$)/;
const REVIEW_EVENTS = new Set(['COMMENT', 'REQUEST_CHANGES']);

function apiWrite(rest: string[], scope: RepoScope, role: RoleWrites): WritePlan {
  const command = 'api';
  if (hasFlag(rest, ['--input', '--hostname'])) return refuse(FILE_FLAG, command);
  const fields = flagValues(rest, API_FIELD_FLAGS);
  const typed = flagValues(rest, new Set(['-F', '--field']));
  if (typed.some((f) => f.slice(f.indexOf('=') + 1).startsWith('@'))) return refuse(FILE_FLAG, command);
  const methods = flagValues(rest, new Set(['-X', '--method']));
  const method = (methods.at(-1) ?? (fields.length > 0 ? 'POST' : 'GET')).toUpperCase();
  const endpoints = positionals(rest, API_VALUE_FLAGS);
  if (endpoints.length !== 1) return refuse('gh api takes one endpoint.', command);
  const repo = endpointRepo(endpoints[0]);
  if (!repo) return refuse('gh api writes go under repos/<owner>/<repo>/ only.', command);
  if (!inScope(scope, repo)) return refuse(`${repo} is not one of this hire's repos.`, command);
  const tail = endpoints[0].replace(/^\/?repos\/[^/]+\/[^/]+\/?/, '').replace(/[?#].*$/, '');
  if (method === 'DELETE' && NEVER_DELETED.test(tail)) return refuse(HARD_LINE, command);
  const deploy = role.deploys === true && method === 'POST' && DEPLOY_API.some((re) => re.test(tail));
  if (!deploy && !(API_WRITES[method] ?? []).some((re) => re.test(tail))) return refuse(method === 'DELETE' || method === 'PUT' ? HARD_LINE : `gh api ${method} ${tail || '/'} is not one of the GitHub writes a hire makes.`, command);
  if (/^pulls\/\d+\/reviews$/.test(tail)) {
    const events = fields.filter((f) => f.startsWith('event=')).map((f) => f.slice(6).toUpperCase());
    const ok = events.length === 1 && (REVIEW_EVENTS.has(events[0]) || (role.approvesPrs === true && events[0] === 'APPROVE'));
    if (!ok) return refuse(role.approvesPrs ? 'A review takes one event: APPROVE, COMMENT or REQUEST_CHANGES.' : 'A hire reviews with event=COMMENT or event=REQUEST_CHANGES, never APPROVE.', command);
  }
  let defaultRef: string | undefined;
  if (deploy && DISPATCH_API.test(tail)) {
    const refs = fields.filter((f) => f.startsWith('ref=')).map((f) => f.slice(4));
    if (refs.length !== 1) return refuse('A dispatch names one ref, as -f ref=<branch>.', command);
    const checked = dispatchRef(refs[0]);
    if ('why' in checked) return refuse(checked.why, command);
    if ('defaultRef' in checked) defaultRef = checked.defaultRef;
  }
  const pr = /^(?:pulls|issues)\/(\d+)/.exec(tail)?.[1];
  return { kind: 'write', args: ['api', ...rest], repo: repo.toLowerCase(), command: `api ${method} ${tail.replace(/\d+/g, 'N')}`, ...(pr ? { pr: Number(pr) } : {}), ...(defaultRef === undefined ? {} : { defaultRef }) };
}

/** Plan an argv the read planner called a write. Every write names exactly one repo. */
export function planWrite(argv: string[], scope: RepoScope, role: RoleWrites = {}): WritePlan {
  if (argv.some((a) => flagName(a) === '--hostname')) return refuse('gh reaches github.com only.', argv.slice(0, 2).join(' '));
  const [group = '', sub = '', ...rest] = argv;
  if (group === 'api') return apiWrite(argv.slice(1), scope, role);
  return cliWrite(group, sub, rest, scope, role);
}
