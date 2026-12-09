/** The Crew IPC channels joined to the running Hub client and runtime. */
import { randomUUID } from 'crypto';
import { app, safeStorage, shell } from 'electron';
import log from 'electron-log';
import type { CrewCardList, CrewChatEvent, CrewEditResult, CrewGithubAuth, CrewHireAccount, CrewHireInput, CrewHireResult, CrewLinkView, CrewOfficeImportResult, CrewPeople, CrewInterruptedRun, CrewSettingValue, CrewSettingsView, CrewSkillFile } from '../../shared/types';
import { getDatabase } from '../database';
import { getAllAccounts } from '../repositories/accounts';
import { getPreference } from '../repositories/preferences';
import { accountRefFor, resolveAccountRef } from './account-ref';
import { listCards } from './card-log';
import { crewHomeDeps, crewRuntime, crewWindowsIdentity, crewWindowsLoggedIn } from './crew-main';
import { cachedHire, makeHomeHere, unlinkHere } from './home';
import { MACHINE_ID_PREF, type HubClient } from './hub-client';
import type { LinkFlow } from './hub-link';
import { getCrewHub, newLinkFlow } from './hub-service';
import { resolveAccountIdentity } from '../account-identity';
import { CrewSignIn } from './crew-token';
import { accountsToCheck, createHire, HIRE_ANSWER_MS, hireAccounts, loginEvidence, refsWithWsl, type HireDeps } from './hire';
import { crewStatusFrom, KEYCHAIN_NEEDED, linkViewFrom, registerCrewIpc } from './ipc';
import { registerCrewChatIpc, watchChat } from './chat';
import { isUuidV4 } from './protocol-parse';
import { LET_GO_ANSWER_MS, letGoHire as letGo, moveHireAside, rehireHire as rehire, restoreHireFolder } from './let-go';
import type { EditResultFrame, PersonFields, RefusedFrame, UsageFrame } from './protocol';
import { findOfficeData, importFromOffice, officeEmployees, type EditOutcome } from './import-office';
import { cachedNote, parseNotePath } from './notes';
import { decideInterrupted, listInterrupted } from './run/interrupted';
import { editRefusalText } from './edit-refusal';
import { hirePaths } from './run/scope';
import { hireTimeZone } from './holds';
import { editAnswer, editResultFrom, routineHere } from './hub-edit';
import type { RoutineRequest } from './routines';
import { githubTrust } from './github-trust';
import { liveSettings } from './live-settings';
import { pinnedSkills } from './handbook';

export function hubUsageRead(hub: HubClient, hireId: string, epoch: number, since: number): Promise<UsageFrame | null> {
  return hub.usageRead(hireId, epoch, since);
}

/** The cards this machine raised, from the local log; null when it cannot be read. */
export function hubCards(): CrewCardList {
  try {
    return listCards(getDatabase());
  } catch (err) {
    log.warn('[Crew] could not read the card log', err);
    return null;
  }
}

export function interruptedRunsHere(): CrewInterruptedRun[] | null {
  try {
    return listInterrupted(getDatabase());
  } catch (err) {
    log.warn('[Crew] could not read interrupted runs', err);
    return null;
  }
}

/** Cards are decided in Teams, and there is no deep link to one: open Teams itself. */
export function openHubCard(_raiseId: string): boolean {
  shell.openExternal('msteams:/').catch(() => shell.openExternal('https://teams.microsoft.com/').catch((err) => log.warn('[Crew] could not open Teams', err)));
  return true;
}

/** Waits with no timeout for one edit's answer, for as long as this Hub client lives. */
function onLateEditResult(hub: HubClient, id: string, handle: (frame: EditResultFrame) => void): void {
  const onResult = (frame: EditResultFrame) => {
    if (frame.id !== id) return;
    hub.off('edit-result', onResult);
    try {
      handle(frame);
    } catch (err) {
      log.warn('[Crew] could not finish a late edit', err);
    }
  };
  hub.on('edit-result', onResult);
}

