/**
 * Hiring from this machine: a role, a name, a signed-in account and the owner's recent repos,
 * checked here as the Hub checks them, then sent as a hire create. The Hub
 * homes the hire on this machine and it syncs back in `provisioning`.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import log from 'electron-log';
import type { ClaudeAccount, CrewHireAccount, CrewHireResult } from '../../shared/types';
import type { ClaudeAccountRef } from './account-ref';
import type { EditResultFrame } from './protocol';
import type { EditInput } from './sync';

export const MAX_HIRE_NAME = 64;
const PRINTABLE = /^[^\p{Cc}\p{Cf}]+$/u;

export interface HireInput {
  name: unknown;
  roleId: unknown;
  accountId: unknown;
}

export interface HireDeps {
  db: Database.Database;
  online(): boolean;
  accounts(): ClaudeAccount[];
  refFor(account: ClaudeAccount): ClaudeAccountRef;
  /** Whether Crew could start a run on the account now. */
  signedIn(account: ClaudeAccount): boolean;
  mode(): 'token' | 'login';
  /** Never rejects; an empty list when gh cannot say. */
  listRepos(): Promise<string[]>;
  sendEdit(input: EditInput): string;
  editResult(id: string): Promise<EditResultFrame | null>;
  newId?(): string;
}

export type HireResult = CrewHireResult;

export const HIRE_ANSWER_MS = 30_000;
export const WSL_LOGIN_CHECK_MS = 5_000;

const refuse = (error: string): HireResult => ({ ok: false, error });

function knownRole(db: Database.Database, roleId: string): boolean {
  const row = db.prepare(`SELECT data FROM crew_role_cache WHERE role_id = ?`).get(roleId) as { data: string } | undefined;
  if (!row) return false;
  try {
    return !(JSON.parse(row.data) as { deleted?: boolean }).deleted;
  } catch {
    return false;
  }
}

type AccountDeps = Pick<HireDeps, 'refFor' | 'signedIn' | 'mode'>;

/** An account Crew can't name has never signed in here; one it can name may still lack a Crew token. */
function needsOf(deps: AccountDeps, account: ClaudeAccount): CrewHireAccount['needs'] {
  const ref = deps.refFor(account);
  if (!ref.accountUuid || !ref.email) return 'sign-in';
  if (deps.signedIn(account)) return null;
  return deps.mode() === 'token' ? 'crew-token' : 'sign-in';
}

/**
 * The login evidence `signedIn` reads. A Windows run signs in inside BodhiCrew, so there that
 * login decides, and with Crew not started nothing counts; elsewhere the account's own login does.
 */
export async function loginEvidence(
  accounts: ClaudeAccount[],
  onWindows: boolean,
  wsl: ((accountId: string) => Promise<boolean>) | null,
  host: (account: ClaudeAccount) => boolean | undefined,
  timeoutMs = WSL_LOGIN_CHECK_MS,
): Promise<(account: ClaudeAccount) => boolean | undefined> {
  if (!onWindows) return host;
  const seen = new Map<string, boolean>();
  await Promise.all(accounts.map(async (a) => seen.set(a.id, wsl ? await within(wsl(a.id), timeoutMs, false) : false)));
  return (account) => seen.get(account.id) ?? false;
}

/** A submit reads only the account it hires on, so the other accounts' checks are not waited on. */
export function accountsToCheck(accounts: ClaudeAccount[], accountId: unknown): ClaudeAccount[] {
  return accounts.filter((a) => a.id === accountId);
}

export interface SignInState {
  signedIn(accountId: string, loggedIn: boolean | undefined, now: number): boolean;
  mode(): 'token' | 'login';
}

/** One account's sign-in, read the way Hire reads it. */
export function signedInHere(
  signIn: SignInState,
  onWin32: boolean,
  wsl: () => ((accountId: string) => Promise<boolean>) | null,
  host: (account: ClaudeAccount) => boolean | undefined,
  timeoutMs = WSL_LOGIN_CHECK_MS,
): (account: ClaudeAccount) => Promise<boolean> {
  return async (account) => {
    const loggedIn = await loginEvidence([account], onWin32 && signIn.mode() === 'login', wsl(), host, timeoutMs);
    return signIn.signedIn(account.id, loggedIn(account), Date.now());
  };
}

export interface WslIdentity {
  accountUuid: string | null;
  email: string | null;
}

