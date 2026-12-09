/**
 * Crew's channels to the renderer. Reads come from the local store; the one
 * Hub read, the hire's 7-day tokens, goes through the main process, and a
 * read that fails is reported as such, never as zero.
 */
import type Database from 'better-sqlite3';
import log from 'electron-log';
import type {
  ClaudeAccount,
  CrewCardList,
  CrewInterruptedRun,
  CrewEditResult,
  CrewHireActivity,
  CrewHireAccount,
  CrewHireDetail,
  CrewHireInput,
  CrewHireResult,
  CrewHireSummary,
  CrewHireUsage,
  CrewLinkView,
  CrewRole,
  CrewRoutine,
  CrewRoutineInput,
  CrewStatus,
  CrewOfficeEmployees,
  CrewOfficeImportResult,
  CrewProduct,
  CrewPeople,
  CrewGithubAuth,
  CrewSettingValue,
  CrewSettingsView,
  CrewSkillFile,
} from '../../shared/types';
import type { ClaudeAccountRef } from './account-ref';
import type { HubStatus } from './hub-client';
import type { LinkResult, LinkView } from './hub-link';
import { MAX_JOB_DESCRIPTION, MAX_ROLE_TEXT, MAX_SKILL_BYTES, MAX_TITLE, type PersonFields, type UsageFrame } from './protocol';
import { hireName, MAX_HIRE_REPOS, productsProblem } from './hire';
import { leadChoices, onTeam, teamHires, teamOf, type TeamHire } from './team';
import { allowRules, removeAllowRule } from './approve/rules';
import { changedFields, managerCycle, personFieldsFrom } from './people';

export const USAGE_WINDOW_MS = 7 * 24 * 3_600_000;

/** A client that never started because this machine holds no machine id sits at `idle`; that is unlinked. */
export function crewStatusFrom(status: HubStatus | null, owner: CrewStatus['owner'], linked = true): CrewStatus {
  if (status === null || !linked) return { availability: 'unlinked', owner: null };
  if (status === 'idle') return { availability: 'connecting', owner };
  return { availability: status, owner };
}

function linkStopMessage(result: LinkResult): string {
  switch (result.kind) {
    case 'rate-limited':
      return result.retryAfterSeconds ? `Too many tries. Try again in ${result.retryAfterSeconds} seconds.` : 'Too many tries. Try again shortly.';
    case 'cannot-link':
      return `Crew couldn't link this machine (${result.error}).`;
    case 'unreachable':
    case 'failed':
    case 'unreadable':
      return "Crew isn't available right now. Try linking again later.";
    default:
      return "Crew couldn't link this machine.";
  }
}

export function linkViewFrom(view: LinkView): CrewLinkView {
  return view.step === 'stopped' ? { step: 'stopped', message: linkStopMessage(view.result) } : view;
}

export const KEYCHAIN_NEEDED: CrewLinkView = { step: 'stopped', message: 'Crew needs the system keychain.' };

const afterColon = (state: string): string | null => {
  const i = state.indexOf(':');
  return i < 0 ? null : state.slice(i + 1);
};

export function activityFor(
  state: string,
  homeMachineId: string | null,
  machineId: string | null,
  running: boolean,
): { activity: CrewHireActivity; cause: string | null } {
  if (state === 'let_go') return { activity: 'let-go', cause: null };
  if (state.startsWith('provisioning')) return { activity: 'provisioning', cause: afterColon(state) };
  if (state.startsWith('paused:')) return { activity: 'paused', cause: afterColon(state) };
  if (state.startsWith('held:')) return { activity: 'held', cause: afterColon(state) };
  if (running) return { activity: 'running', cause: null };
  if (homeMachineId && homeMachineId !== machineId) return { activity: 'elsewhere', cause: null };
  return { activity: 'idle', cause: null };
}

type ResolveAccount = (ref: ClaudeAccountRef) => ClaudeAccount | null;