async function accountChecks(only?: string): Promise<Pick<HireDeps, 'accounts' | 'refFor' | 'signedIn' | 'mode'>> {
  const signIn = new CrewSignIn(getDatabase(), safeStorage);
  const accounts = getAllAccounts();
  const checked = only === undefined ? accounts : accountsToCheck(accounts, only);
  const onWindows = process.platform === 'win32';
  const [loggedIn, refFor] = await Promise.all([
    loginEvidence(checked, onWindows && signIn.mode() === 'login', crewWindowsLoggedIn(), (a) => resolveAccountIdentity(a.configDir).loggedIn),
    onWindows ? refsWithWsl(checked, crewWindowsIdentity(), accountRefFor) : accountRefFor,
  ]);
  return {
    accounts: () => accounts,
    refFor,
    signedIn: (account) => signIn.signedIn(account.id, loggedIn(account), Date.now()),
    mode: () => signIn.mode(),
  };
}

export async function hireAccountsHere(): Promise<CrewHireAccount[]> {
  return hireAccounts(await accountChecks());
}

export async function hireFromHere(input: CrewHireInput): Promise<CrewHireResult> {
  const hub = getCrewHub();
  if (!hub) return { ok: false, error: "Crew isn't running on this machine." };
  return createHire(
    {
      ...(await accountChecks(input.accountId)),
      db: getDatabase(),
      online: () => hub.getStatus() === 'online',
      productIds: () => hub.products()?.map((p) => p.id) ?? null,
      sendEdit: (edit) => hub.sendEdit(edit),
      editResult: (id) => editResultFrom(hub, id, HIRE_ANSWER_MS),
    },
    input,
  );
}

function hireBody(hireId: string): Record<string, unknown> {
  const row = getDatabase().prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    return JSON.parse(row?.data ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The bundle's hash as the Hub computed it; fetched when the cache has no body for it yet. */
function fetchedBundleHash(hub: HubClient, bundleId: string, timeoutMs: number): Promise<string | null> {
  const cached = (): string | null => {
    const hash = hub.cachedBody('skill_bundle', bundleId)?.hash;
    return typeof hash === 'string' && hash ? hash : null;
  };
  return new Promise((resolve) => {
    const done = (hash: string | null) => {
      clearTimeout(timer);
      hub.off('synced', onSynced);
      resolve(hash);
    };
    const onSynced = () => {
      const hash = cached();
      if (hash) done(hash);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    hub.on('synced', onSynced);
    hub.fetchObject({ kind: 'skill_bundle', objectId: bundleId });
  });
}

const pinEdit = (hub: HubClient, hireId: string, bundleId: string, hash: string): Promise<EditOutcome> =>
  editAnswer(hub, { op: 'update', kind: 'hire', objectId: hireId, hireId, epoch: null, fields: { skillBundleId: bundleId, skillBundleHash: hash } });

/** An owner's edit to one hire, answered once the Hub has applied or refused it. */
async function answeredHireEdit(hireId: string, fields: Record<string, unknown>, what: string): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub || hub.getStatus() !== 'online') return { ok: false, error: 'Crew is offline; try again once it reconnects.' };
  const id = randomUUID();
  const answer = editResultFrom(hub, id, HIRE_ANSWER_MS);
  try {
    hub.sendEdit({ id, op: 'update', kind: 'hire', objectId: hireId, hireId, epoch: null, fields });
  } catch (err) {
    log.warn(`[Crew] could not queue the ${what}`, err);
    return { ok: false, error: `The ${what} couldn't be queued.` };
  }
  const frame = await answer;
  if (!frame) return { ok: false, error: `Crew Hub hasn't answered yet; the ${what} may still change.` };
  return frame.result === 'applied' ? { ok: true } : { ok: false, error: editRefusalText(frame, `Crew Hub refused the ${what}.`) };
}

export const renameHire = (hireId: string, name: string): Promise<CrewEditResult> => answeredHireEdit(hireId, { name }, 'name');

/** The owner's directory entry: theirs by upn, else the one every hire names as its owner. */
export function ownerIdIn(people: { id: string; upn: string | null }[], ownerUpn: string | null, hireOwnerIds: string[]): string | null {
  const byUpn = ownerUpn ? people.find((p) => p.upn?.toLowerCase() === ownerUpn.toLowerCase()) : undefined;
  return byUpn?.id ?? hireOwnerIds.find((id) => people.some((p) => p.id === id)) ?? null;
}

async function readPeople(): Promise<CrewPeople> {
  const hub = getCrewHub();
  if (!hub?.has('directory') && !hub?.directory()) return null;
  const people = (await hub.readDirectory()) ?? hub.directory();
  if (!people) return null;
  const owners = (getDatabase().prepare(`SELECT json_extract(data, '$.ownerId') AS owner FROM crew_hire_cache WHERE rev > 0`).all() as { owner: unknown }[])
    .map((r) => r.owner)
    .filter((o): o is string => typeof o === 'string');
  return { people: people.map((p) => ({ ...p, timezone: p.timezone ?? '' })), ownerId: ownerIdIn(people, hub.owner()?.upn ?? null, owners) };
}

/** The Hub answers person_write with edit_result, or with refused when the frame itself is turned away. */
export function personWriteAnswer(hub: Pick<HubClient, 'on' | 'off'>, id: string, timeoutMs: number): Promise<CrewEditResult> {
  return new Promise((resolve) => {
    const done = (result: CrewEditResult) => {
      clearTimeout(timer);
      hub.off('edit-result', onResult);
      hub.off('refused', onRefused);
      resolve(result);
    };
    const onResult = (frame: EditResultFrame) => {
      if (frame.id !== id) return;
      done(frame.result === 'applied' ? { ok: true } : { ok: false, error: editRefusalText(frame, "Crew Hub refused the person's details.") });
    };
    const onRefused = (frame: RefusedFrame) => frame.id === id && done({ ok: false, error: `Crew Hub refused the person's details (${frame.reason}).` });
    const timer = setTimeout(() => done({ ok: false, error: "Crew Hub hasn't answered yet; the change may still apply." }), timeoutMs);
    hub.on('edit-result', onResult);
    hub.on('refused', onRefused);
  });
}

async function writePerson(personId: string | null, fields: PersonFields): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub || hub.getStatus() !== 'online') return { ok: false, error: 'Crew is offline; try again once it reconnects.' };
  let id: string | null;
  try {
    id = hub.sendPersonWrite(personId, fields);
  } catch (err) {
    log.warn('[Crew] could not send a directory edit', err);
    return { ok: false, error: "The person's details couldn't be sent." };
  }
  if (!id) return { ok: false, error: 'Crew Hub needs an update before people can be edited here.' };
  const answer = await personWriteAnswer(hub, id, HIRE_ANSWER_MS);
  if (answer.ok) await hub.readDirectory().catch((err) => log.warn('[Crew] could not re-read the directory after a write', err));
  return answer;
}

