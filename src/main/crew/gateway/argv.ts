/** Reading a run's `gh` argv: flags, their values, and the repos it names. */

export const CREW_ORG = 'software-development-llc';

/** The repos a hire may name. An open scope is a products hire: any org repo passes here and the Hub decides. */
export interface RepoScope {
  repos: readonly string[];
  open: boolean;
}

const ORG_REPO = /^[a-z0-9-]{1,39}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/;

export const scopeOf = (scope: readonly string[] | RepoScope): RepoScope => (Array.isArray(scope) ? { repos: scope as readonly string[], open: false } : (scope as RepoScope));

export function inScope(scope: RepoScope, repo: string): boolean {
  const r = repo.toLowerCase();
  if (scope.repos.includes(r)) return true;
  return scope.open && ORG_REPO.test(r) && r.startsWith(`${CREW_ORG}/`);
}

/** The repo a command runs against when it names none, or why it must name one. */
export function defaultRepo(scope: RepoScope): { repo: string } | { why: string } {
  if (!scope.open && scope.repos.length === 1) return { repo: scope.repos[0] };
  if (scope.open || scope.repos.length === 0) return { why: 'Name the repo with -R.' };
  return { why: `Name the repo with -R: one of ${scope.repos.join(', ')}.` };
}

export const REPO_FLAGS = new Set(['-R', '--repo']);
export const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--branch', '-q', '--jq', '-t', '--template', '--json', '-L', '--limit', '-s', '--state', '-S', '--search', '-A', '--author', '-a', '--assignee', '-l', '--label', '-B', '--base', '-H', '--head', '-w', '--workflow', '-u', '--user', '-c', '--commit', '-e', '--event', '-j', '--job', '--attempt', '-O', '--order', '--sort', '--created', '-m', '--milestone', '--app', '--mention']);

const TRUE_WORDS = new Set(['1', 't', 'T', 'true', 'TRUE', 'True']);

type Normalized = { argv: string[]; negated: boolean };

/** A boolean flag as pflag sets it: bare when true, `name=value` kept and noted when not, so a check can see it. */
function pushBool(st: Normalized, name: string, value: string | null): void {
  const on = value === null || TRUE_WORDS.has(value);
  if (!on) st.negated = true;
  st.argv.push(on ? name : `${name}=${value}`);
}

/** Push one `-abc` group's flags; true when its last flag took `next` as its value. */
function pushShortGroup(a: string, next: string | undefined, valueFlags: ReadonlySet<string>, st: Normalized): boolean {
  for (let j = 1; j < a.length; j += 1) {
    const name = `-${a[j]}`;
    const inline = a.length - j > 2 && a[j + 1] === '=' ? a.slice(j + 2) : null;
    if (!valueFlags.has(name)) {
      pushBool(st, name, inline);
      if (inline !== null) return false;
      continue;
    }
    const own = inline ?? (j + 1 < a.length ? a.slice(j + 1) : null);
    if (own !== null) st.argv.push(name, own);
    else st.argv.push(name, ...(next === undefined ? [] : [next]));
    return own === null && next !== undefined;
  }
  return false;
}

/** Push one `--name[=value]`; true when it took `next` as its value. */
function pushLong(a: string, next: string | undefined, valueFlags: ReadonlySet<string>, st: Normalized): boolean {
  const eq = a.indexOf('=');
  const name = eq === -1 ? a : a.slice(0, eq);
  const inline = eq === -1 ? null : a.slice(eq + 1);
  if (!valueFlags.has(name)) {
    pushBool(st, name, inline);
    return false;
  }
  if (inline !== null) st.argv.push(name, inline);
  else st.argv.push(name, ...(next === undefined ? [] : [next]));
  return inline === null && next !== undefined;
}

/**
 * argv as gh (cobra/pflag) reads it: joined short flags split, `-xVALUE`, `-x=VALUE` and `--x=VALUE` given as
 * flag then value. Flags not in `valueFlags` are booleans; `negated` says one was set false. After `--` is kept as it is.
 */
export function readArgv(args: readonly string[], valueFlags: ReadonlySet<string>): Normalized {
  const st: Normalized = { argv: [], negated: false };
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') {
      st.argv.push(...args.slice(i));
      break;
    }
    let took = false;
    if (a.startsWith('--')) took = pushLong(a, args[i + 1], valueFlags, st);
    else if (a.length > 1 && a.startsWith('-')) took = pushShortGroup(a, args[i + 1], valueFlags, st);
    else st.argv.push(a);
    i += took ? 2 : 1;
  }
  return st;
}

export const normalizeArgv = (args: readonly string[], valueFlags: ReadonlySet<string>): string[] => readArgv(args, valueFlags).argv;

export const flagName = (a: string): string => (a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a);

/** The arguments that are not flags or flag values. */
export function positionals(args: string[], valueFlags: Set<string> = VALUE_FLAGS): string[] {
  return args.filter((a, i) => !a.startsWith('-') && !(i > 0 && valueFlags.has(args[i - 1])));
}

/** Every value given for any of `names`, in order. */
export function flagValues(args: string[], names: Set<string>): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (names.has(a)) values.push(args[i + 1] ?? '');
    else if (a.startsWith('--') && a.includes('=') && names.has(flagName(a))) values.push(a.slice(a.indexOf('=') + 1));
  }
  return values;
}

export const hasFlag = (args: string[], names: readonly string[]): boolean => args.some((a) => names.includes(flagName(a)));

const REPO_ISSUE = /^([\w.-]+\/[\w.-]+)#\d+$/;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const NO_SLASHED_ARGS = new Set(['issue', 'run', 'label']);

/** A repo named in an argument rather than with -R, which gh would read instead. */
export function argumentRepo(group: string, rest: string[]): string | null {
  if (group === 'search') return null;
  for (const a of rest) {
    const m = a.startsWith('-') ? null : REPO_ISSUE.exec(a);
    if (m) return m[1];
  }
  if (!NO_SLASHED_ARGS.has(group)) return null;
  return positionals(rest).find((a) => REPO_NAME.test(a)) ?? null;
}

const API_ENDPOINT = /^\/?repos\/([^/]+\/[^/?#]+)(?:[/?#]|$)/;

export const ODD_ENDPOINT = /(^|\/)\.{1,2}(\/|[?#]|$)|%|\\/;

/** The owner/name an api endpoint is under, or null when it is not one plain repos/ path. */
export function endpointRepo(endpoint: string): string | null {
  if (ODD_ENDPOINT.test(endpoint)) return null;
  return API_ENDPOINT.exec(endpoint)?.[1] ?? null;
}

/** The repos a planned read names, lowercased: every -R or --repo, a repo view's argument, or an api path's repo. */
export function targetsOf(args: string[]): string[] {
  const out = new Set(flagValues(args, REPO_FLAGS).map((r) => r.toLowerCase()));
  if (args[0] === 'repo' && args[1] === 'view') for (const p of positionals(args.slice(2))) out.add(p.toLowerCase());
  if (args[0] === 'api') {
    for (const p of args.slice(1)) {
      const r = p.startsWith('-') ? null : endpointRepo(p);
      if (r) out.add(r.toLowerCase());
    }
  }
  for (const a of args) {
    const m = REPO_ISSUE.exec(a);
    if (m) out.add(m[1].toLowerCase());
  }
  return [...out];
}