interface HireRow {
  hire_id: string;
  home_machine_id: string | null;
  data: string;
}

type Body = Record<string, unknown>;

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

function parse(data: string): Body | null {
  try {
    const body = JSON.parse(data) as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : null;
  } catch {
    return null;
  }
}

function accountRefOf(body: Body): ClaudeAccountRef | null {
  const ref = body.accountRef as Partial<ClaudeAccountRef> | undefined;
  if (!ref || typeof ref.label !== 'string') return null;
  return { accountUuid: ref.accountUuid ?? null, email: ref.email ?? null, label: ref.label };
}

function runningHires(db: Database.Database): Set<string> {
  const rows = db.prepare(`SELECT DISTINCT hire_id FROM crew_job WHERE state = 'running'`).all() as { hire_id: string }[];
  return new Set(rows.map((r) => r.hire_id));
}

/** The lead only while it is on the team; a let-go lead reads as none. */
function liveLead(team: TeamHire[], body: Body): string | null {
  const lead = typeof body.leadHireId === 'string' ? body.leadHireId : null;
  return lead && team.some((h) => h.hireId === lead && onTeam(h.state)) ? lead : null;
}

function summaryOf(
  row: HireRow,
  body: Body,
  machineId: string | null,
  running: Set<string>,
  resolveAccount: ResolveAccount,
  team: TeamHire[],
): { summary: CrewHireSummary; account: ClaudeAccount | null; ref: ClaudeAccountRef | null } {
  const state = str(body.state, 'active');
  const home = typeof body.homeMachineId === 'string' ? body.homeMachineId : row.home_machine_id;
  const ref = accountRefOf(body);
  const account = ref ? resolveAccount(ref) : null;
  const summary: CrewHireSummary = {
    hireId: row.hire_id,
    name: str(body.name, row.hire_id),
    roleId: str(body.roleId),
    state,
    ...activityFor(state, home, machineId, running.has(row.hire_id)),
    accountLabel: account?.label ?? ref?.label ?? null,
    leadHireId: liveLead(team, body),
    canLead: leadChoices(team, null).some((h) => h.hireId === row.hire_id),
    ...('reportsToPersonId' in body ? { reportsToPersonId: typeof body.reportsToPersonId === 'string' ? body.reportsToPersonId : null } : {}),
  };
  return { summary, account, ref };
}

/** Rows with rev 0 hold only the epoch fence; the Hub has not sent the hire yet. */
function hireRows(db: Database.Database, hireId?: string): HireRow[] {
  const sql = `SELECT hire_id, home_machine_id, data FROM crew_hire_cache WHERE rev > 0${hireId === undefined ? '' : ' AND hire_id = ?'}`;
  const stmt = db.prepare(sql);
  return (hireId === undefined ? stmt.all() : stmt.all(hireId)) as HireRow[];
}

export function readHires(db: Database.Database, machineId: string | null, resolveAccount: ResolveAccount): CrewHireSummary[] {
  const running = runningHires(db);
  const team = teamHires(db);
  const hires: CrewHireSummary[] = [];
  for (const row of hireRows(db)) {
    const body = parse(row.data);
    if (!body) continue;
    const { summary } = summaryOf(row, body, machineId, running, resolveAccount, team);
    hires.push(summary);
  }
  return hires.sort((a, b) => a.name.localeCompare(b.name));
}

function routinesOf(db: Database.Database, hireId: string): CrewRoutine[] {
  const rows = db.prepare(`SELECT routine_id, data FROM crew_routine_cache WHERE hire_id = ? ORDER BY routine_id`).all(hireId) as {
    routine_id: string;
    data: string;
  }[];
  return rows.flatMap((row) => {
    const body = parse(row.data);
    if (!body) return [];
    return [
      {
        routineId: row.routine_id,
        cron: str(body.cron),
        timezone: str(body.timezone),
        prompt: str(body.prompt),
        lastFired: typeof body.lastFired === 'number' ? body.lastFired : null,
        ...(typeof body.businessHoursOnly === 'boolean' ? { businessHoursOnly: body.businessHoursOnly } : {}),
      },
    ];
  });
}