export const describeHire = (hireId: string, text: string): Promise<CrewEditResult> => answeredHireEdit(hireId, { jobDescription: text }, 'job description');

export const titleHire = (hireId: string, title: string): Promise<CrewEditResult> => answeredHireEdit(hireId, { title }, 'title');
export const allowBodhiApi = (hireId: string, on: boolean): Promise<CrewEditResult> => answeredHireEdit(hireId, { bodhiApi: on }, 'Bodhi API access');

export async function pinSkillBundle(hireId: string, bundleId: string): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub || hub.getStatus() !== 'online') return { ok: false, error: 'Crew is offline; try again once it reconnects.' };
  const hash = await fetchedBundleHash(hub, bundleId, HIRE_ANSWER_MS);
  if (!hash) return { ok: false, error: "That skill bundle hasn't reached this machine." };
  const pinned = await pinEdit(hub, hireId, bundleId, hash);
  return pinned.ok ? { ok: true } : { ok: false, error: `The pin was not applied (${pinned.why}).` };
}

export const setRoleText = (hireId: string, text: string): Promise<CrewEditResult> => answeredHireEdit(hireId, { roleText: text }, 'role text');

export function skillFilesHere(hireId: string): CrewSkillFile[] | null {
  try {
    return pinnedSkills(getDatabase(), hireId);
  } catch (err) {
    log.warn("[Crew] could not read a hire's skill files", err);
    return null;
  }
}