/** On Windows a hire runs on the login inside BodhiCrew, so that login names an account the host config cannot. */
export async function refsWithWsl(
  accounts: ClaudeAccount[],
  wsl: ((accountId: string) => Promise<WslIdentity | null>) | null,
  host: (account: ClaudeAccount) => ClaudeAccountRef,
  timeoutMs = WSL_LOGIN_CHECK_MS,
): Promise<(account: ClaudeAccount) => ClaudeAccountRef> {
  const named = new Map<string, ClaudeAccountRef>();
  await Promise.all(
    accounts.map(async (a) => {
      const ref = host(a);
      if ((ref.accountUuid && ref.email) || !wsl) return;
      const id = await within(wsl(a.id), timeoutMs, null);
      if (id?.accountUuid && id.email) named.set(a.id, { accountUuid: id.accountUuid, email: id.email, label: ref.label });
    }),
  );
  return (account) => named.get(account.id) ?? host(account);
}

/** A stalled check counts as signed out rather than holding the Hire form open. */
function within<T>(check: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    check
      .catch(() => fallback)
      .then((v) => {
        clearTimeout(timer);
        resolve(v);
      });
  });
}

export function hireAccounts(deps: AccountDeps & Pick<HireDeps, 'accounts'>): CrewHireAccount[] {
  return deps.accounts().map((a) => ({ id: a.id, label: a.label, needs: needsOf(deps, a) }));
}

/** The fields the Hub's hire create takes, or why this input cannot be one. */
export function hireFields(deps: Pick<HireDeps, 'db' | 'accounts'> & AccountDeps, input: HireInput): { fields: Record<string, unknown> } | { error: string } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > MAX_HIRE_NAME || !PRINTABLE.test(name)) return { error: `A name is 1 to ${MAX_HIRE_NAME} printable characters.` };
  if (typeof input.roleId !== 'string' || !knownRole(deps.db, input.roleId)) return { error: 'Pick a role.' };
  const account = deps.accounts().find((a) => a.id === input.accountId);
  if (!account) return { error: 'Pick the Claude account this hire runs on.' };
  const needs = needsOf(deps, account);
  if (needs === 'crew-token') return { error: `Set up Crew sign-in for ${account.label} first.` };
  if (needs === 'sign-in') return { error: `${account.label} hasn't signed in on this machine, so Crew can't use it. Sign in first.` };
  const ref = deps.refFor(account);
  return { fields: { name, roleId: input.roleId, accountRef: { accountUuid: ref.accountUuid, email: ref.email, label: ref.label } } };
}

/** The Hub's refusals of a create over its starting repos, word for word. */
const REPO_REFUSALS = [
  /^repos is up to 50 distinct owner\/name repositories$/,
  /^[\w.-]+\/[\w.-]+ is not in [\w.-]+$/,
  /^repos can't be checked: /,
  /^the owner has no verified GitHub id, so no repo can be checked$/,
  /^the owner can't read /,
];
export const refusedOverRepos = (why: string | undefined): boolean => !!why && REPO_REFUSALS.some((re) => re.test(why));

export async function createHire(deps: HireDeps, input: HireInput): Promise<HireResult> {
  if (!deps.online()) return refuse("Crew Hub isn't connected, so the hire can't be made now.");
  const checked = hireFields(deps, input);
  if ('error' in checked) return refuse(checked.error);
  const hireId = (deps.newId ?? randomUUID)();
  const send = async (repos: string[]) => {
    try {
      return { answer: await deps.editResult(deps.sendEdit({ op: 'create', kind: 'hire', objectId: hireId, fields: { ...checked.fields, repos } })) };
    } catch (err) {
      log.warn('[Crew] could not queue a hire', err);
      return null;
    }
  };
  const repos = await deps.listRepos();
  let sent = await send(repos);
  if (repos.length && sent?.answer?.result === 'refused' && refusedOverRepos(sent.answer.why)) {
    log.warn(`[Crew] Crew Hub refused the starting repos (${sent.answer.why}); hiring with none`);
    sent = await send([]);
  }
  if (!sent) return refuse("The hire couldn't be queued.");
  const { answer } = sent;
  if (!answer) return { ok: false, hireId, error: "Crew Hub hasn't answered yet. If it makes the hire, it shows up here as provisioning." };
  if (answer.result !== 'applied') return refuse(answer.why ?? 'Crew Hub refused the hire.');
  return { ok: true, hireId };
}