function pinnableBundles(db: Database.Database, roleId: string): { id: string; files: number }[] {
  const rows = db.prepare(`SELECT skill_id, data FROM crew_skill_cache ORDER BY skill_id`).all() as { skill_id: string; data: string }[];
  return rows.flatMap((row) => {
    const body = parse(row.data);
    if (!body || body.role !== roleId || typeof body.hash !== 'string' || !body.hash) return [];
    return [{ id: row.skill_id, files: Array.isArray(body.files) ? body.files.length : 0 }];
  });
}

/** Whether the hire's role has moved on from the version its role text was seeded from or last saved against; the first version seen seeds it. */
function roleBehind(db: Database.Database, hireId: string, version: unknown): boolean {
  if (typeof version !== 'string' || !version) return false;
  db.prepare(`INSERT OR IGNORE INTO crew_role_seen (hire_id, role_version) VALUES (?, ?)`).run(hireId, version);
  const seen = db.prepare(`SELECT role_version FROM crew_role_seen WHERE hire_id = ?`).get(hireId) as { role_version: string };
  return seen.role_version !== version;
}

export function acceptRoleVersion(db: Database.Database, hireId: string): void {
  const row = hireRows(db, hireId)[0];
  const version = row ? parse(row.data)?.roleVersion : undefined;
  if (typeof version === 'string' && version) db.prepare(`INSERT OR REPLACE INTO crew_role_seen (hire_id, role_version) VALUES (?, ?)`).run(hireId, version);
}

export function readHire(db: Database.Database, hireId: string, machineId: string | null, resolveAccount: ResolveAccount): CrewHireDetail | null {
  const row = hireRows(db, hireId)[0];
  const body = row ? parse(row.data) : null;
  if (!row || !body) return null;
  const team = teamHires(db);
  const { summary, account, ref } = summaryOf(row, body, machineId, runningHires(db), resolveAccount, team);
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : []);
  return {
    ...summary,
    repos: strings(body.repos),
    products: strings(body.products),
    leadChoices: leadChoices(team, hireId).map((h) => ({ hireId: h.hireId, name: h.name })),
    reports: teamOf(team, hireId).filter((m) => m.relation === 'report').map((m) => ({ hireId: m.hireId, name: m.name })),
    routines: routinesOf(db, hireId),
    allowRules: allowRules(db, hireId),
    dailyTokenCap: typeof body.dailyTokenCap === 'number' ? body.dailyTokenCap : null,
    skillBundleId: str(body.skillBundleId),
    skillBundleHash: str(body.skillBundleHash),
    bundles: pinnableBundles(db, str(body.roleId)),
    accountId: account?.id ?? null,
    accountEmail: ref?.email ?? null,
    jobDescription: str(body.jobDescription),
    title: typeof body.title === 'string' ? body.title : null,
    bodhiApi: typeof body.bodhiApi === 'boolean' ? body.bodhiApi : null,
    roleText: typeof body.roleText === 'string' ? body.roleText : null,
    roleBehind: typeof body.roleText === 'string' && roleBehind(db, hireId, body.roleVersion),
  };
}

const MAX_SKILL_FILES = 500;
const MAX_SKILL_PATH = 300;