/** A new bundle of the owner's files, pinned to the hire. */
export async function saveSkillFiles(hireId: string, files: CrewSkillFile[]): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub || hub.getStatus() !== 'online') return { ok: false, error: 'Crew is offline; try again once it reconnects.' };
  const role = hireBody(hireId).roleId;
  if (typeof role !== 'string' || !role) return { ok: false, error: 'This hire has not synced to this machine yet.' };
  const created = await editAnswer(hub, { op: 'create', kind: 'skill_bundle', hireId, fields: { role, files } });
  if (!created.ok || !created.objectId) return { ok: false, error: `The skills were not saved (${created.ok ? 'no bundle id' : created.why}).` };
  const hash = await fetchedBundleHash(hub, created.objectId, HIRE_ANSWER_MS);
  if (!hash) return { ok: false, error: "The new skill bundle hasn't reached this machine." };
  const pinned = await pinEdit(hub, hireId, created.objectId, hash);
  return pinned.ok ? { ok: true } : { ok: false, error: `The skills were saved but not pinned (${pinned.why}).` };
}

export function settingsHere(hub: HubClient | null): CrewSettingsView | null {
  return hub?.has('live-settings') && liveSettings.received() ? { entries: liveSettings.list(), admin: liveSettings.isAdmin() } : null;
}

export async function editSettingHere(scope: string, key: string, value: CrewSettingValue | null): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub || hub.getStatus() !== 'online') return { ok: false, error: 'Crew is offline; try again once it reconnects.' };
  const id = randomUUID();
  const answer = editResultFrom(hub, id, HIRE_ANSWER_MS);
  if (!hub.sendSettingEdit(scope, key, value, id)) return { ok: false, error: 'Crew Hub needs an update before settings can change.' };
  const frame = await answer;
  if (!frame) return { ok: false, error: "Crew Hub hasn't answered yet; the setting may still change." };
  return frame.result === 'applied' ? { ok: true } : { ok: false, error: editRefusalText(frame, 'Crew Hub refused the setting.') };
}

export function githubAuthHere(hub: HubClient | null): CrewGithubAuth | null {
  const auth = hub?.has('owner-token') ? githubTrust.authorization() : null;
  return auth ? { authorizedAt: auth.authorizedAt, lostAt: auth.lostAt, login: auth.login } : null;
}

/** Opens the Hub's own authorize page; the machine never composes a GitHub URL. */
export function authorizeGithubHere(hub: HubClient | null, open: (url: string) => Promise<void> = (url) => shell.openExternal(url)): boolean {
  const url = hub?.has('owner-token') ? githubTrust.authorization()?.authorizeUrl : undefined;
  let parsed: URL | null = null;
  try {
    parsed = url ? new URL(url) : null;
  } catch {
    parsed = null;
  }
  if (!url || parsed?.protocol !== 'https:') return false;
  open(url).catch((err) => log.warn('[Crew] could not open the GitHub authorize page', err));
  return true;
}

export async function importOfficeHere(hireId: string, handle: string): Promise<CrewOfficeImportResult> {
  const hub = getCrewHub();
  const dataDir = findOfficeData(app.getPath('appData'));
  if (!hub || !dataDir) return { ok: false, error: "Crew or Office isn't on this machine." };
  const body = hireBody(hireId);
  if (body.homeMachineId !== getPreference(MACHINE_ID_PREF)) return { ok: false, error: 'Import on the home machine of this hire.' };
  const role = typeof body.roleId === 'string' ? body.roleId : '';
  const db = getDatabase();
  try {
    const summary = await importFromOffice(
      {
        createBundle: (id, bundleRole, files) => editAnswer(hub, { op: 'create', kind: 'skill_bundle', hireId: id, fields: { role: bundleRole, files } }),
        bundleHash: (bundleId) => fetchedBundleHash(hub, bundleId, HIRE_ANSWER_MS),
        pinBundle: (id, bundleId, hash) => pinEdit(hub, id, bundleId, hash),
        writeOwnerNote: (id, notePath, content) => {
          const where = parseNotePath(notePath);
          return !!where && hub.sendOwnerNote(id, notePath, cachedNote(db, id, where)?.rev ?? 0, content);
        },
      },
      { dataDir, handle, hireId, role, ownerDir: hirePaths(app.getPath('userData'), hireId).owner },
    );
    return { ok: true, ...summary };
  } catch (err) {
    log.warn('[Crew] the Office import failed', err);
    return { ok: false, error: 'The import stopped partway; see the log.' };
  }
}

export async function letGoHire(hireId: string): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub) return { ok: false, error: "Crew isn't running on this machine." };
  return letGo(
    {
      online: () => hub.getStatus() === 'online',
      sendDelete: (id) => hub.sendEdit({ op: 'delete', kind: 'hire', objectId: id, hireId: id, epoch: null, fields: {} }),
      editResult: (id) => editResultFrom(hub, id, LET_GO_ANSWER_MS),
      onLateResult: (id, handle) => onLateEditResult(hub, id, handle),
      forget: (id) => hub.forgetHire(id),
      stop: (id) => crewRuntime()?.stopHire(id) ?? Promise.resolve(),
      moveAside: (id) => moveHireAside(app.getPath('userData'), id, Date.now()),
    },
    hireId,
  );
}

export async function rehireHire(hireId: string): Promise<CrewEditResult> {
  const hub = getCrewHub();
  if (!hub) return { ok: false, error: "Crew isn't running on this machine." };
  return rehire(
    {
      online: () => hub.getStatus() === 'online',
      sendRehire: (id) => hub.sendEdit({ op: 'rehire', kind: 'hire', objectId: id, epoch: null, fields: {} }),
      editResult: (id) => editResultFrom(hub, id, HIRE_ANSWER_MS),
      onLateResult: (id, handle) => onLateEditResult(hub, id, handle),
      restore: (id) => restoreHireFolder(app.getPath('userData'), id),
    },
    hireId,
  );
}