/** Why a set of skill files cannot become a bundle, or null when it can. */
export function skillFilesProblem(files: unknown): string | null {
  if (!Array.isArray(files) || files.length === 0) return 'A skill bundle needs at least one file.';
  if (files.length > MAX_SKILL_FILES) return `A skill bundle holds at most ${MAX_SKILL_FILES} files.`;
  const seen = new Set<string>();
  for (const f of files as Partial<CrewSkillFile>[]) {
    if (typeof f?.path !== 'string' || typeof f.content !== 'string') return 'Each skill file is a path and plain text.';
    const parts = f.path.split('/');
    if (!f.path || f.path.length > MAX_SKILL_PATH || f.path.startsWith('/') || f.path.includes('\\') || parts.some((p) => p === '' || p === '.' || p === '..')) {
      return `"${f.path}" isn't a file path inside skills/.`;
    }
    if (seen.has(f.path)) return `"${f.path}" is listed twice.`;
    seen.add(f.path);
    if (f.content.includes('\0') || f.content.length > MAX_SKILL_BYTES) return `"${f.path}" is too long or isn't plain text.`;
  }
  return null;
}

const isSettingValue = (v: unknown): v is CrewSettingValue =>
  (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));

export function readRoles(db: Database.Database): CrewRole[] {
  const rows = db.prepare(`SELECT role_id, data FROM crew_role_cache`).all() as { role_id: string; data: string }[];
  return rows
    .flatMap((row) => {
      const body = parse(row.data);
      if (!body || body.deleted) return [];
      return [{ roleId: row.role_id, name: str(body.role, row.role_id) }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface UsageReadPort {
  online(): boolean;
  epochOf(hireId: string): number | null;
  /** Resolves with the Hub's `usage` answer, or null when none came. */
  usageRead(hireId: string, epoch: number, since: number): Promise<UsageFrame | null>;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export async function readHireUsage(port: UsageReadPort, hireId: string, now: number): Promise<CrewHireUsage> {
  if (!port.online()) return { available: false, reason: 'offline' };
  const epoch = port.epochOf(hireId);
  if (epoch === null) return { available: false, reason: 'failed' };
  let frame: UsageFrame | null;
  try {
    frame = await port.usageRead(hireId, epoch, now - USAGE_WINDOW_MS);
  } catch (err) {
    log.warn('[Crew] the usage read failed', err);
    return { available: false, reason: 'failed' };
  }
  if (frame === null) return { available: false, reason: 'unreachable' };
  const counts = [frame.inputTokens, frame.outputTokens, frame.cacheCreationTokens, frame.records];
  if (frame.hireId !== hireId || !isCount(frame.since) || !counts.every(isCount)) return { available: false, reason: 'failed' };
  return {
    available: true,
    since: frame.since,
    inputTokens: frame.inputTokens,
    outputTokens: frame.outputTokens,
    cacheCreationTokens: frame.cacheCreationTokens,
    records: frame.records,
  };
}

export interface CrewIpcDeps extends UsageReadPort {
  handle(channel: string, handler: (...args: unknown[]) => unknown): void;
  db(): Database.Database;
  machineId(): string | null;
  resolveAccount: ResolveAccount;
  accounts(): ClaudeAccount[];
  status(): CrewStatus;
  /** Queue an edit of the hire's own fields against its cached rev. False when it could not be queued. */
  sendHireEdit(hireId: string, fields: Record<string, unknown>): boolean;
  changeAccount(hireId: string, accountId: string): CrewEditResult;
  cards(): CrewCardList;
  openCard(raiseId: string): boolean;
  /** null when this machine cannot read them. */
  interruptedRuns(): CrewInterruptedRun[] | null;
  decideInterrupted(jobId: string, resume: boolean): boolean;
  letGo(hireId: string): Promise<CrewEditResult>;
  /** Asks the Hub to bring a let-go hire back and waits for its answer. */
  rehire(hireId: string): Promise<CrewEditResult>;
  createHire(input: CrewHireInput): Promise<CrewHireResult>;
  hireAccounts(): Promise<CrewHireAccount[]>;
  beginLink(): Promise<CrewLinkView>;
  confirmLinkOwner(isMe: boolean): boolean;
  officeEmployees(): CrewOfficeEmployees;
  makeHome(hireId: string): Promise<CrewEditResult>;
  unlink(): CrewEditResult;
  importFromOffice(hireId: string, handle: string): Promise<CrewOfficeImportResult>;
  pinSkillBundle(hireId: string, bundleId: string): Promise<CrewEditResult>;
  createRoutine(hireId: string, input: CrewRoutineInput): Promise<CrewEditResult>;
  updateRoutine(hireId: string, routineId: string, input: CrewRoutineInput): Promise<CrewEditResult>;
  deleteRoutine(hireId: string, routineId: string): Promise<CrewEditResult>;
  /** The Hub's product catalog; null when it sent none. */
  products(): CrewProduct[] | null;
  /** The zone a new routine of this hire starts in. */
  defaultTimezone?(hireId: string): string | null;
  /** Renames the hire and waits for the Hub's answer, its refusal included. */
  renameHire(hireId: string, name: string): Promise<CrewEditResult>;
  /** Sets the hire's job description and waits for the Hub's answer. */
  describeHire(hireId: string, text: string): Promise<CrewEditResult>;
  /** Whether the connected Hub stores a hire's job description. */
  jobDescriptions(): boolean;
  /** The org directory, read fresh when the Hub can answer, else as last read. */
  people(): Promise<CrewPeople>;
  /** Adds (personId null) or edits a directory entry and waits for the Hub's answer. */
  writePerson(personId: string | null, fields: PersonFields): Promise<CrewEditResult>;
  /** Sets the hire's title and waits for the Hub's answer. */
  titleHire(hireId: string, title: string): Promise<CrewEditResult>;
  allowBodhiApi(hireId: string, on: boolean): Promise<CrewEditResult>;
  /** Sets the hire's own role text and waits for the Hub's answer. */
  setRoleText(hireId: string, text: string): Promise<CrewEditResult>;
  /** The files of the hire's pinned skill bundle; null when the bundle is not on this machine. */
  skillFiles(hireId: string): CrewSkillFile[] | null;
  /** Makes a new skill bundle of these files, pins it to the hire, and waits for both answers. */
  saveSkillFiles(hireId: string, files: CrewSkillFile[]): Promise<CrewEditResult>;
  /** The Hub's live settings; null when it does not serve them or has not sent them yet. */
  settings(): CrewSettingsView | null;
  /** Edits one live setting (value null resets it) and waits for the Hub's answer. */
  editSetting(scope: string, key: string, value: CrewSettingValue | null): Promise<CrewEditResult>;
  /** The owner's GitHub authorization; null when the Hub does not serve it or has not said yet. */
  githubAuth(): CrewGithubAuth | null;
  /** Opens the Hub's authorize page in the browser; false when there is none to open. */
  authorizeGithub(): boolean;
  now(): number;
}

const refuse = (error: string): { ok: false; error: string } => ({ ok: false, error });

export function registerCrewIpc(deps: CrewIpcDeps): void {
  const known = (hireId: unknown): hireId is string => typeof hireId === 'string' && hireRows(deps.db(), hireId).length > 0;
  const edit = (hireId: string, fields: Record<string, unknown>): CrewEditResult =>
    deps.sendHireEdit(hireId, fields) ? { ok: true } : refuse("The change couldn't be queued.");

  deps.handle('crew:getStatus', () => deps.status());
  deps.handle('crew:listHires', () => readHires(deps.db(), deps.machineId(), deps.resolveAccount));
  deps.handle('crew:getHire', (hireId) => {
    if (typeof hireId !== 'string') return null;
    const read = readHire(deps.db(), hireId, deps.machineId(), deps.resolveAccount);
    const hire = read && !deps.jobDescriptions() ? { ...read, jobDescription: null } : read;
    const zone = hire ? deps.defaultTimezone?.(hireId) : null;
    return hire && zone ? { ...hire, defaultTimezone: zone } : hire;
  });
  deps.handle('crew:getHireUsage', (hireId) =>
    typeof hireId === 'string' ? readHireUsage(deps, hireId, deps.now()) : Promise.resolve({ available: false, reason: 'failed' }),
  );

  deps.handle('crew:setDailyCap', (hireId, cap) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (cap !== null && !(typeof cap === 'number' && Number.isInteger(cap) && cap > 0)) return refuse('A daily cap is a whole number of tokens above 0.');
    return edit(hireId, { dailyTokenCap: cap });
  });

  deps.handle('crew:setName', (hireId, raw) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    const named = hireName(raw);
    return 'error' in named ? refuse(named.error) : deps.renameHire(hireId, named.name);
  });

  deps.handle('crew:setJobDescription', (hireId, text) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (!deps.jobDescriptions()) return refuse('Crew Hub needs an update before job descriptions can change.');
    if (typeof text !== 'string' || text.includes('\0')) return refuse('A job description is plain text.');
    if (text.length > MAX_JOB_DESCRIPTION) return refuse(`A job description holds at most ${MAX_JOB_DESCRIPTION} characters.`);
    return deps.describeHire(hireId, text);
  });

  deps.handle('crew:setTitle', (hireId, raw) => {
    const hire = typeof hireId === 'string' ? readHire(deps.db(), hireId, deps.machineId(), deps.resolveAccount) : null;
    if (!hire) return refuse('This hire has not synced to this machine yet.');
    if (hire.title === null) return refuse('Crew Hub needs an update before titles can change.');
    const title = typeof raw === 'string' ? raw.trim() : null;
    if (title === null || /[\p{Cc}\p{Cf}]/u.test(title)) return refuse('A title is one line of plain text.');
    if (title.length > MAX_TITLE) return refuse(`A title holds at most ${MAX_TITLE} characters.`);
    return deps.titleHire(hireId as string, title);
  });

  deps.handle('crew:setBodhiApi', (hireId, on) => {
    const hire = typeof hireId === 'string' ? readHire(deps.db(), hireId, deps.machineId(), deps.resolveAccount) : null;
    if (!hire) return refuse('This hire has not synced to this machine yet.');
    if (hire.bodhiApi === null) return refuse('Crew Hub needs an update before Bodhi API access can change.');
    if (typeof on !== 'boolean') return refuse('Bodhi API access is on or off.');
    return deps.allowBodhiApi(hireId as string, on);
  });

  deps.handle('crew:setRepos', (hireId, repos) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (!Array.isArray(repos) || !repos.every((r) => typeof r === 'string' && r.trim() !== '')) return refuse('Each repo needs a name.');
    const synced = parse(hireRows(deps.db(), hireId)[0].data)?.repos;
    const current = new Set((Array.isArray(synced) ? synced : []).filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase()));
    const seen = new Set<string>();
    const wanted = repos.map((r: string) => r.trim()).filter((r) => !seen.has(r.toLowerCase()) && seen.add(r.toLowerCase()));
    if (wanted.length > MAX_HIRE_REPOS) return refuse(`A hire holds at most ${MAX_HIRE_REPOS} repos.`);
    if (wanted.some((r) => !current.has(r.toLowerCase()))) return refuse('Adding a repo needs a grant card, which comes in a later phase. You can remove repos now.');
    return edit(hireId, { repos: wanted });
  });

  deps.handle('crew:listProducts', () => deps.products()?.map(({ id, label }) => ({ id, label })) ?? null);

  deps.handle('crew:setProducts', (hireId, products) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    const catalog = deps.products();
    if (!catalog) return refuse('Crew Hub needs an update before products can change.');
    const problem = productsProblem(products, catalog.map((p) => p.id));
    return problem ? refuse(problem) : edit(hireId, { products });
  });

  deps.handle('crew:setLead', (hireId, leadHireId) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (!deps.products()) return refuse('Crew Hub needs an update before leads can change.');
    if (leadHireId !== null && !(typeof leadHireId === 'string' && leadChoices(teamHires(deps.db()), hireId).some((h) => h.hireId === leadHireId))) {
      return refuse('Pick a lead from the list.');
    }
    const clearsPerson = leadHireId !== null && 'reportsToPersonId' in (parse(hireRows(deps.db(), hireId)[0].data) ?? {});
    return edit(hireId, clearsPerson ? { leadHireId, reportsToPersonId: null } : { leadHireId });
  });

  deps.handle('crew:setManager', async (hireId, personId) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (!('reportsToPersonId' in (parse(hireRows(deps.db(), hireId)[0].data) ?? {}))) return refuse('Crew Hub needs an update before a hire can report to a person.');
    if (personId !== null) {
      const directory = await deps.people();
      if (typeof personId !== 'string' || !directory?.people.some((p) => p.id === personId)) return refuse('Pick a person from the list.');
    }
    return edit(hireId, personId === null ? { reportsToPersonId: null } : { reportsToPersonId: personId, leadHireId: null });
  });

  deps.handle('crew:listPeople', () => deps.people());
  deps.handle('crew:writePerson', async (personId, input) => {
    if (personId !== null && typeof personId !== 'string') return refuse('Pick a person from the list.');
    const read = personFieldsFrom(input, personId);
    if ('error' in read) return refuse(read.error);
    const directory = await deps.people();
    if (!directory) return refuse('Crew Hub needs an update before people can be edited here.');
    if (personId !== null && !directory.people.some((p) => p.id === personId)) return refuse('That person is no longer in the directory.');
    const managerId = read.fields.managerId ?? null;
    if (managerId !== null && !directory.people.some((p) => p.id === managerId)) return refuse('Pick a manager from the list.');
    if (personId !== null && managerId !== null && managerCycle(directory.people, personId, managerId)) return refuse('That manager would put this person under themselves.');
    const current = personId === null ? undefined : directory.people.find((p) => p.id === personId);
    return deps.writePerson(personId, current ? changedFields(read.fields, current) : read.fields);
  });

  deps.handle('crew:changeAccount', (hireId, accountId) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (typeof accountId !== 'string' || !deps.accounts().some((a) => a.id === accountId)) return refuse('That account is not on this machine.');
    return deps.changeAccount(hireId, accountId);
  });

  deps.handle('crew:letGo', (hireId) => (known(hireId) ? deps.letGo(hireId) : Promise.resolve(refuse('This hire has not synced to this machine yet.'))));
  deps.handle('crew:rehire', (hireId) => {
    const hire = typeof hireId === 'string' ? readHire(deps.db(), hireId, deps.machineId(), deps.resolveAccount) : null;
    if (!hire) return refuse('This hire has not synced to this machine yet.');
    if (hire.activity !== 'let-go') return refuse('Only a hire that was let go can be rehired.');
    if (hire.title === null) return refuse('Crew Hub needs an update before a hire can be rehired.');
    return deps.rehire(hireId as string);
  });
  deps.handle('crew:listRoles', () => readRoles(deps.db()));
  deps.handle('crew:hireAccounts', () => deps.hireAccounts());
  deps.handle('crew:createHire', (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return Promise.resolve(refuse('The hire form sent nothing.'));
    const { name, roleId, accountId, products, leadHireId } = input as CrewHireInput;
    return deps.createHire({ name, roleId, accountId, products, leadHireId });
  });
  deps.handle('crew:listCards', () => deps.cards());
  deps.handle('crew:openCard', (raiseId) => typeof raiseId === 'string' && deps.openCard(raiseId));
  deps.handle('crew:listInterrupted', () => deps.interruptedRuns());
  deps.handle('crew:decideInterrupted', (jobId, resume) => typeof jobId === 'string' && typeof resume === 'boolean' && deps.decideInterrupted(jobId, resume));
  deps.handle('crew:beginLink', () => deps.beginLink());
  deps.handle('crew:confirmLinkOwner', (isMe) => deps.confirmLinkOwner(isMe === true));
  deps.handle('crew:officeEmployees', () => deps.officeEmployees());
  deps.handle('crew:makeHome', (hireId) => (known(hireId) ? deps.makeHome(hireId) : refuse('This hire has not synced to this machine yet.')));
  deps.handle('crew:unlink', () => deps.unlink());
  deps.handle('crew:pinSkillBundle', async (hireId, bundleId): Promise<CrewEditResult> => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (typeof bundleId !== 'string' || !bundleId) return refuse('Choose a skill bundle to pin.');
    return deps.pinSkillBundle(hireId, bundleId);
  });
  deps.handle('crew:createRoutine', async (hireId, input): Promise<CrewEditResult> =>
    known(hireId) ? deps.createRoutine(hireId, input as CrewRoutineInput) : refuse('This hire has not synced to this machine yet.'),
  );
  deps.handle('crew:updateRoutine', async (hireId, routineId, input): Promise<CrewEditResult> =>
    known(hireId) && typeof routineId === 'string' ? deps.updateRoutine(hireId, routineId, input as CrewRoutineInput) : refuse('That routine is not on this machine.'),
  );
  deps.handle('crew:deleteRoutine', async (hireId, routineId): Promise<CrewEditResult> =>
    known(hireId) && typeof routineId === 'string' ? deps.deleteRoutine(hireId, routineId) : refuse('That routine is not on this machine.'),
  );
  deps.handle('crew:removeAllowRule', async (hireId, rule): Promise<CrewEditResult> => {
    if (!known(hireId) || typeof rule !== 'string' || !removeAllowRule(deps.db(), hireId, rule)) return refuse('That rule is not on this machine.');
    return { ok: true };
  });
  deps.handle('crew:setRoleText', (hireId, text) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (typeof readHire(deps.db(), hireId, deps.machineId(), deps.resolveAccount)?.roleText !== 'string') return refuse('Crew Hub needs an update before role text can change.');
    if (typeof text !== 'string' || text.includes('\0')) return refuse('Role text is plain text.');
    if (text.length > MAX_ROLE_TEXT) return refuse(`Role text holds at most ${MAX_ROLE_TEXT} characters.`);
    return deps.setRoleText(hireId, text).then((r) => {
      if (r.ok) acceptRoleVersion(deps.db(), hireId);
      return r;
    });
  });
  deps.handle('crew:getSkillFiles', (hireId) => (known(hireId) ? deps.skillFiles(hireId) : null));
  deps.handle('crew:saveSkillFiles', (hireId, files) => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    const problem = skillFilesProblem(files);
    return problem ? refuse(problem) : deps.saveSkillFiles(hireId, (files as CrewSkillFile[]).map(({ path, content }) => ({ path, content })));
  });
  deps.handle('crew:getSettings', () => deps.settings());
  deps.handle('crew:editSetting', (scope, key, value) => {
    if (typeof scope !== 'string' || !scope || typeof key !== 'string' || !key) return refuse('That setting is not on this machine.');
    if (value !== null && !isSettingValue(value)) return refuse("That value doesn't fit the setting.");
    if (!deps.settings()?.entries.some((e) => e.scope === scope && e.key === key)) return refuse('That setting is not on this machine.');
    return deps.editSetting(scope, key, value);
  });
  deps.handle('crew:getGithubAuth', () => deps.githubAuth());
  deps.handle('crew:authorizeGithub', () => deps.authorizeGithub());
  deps.handle('crew:importFromOffice', async (hireId, handle): Promise<CrewOfficeImportResult> => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (typeof handle !== 'string' || !(deps.officeEmployees() ?? []).includes(handle)) return refuse('That Office employee is not on this machine.');
    return deps.importFromOffice(hireId, handle);
  });
}