async function routineForPanel(req: RoutineRequest): Promise<CrewEditResult> {
  const result = await routineHere(req);
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

const CHANGE_EVENTS = ['status', 'synced', 'job', 'renewed', 'epoch', 'revoked', 'edit-result', 'lapsed', 'welcome', 'directory', 'settings', 'github-auth'] as const;

const ACCOUNT_REFUSALS: Record<string, string> = {
  'unknown-account': "That account hasn't signed in, so Crew can't name it.",
  'hire-not-synced': 'This hire has not synced to this machine yet.',
  'send-failed': "The change couldn't be queued.",
};

export function wireCrewIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  notify: () => void,
  emitChat: (event: CrewChatEvent) => void = () => {},
): void {
  let watched: HubClient | null = null;
  let unwatchChat = () => {};
  const onChange = () => notify();
  const hub = (): HubClient | null => {
    const current = getCrewHub();
    if (current !== watched) {
      for (const event of CHANGE_EVENTS) watched?.off(event, onChange);
      for (const event of CHANGE_EVENTS) current?.on(event, onChange);
      unwatchChat();
      unwatchChat = current ? watchChat(current, emitChat) : () => {};
      watched = current;
    }
    return current;
  };
  let link: LinkFlow | null = null;

  registerCrewIpc({
    handle,
    db: getDatabase,
    machineId: () => getPreference(MACHINE_ID_PREF),
    resolveAccount: (ref) => resolveAccountRef(ref, getAllAccounts()),
    accounts: getAllAccounts,
    status: () => {
      const client = hub();
      const status = crewStatusFrom(client?.getStatus() ?? null, client?.owner() ?? null, !!getPreference(MACHINE_ID_PREF));
      return { ...status, chat: client?.chatReady() ?? false, directory: client?.has('directory') ?? false };
    },
    online: () => hub()?.getStatus() === 'online',
    epochOf: (hireId) => hub()?.fence.known(hireId) ?? null,
    usageRead: (hireId, epoch, since) => {
      const client = hub();
      return client ? hubUsageRead(client, hireId, epoch, since) : Promise.resolve(null);
    },
    sendHireEdit: (hireId, fields) => {
      const client = hub();
      if (!client) return false;
      try {
        client.sendEdit({ op: 'update', kind: 'hire', objectId: hireId, hireId, epoch: null, fields });
        notify();
        return true;
      } catch (err) {
        log.warn('[Crew] could not queue a hire edit', err);
        return false;
      }
    },
    changeAccount: (hireId, accountId) => {
      const runtime = crewRuntime();
      const account = getAllAccounts().find((a) => a.id === accountId);
      if (!runtime || !account) return { ok: false, error: "Crew isn't running on this machine." };
      const outcome = runtime.changer.change(hireId, account);
      if ('refused' in outcome) return { ok: false, error: ACCOUNT_REFUSALS[outcome.refused] };
      notify();
      return { ok: true };
    },
    cards: hubCards,
    openCard: openHubCard,
    interruptedRuns: interruptedRunsHere,
    decideInterrupted: (jobId, resume) => {
      try {
        const runtime = crewRuntime();
        if (!runtime && !resume) return false;
        const decided = decideInterrupted(getDatabase(), jobId, resume, (id, text) => runtime?.reply(id, text) ?? false);
        if (decided && resume) runtime?.loop.tick().catch((err) => log.warn('[Crew] could not start a resumed run', err));
        return decided;
      } catch (err) {
        log.warn('[Crew] could not decide an interrupted run', err);
        return false;
      }
    },
    letGo: letGoHire,
    hireAccounts: hireAccountsHere,
    createHire: async (input) => {
      const result = await hireFromHere(input);
      notify();
      return result;
    },
    beginLink: async (): Promise<CrewLinkView> => {
      try {
        link = newLinkFlow();
      } catch (err) {
        log.warn('[Crew] no machine key for linking', err);
        return KEYCHAIN_NEEDED;
      }
      return linkViewFrom(await link.begin());
    },
    officeEmployees: () => {
      const dataDir = findOfficeData(app.getPath('appData'));
      return dataDir ? officeEmployees(dataDir) : null;
    },
    makeHome: async (hireId) => {
      const client = hub();
      if (!client) return { ok: false, error: "Crew isn't running on this machine." };
      const result = await makeHomeHere(crewHomeDeps(client, new CrewSignIn(getDatabase(), safeStorage)), hireId);
      notify();
      return result;
    },
    unlink: () => {
      const client = hub();
      if (!client) return { ok: false, error: "Crew isn't running on this machine." };
      return unlinkHere(crewHomeDeps(client, new CrewSignIn(getDatabase(), safeStorage)));
    },
    importFromOffice: (hireId, handle) => importOfficeHere(hireId, handle).finally(notify),
    pinSkillBundle: (hireId, bundleId) => pinSkillBundle(hireId, bundleId).finally(notify),
    createRoutine: (hireId, input) => routineForPanel({ op: 'create', hireId, input }).finally(notify),
    updateRoutine: (hireId, routineId, input) => routineForPanel({ op: 'update', hireId, routineId, input }).finally(notify),
    deleteRoutine: (hireId, routineId) => routineForPanel({ op: 'delete', hireId, routineId }).finally(notify),
    products: () => hub()?.products() ?? null,
    jobDescriptions: () => hub()?.has('job-description') ?? false,
    people: readPeople,
    writePerson,
    renameHire: (hireId, name) => renameHire(hireId, name).finally(notify),
    describeHire: (hireId, text) => describeHire(hireId, text).finally(notify),
    titleHire: (hireId, title) => titleHire(hireId, title).finally(notify),
    allowBodhiApi: (hireId, on) => allowBodhiApi(hireId, on).finally(notify),
    setRoleText: (hireId, text) => setRoleText(hireId, text).finally(notify),
    skillFiles: skillFilesHere,
    saveSkillFiles: (hireId, files) => saveSkillFiles(hireId, files).finally(notify),
    settings: () => settingsHere(hub()),
    editSetting: (scope, key, value) => editSettingHere(scope, key, value).finally(notify),
    githubAuth: () => githubAuthHere(hub()),
    authorizeGithub: () => authorizeGithubHere(hub()),
    rehire: (hireId) => rehireHire(hireId).finally(notify),
    defaultTimezone: (hireId) => hireTimeZone(cachedHire(getDatabase(), hireId)),
    confirmLinkOwner: (isMe) => {
      const confirmed = link?.confirmOwner(isMe) ?? false;
      link = null;
      notify();
      return confirmed;
    },
    now: Date.now,
  });
  const synced = (hireId: unknown): hireId is string =>
    isUuidV4(hireId) && !!getDatabase().prepare(`SELECT 1 FROM crew_hire_cache WHERE hire_id = ? AND rev > 0`).get(hireId);
  registerCrewChatIpc(handle, hub, synced);
  hub();
}
