/**
 * Crew in the main process: the Hub connection plus the runtime around it.
 * Crew is shown to everyone; with no Hub reachable it reads as unavailable.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, Notification, safeStorage, shell } from 'electron';
import log from 'electron-log';
import { resolveAccountIdentity } from '../account-identity';
import { getDatabase } from '../database';
import { getAllAccounts } from '../repositories/accounts';
import { getCrewAccountCap, getPreference } from '../repositories/preferences';
import { claudePath, ghPath } from '../run-engine/machine-config';
import { getUsage, setUsage } from '../usage-store';
import { CrewSignIn, type Reminder } from './crew-token';
import { startCrewRuntime, type CrewRuntime } from './crew-runtime';
import { hostGit } from './gateway/git-exec';
import { wslGit } from './gateway/wsl-git';
import { GithubGateway, runGh, WINDOWS_PUSH_MESSAGE, type GatewayRun } from './gateway/github-gateway';
import { productBoards } from './product-boards';
import { branchPrefixFor, buildHandbookFor, handbookFor, knowledgeProducts, pinnedSkills, restoreSkills } from './handbook';
import { KnowledgeCache, type KnowledgeSnapshot } from './knowledge';
import { readCheckLog } from './gateway/check-log';
import { markClonesWritten, markTainted } from './taint';
import { BODHI_API_TAINT, hireUsesBodhiApi } from './run/bodhi-api';
import { inScope } from './gateway/argv';
import type { CheckLogAnswer, CheckLogAsk, WorkJob } from './tools/work-tools';
import { Holds, hireTimeZone } from './holds';
import { MACHINE_ID_PREF, type HubClient } from './hub-client';
import { getCrewHub, setCrewHubReplaced, setCrewInterrupt, startCrewHub, stopCrewHub } from './hub-service';
import type { RefusedFrame, TokenFrame } from './protocol';
import { githubTrust } from './github-trust';
import { roleLevel } from './protocol-parse';
import { hoursLookup, speakerFor } from './people';
import type { CrewJob, Prepared } from './run/loop';
import { sweepLetGo } from './let-go';
import { cachedHire, type HomeDeps } from './home';
import { signedInHere } from './hire';
import { McpHost, hostSocketPath } from './mcp/host';
import { githubReads } from './run/github-reads';
import { autonomyTokens, type AutonomyTokens } from './run/autonomy-token';
import { hireRunsHere, type TurnHub } from './run/owner-turn';
import { resolveAccountRef } from './account-ref';
import { HireDayUsage } from './run/hire-usage';
import { hireAccountRef, prepareRun, type PrepareDeps } from './run/prepare';
import { macProvision, type Provision } from './crew-provision';
import { PluginUnavailable } from './run/plugin-copy';
import { wslScreenshotter } from './tools/screenshot';
import { sendFileAccess } from './run/sandbox-settings';
import { absoluteBin } from './run/claude-bin';
import { buildPaths, hirePaths, sweepBuildDirs } from './run/scope';
import { listDir } from './list-dir';
import { httpsTransport } from './tools/web-fetch';
import { ghCommand, RunServiceManager, runGit, ServicesNotReady } from './run/services';
import { crewShimDir } from '../gh-bin';
import { reapLeftoverRuns, systemReap } from './run/reap';
import { socketRoot, sweepRunDirs } from './run/sockets';
import { RunSlots } from './run/slots';
import { crewTools } from './tools/server';
import { routineHere } from './hub-edit';
import { writeAudit } from './audit';
import { createWindowsCrew, realWslExec, type WindowsCrew } from './wsl-runtime';
import { windowsSetupDeps } from './wsl-main';
import { takeLeftoverRuns, type LeftoverRun } from './wsl-reap';

let runtime: CrewRuntime | null = null;
let runtimeHub: HubClient | null = null;
let knowledgeCache: KnowledgeCache | null = null;

/** The hire's own products' snapshots, each re-read from the Hub only when its check is due. */
function hireKnowledge(job: CrewJob): Promise<KnowledgeSnapshot[]> {
  knowledgeCache ??= new KnowledgeCache(path.join(app.getPath('userData'), 'crew-knowledge'));
  const cache = knowledgeCache;
  const read = (product: string, after?: string) => runtimeHub?.knowledgeRead(job.hireId, job.epoch, product, after) ?? Promise.resolve(null);
  return cache.current(knowledgeProducts(getDatabase(), job.hireId), read);
}

const directoryOf = (hub: HubClient | null) => ({ people: hub?.directory() ?? null, ownerName: hub?.owner()?.name ?? null });
let host: McpHost | null = null;
let gateway: GithubGateway | null = null;
let services: RunServiceManager | null = null;
let detachHub: (() => void) | null = null;
let provision: Provision | null = null;
let windowsCrew: WindowsCrew | null = null;
let leftoverWslRuns: LeftoverRun[] = [];
const holds = new Holds();
const slots = new RunSlots();

function tellOwnerHere(text: string): void {
  try {
    new Notification({ title: 'Bodhi Crew', body: text }).show();
  } catch (err) {
    log.warn('[Crew] could not tell the owner', err);
  }
}

export function crewHomeDeps(hub: HubClient, signIn: CrewSignIn): HomeDeps {
  return {
    db: getDatabase(),
    machineId: () => getPreference(MACHINE_ID_PREF),
    online: () => hub.getStatus() === 'online',
    resolve: (ref) => resolveAccountRef(ref, getAllAccounts()),
    signedIn: signedInHere(signIn, process.platform === 'win32', crewWindowsLoggedIn, (account) => resolveAccountIdentity(account.configDir).loggedIn),
    raiseMove: (hireId, payload) => hub.sendMoveCard(hireId, payload),
    sendUnlink: (machineId) => hub.sendUnlink(machineId),
    tellOwner: tellOwnerHere,
  };
}

function reminderText(reminder: Reminder, label: string): string {
  const when = new Date(reminder.endsAt).toLocaleString();
  return reminder.mode === 'token' ? `${label}'s Crew sign-in ends ${when}. Set up the token again before then.` : `${label}'s Crew sign-in ends ${when}. Sign in again for Crew before then.`;
}

/** In dev the sources under the app; packaged, the unpacked build and the extra resources. */
export function crewResourcePaths(): { relayScript: string; shimDir: string } {
  const relayScript = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'scripts', 'crew-mcp.js') : path.join(app.getAppPath(), 'scripts', 'crew-mcp.js');
  return { relayScript, shimDir: crewShimDir() };
}

/** A Hub refusal reaches the gateway with its reason, which decides whether it is the taint refusal. */
export function forwardRefused(gw: Pick<GithubGateway, 'onRefused'>, frame: RefusedFrame): void {
  gw.onRefused(frame.id, frame.why);
}

const crewAgentDir = (): string => (app.isPackaged ? path.join(process.resourcesPath, 'crew-agent') : path.join(app.getAppPath(), 'resources', 'crew-agent'));

/** Plugin repair on every platform; the runtime and screenshots it builds are the Mac's, as BodhiCrew carries its own. */
export function crewProvision(): Provision {
  provision ??= macProvision({
    userData: app.getPath('userData'),
    resourcesDir: crewAgentDir(),
    configDirs: () => getAllAccounts().map((a) => a.configDir),
    git: runGit(process.env.PATH, [crewResourcePaths().shimDir, os.homedir()]),
    ownerToken: async ({ job, threadKey }) =>
      (await gateway?.tokenFor({ jobId: job.id, hireId: job.hireId, threadKey, requestedBy: job.requestedBy, repos: [], ...(job.kind === 'build' ? { buildId: job.id } : {}), token: '' })) ?? null,
    log: (line) => log.info(line),
    setupFailed: (what, reason) => reportSetupFailure(null, what, reason),
  });
  return provision;
}

/** A tool runs go without, or setup that failed in the background: logged, audited here and sent to the Hub. */
function reportSetupFailure(hireId: string | null, what: string, reason: string): void {
  log.warn(`[Crew] setup: ${what}: ${reason}`);
  writeAudit(getDatabase(), hireId, 'crew-setup-failed', { what, reason });
  runtimeHub?.sendAudit('crew-setup-failed', { what, reason }, hireId ?? undefined);
}

/** The gateway's job-free owner token request, sent on whichever Hub is live. */
export function hireTokenRequester(hub: () => Pick<HubClient, 'sendHireOwnerTokenRequest'> | null): NonNullable<ConstructorParameters<typeof GithubGateway>[0]['requestHireOwnerToken']> {
  return (hireId, epoch, id, requestedBy) => hub()?.sendHireOwnerTokenRequest(hireId, epoch, id, requestedBy) ?? false;
}

/** The gateway's owner token request, sent on whichever Hub is live. A Hub refuses an owner token asked for as tainted. */
export function tokenRequester(hub: () => Pick<HubClient, 'sendOwnerTokenRequest'> | null): ConstructorParameters<typeof GithubGateway>[0]['requestOwnerToken'] {
  return (jobId, id, requestedBy, buildId) => hub()?.sendOwnerTokenRequest(jobId, id, requestedBy, false, buildId) ?? false;
}

function hireRepos(hireId: string): string[] {
  const row = getDatabase().prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    const repos = (JSON.parse(row?.data ?? '{}') as { repos?: unknown }).repos;
    return Array.isArray(repos) ? repos.filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase()) : [];
  } catch {
    return [];
  }
}

export type HireGithub = Required<Pick<GatewayRun, 'products' | 'access' | 'roleWrites' | 'branchPrefix' | 'boards'>>;

/** What a hire's role may do on GitHub, the products it covers and its branch prefix, from the cached hire and role. */
export function hireGithub(hireId: string): HireGithub {
  const db = getDatabase();
  const parse = (raw: string | undefined): Record<string, unknown> => {
    try {
      return JSON.parse(raw ?? '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const hire = parse((db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined)?.data);
  const roleId = typeof hire.roleId === 'string' ? hire.roleId : '';
  const role = parse((db.prepare(`SELECT data FROM crew_role_cache WHERE role_id = ?`).get(roleId) as { data: string } | undefined)?.data);
  const products = Array.isArray(hire.products) ? hire.products.filter((p): p is string => typeof p === 'string') : [];
  const boards = productBoards(products, runtimeHub?.products() ?? null);
  return {
    products,
    boards: boards.map((b) => b.board),
    access: roleLevel(role.githubAccess),
    roleWrites: { deploys: role.deploys === true },
    branchPrefix: branchPrefixFor(db, hireId),
  };
}

/** Tokens for machine-side polling, asked for under the hire's epoch while it is at home here. */
export function autonomyToken(db: ReturnType<typeof getDatabase>, hub: TurnHub & Pick<HubClient, 'requestBoard'>, machineId: () => string | null, gw: () => Pick<GithubGateway, 'hireGrant'> | null): AutonomyTokens {
  return autonomyTokens({
    db,
    epoch: (hireId) => hireRunsHere(db, hub, machineId(), hireId),
    grant: async (hireId, epoch, requestedBy) => (await gw()?.hireGrant(hireId, epoch, requestedBy)) ?? null,
    requestBoard: (hireId, epoch, requestedBy, request) => hub.requestBoard({ hireId, epoch }, requestedBy, false, request),
  });
}

function gatewayRunGh(): ReturnType<typeof runGh> {
  return (args, env, input, hireId) => {
    const gh = ghCommand(ghPath(), process.env.PATH, crewResourcePaths().shimDir, process.platform);
    return runGh(gh.bin, gh.path)(args, env, input, hireId);
  };
}

function ensureServices(): RunServiceManager {
  const db = getDatabase();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  host ??= new McpHost(db, hostSocketPath(app.getPath('userData')));
  gateway ??= new GithubGateway({
    db,
    requestOwnerToken: tokenRequester(() => runtimeHub),
    requestHireOwnerToken: hireTokenRequester(() => runtimeHub),
    run: gatewayRunGh(),
    git: process.platform === 'win32' ? wslGit(realWslExec()) : hostGit(app.getPath('userData'), runGit(process.env.PATH, [crewResourcePaths().shimDir, os.homedir()])),
    pushOff: process.platform === 'win32' ? WINDOWS_PUSH_MESSAGE : undefined,
    sendAudit: (event, detail, hireId) => {
      runtimeHub?.sendAudit(event, detail, hireId);
    },
  });
  const gw = gateway;
  services ??= new RunServiceManager({
    host,
    broker: () => runtime?.broker ?? null,
    tools: (job, threadKey) => crewTools(crewToolDeps(db), job, threadKey),
    gateway: gw,
    repos: hireRepos,
    github: hireGithub,
    buildClones: (hireId, buildId) => buildPaths(hirePaths(app.getPath('userData'), hireId), buildId).repos,
    buildRepo: (buildId) => (db.prepare(`SELECT repo FROM crew_build WHERE id = ?`).get(buildId) as { repo: string } | undefined)?.repo ?? null,
    drop: (hireId) => hirePaths(app.getPath('userData'), hireId).drop,
    uid,
    execPath: process.execPath,
    ...crewResourcePaths(),
    realGit: runGit(process.env.PATH, [crewResourcePaths().shimDir, os.homedir()]),
    bodhiApi: {
      allowed: (hireId) => process.platform !== 'win32' && hireUsesBodhiApi(db, hireId),
      used: (job, threadKey) => {
        markTainted(db, job.hireId, threadKey, BODHI_API_TAINT);
        markClonesWritten(db, job.hireId, threadKey);
      },
    },
  });
  return services;
}

function crewToolDeps(db: ReturnType<typeof getDatabase>): Parameters<typeof crewTools>[0] {
  return {
    db,
    raiseCard: (jobId, raise) => runtimeHub?.sendCard(jobId, raise) ?? false,
    sendMessage: (jobId, send) => runtimeHub?.sendMessage(jobId, send) ?? false,
    sendAnswer: (id) => runtimeHub?.sendAnswer(id) ?? Promise.resolve({ state: 'pending' }),
    hireSend: () => runtimeHub?.hireSend() ?? false,
    writeNote: (jobId, write) => runtimeHub?.sendNoteWrite(jobId, write) ?? false,
    sendFile: (jobId, file) => runtimeHub?.sendFile(jobId, file) ?? Promise.resolve({ state: 'not-queued' }),
    fileAccess: (job) => {
      if (process.platform === 'win32') return null;
      const ref = hireAccountRef(db, job.hireId);
      const account = ref ? resolveAccountRef(ref, getAllAccounts()) : null;
      if (!account) return null;
      const userData = app.getPath('userData');
      return sendFileAccess({
        paths: hirePaths(userData, job.hireId),
        scope: job.scope,
        configDir: account.configDir,
        accountDirs: getAllAccounts().map((a) => a.configDir),
        userData,
        userDataEntries: listDir(userData),
        crewEntries: listDir(path.join(userData, 'crew')),
        home: os.homedir(),
        sockets: [],
        socketRoot: '',
        allowedDomains: [],
      });
    },
    fetchTransport: httpsTransport,
    screenshot: process.platform === 'win32' ? wslScreenshotter(realWslExec()) : crewProvision().screenshot,
    editRoutine: routineHere,
    has: (feature) => runtimeHub?.has(feature) ?? false,
    hireGithub: (hireId) => ({ ...hireGithub(hireId), repos: hireRepos(hireId) }),
    readCheckLog: (job, threadKey, ask) => checkLogFor(db, job, threadKey, ask),
  };
}

/** A workflow log is written by the code it ran: outside content when the repo is, or when that code came from a fork. */
function logTaint(repo: string, answer: Extract<CheckLogAnswer, { ok: true }>): string | null {
  if (!githubTrust.isClean(repo)) return 'outside-repo';
  if (answer.jobs.length === 0) return null;
  const head = answer.head ?? null;
  return head !== null && (head === repo.toLowerCase() || githubTrust.isClean(head)) ? null : 'fork-run';
}

function buildRepos(db: ReturnType<typeof getDatabase>, buildId: string): string[] {
  const row = db.prepare(`SELECT repo FROM crew_build WHERE id = ?`).get(buildId) as { repo: string } | undefined;
  return row ? [row.repo.toLowerCase()] : [];
}

/** read_check_log in the main process: the run's scope is checked here, and the Hub checks it again at mint. */
export async function checkLogFor(
  db: ReturnType<typeof getDatabase>,
  job: WorkJob,
  threadKey: string,
  ask: CheckLogAsk,
  gw: Pick<GithubGateway, 'logsToken'> | null = gateway,
  fetchLog: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): Promise<CheckLogAnswer> {
  if (!gw) return { ok: false, reason: 'GitHub is not set up on this machine yet.' };
  const row = db.prepare(`SELECT requested_by, kind FROM crew_job WHERE id = ?`).get(job.id) as { requested_by: string; kind: string } | undefined;
  const build = row?.kind === 'build';
  const github = { ...hireGithub(job.hireId), ...(build ? { products: [] } : {}) };
  const repos = build ? buildRepos(db, job.id) : hireRepos(job.hireId);
  if (!inScope({ repos, open: github.products.length > 0 }, ask.repo)) return { ok: false, reason: `${ask.repo} is not one of your repos.` };
  const run: GatewayRun = { jobId: job.id, hireId: job.hireId, threadKey, requestedBy: row?.requested_by ?? '', repos, ...github, token: '' };
  let token: string | null = null;
  const logsToken = async (repo: string) => {
    const t = await gw.logsToken(run, repo);
    if (typeof t === 'string') token = t;
    return t;
  };
  const answer = await readCheckLog({ logsToken, fetch: fetchLog }, ask);
  if (!answer.ok) return answer;
  const why = token === null ? 'check-failed' : logTaint(ask.repo, answer);
  if (why !== null) markTainted(db, job.hireId, threadKey, `github:${why}`);
  return answer;
}

/** A Windows run's plugin copies, prepared from the hire's Windows-side account into a staging folder. */
async function stageWslPlugins(job: CrewJob, threadKey: string, accountId: string): Promise<{ bodhi: string; docs: string }> {
  const account = getAllAccounts().find((a) => a.id === accountId);
  if (!account) throw new PluginUnavailable(`no Claude account ${accountId} on this PC`);
  const stage = path.join(app.getPath('userData'), 'crew-stage', job.hireId);
  const staged = { bodhi: path.join(stage, 'plugin'), docs: path.join(stage, 'plugin-docs') };
  await crewProvision().buildPlugin(account.configDir, staged.bodhi, { job, threadKey });
  await crewProvision().docsPlugin(account.configDir, staged.docs);
  return staged;
}

/** On Windows every run is prepared inside BodhiCrew; nothing is built off Windows. */
function ensureWindowsCrew(signIn: CrewSignIn): WindowsCrew | null {
  if (process.platform !== 'win32') return null;
  if (windowsCrew) return windowsCrew;
  ensureServices();
  const db = getDatabase();
  const res = crewResourcePaths();
  const dir = crewAgentDir();
  windowsCrew = createWindowsCrew({
    db,
    signIn,
    accounts: getAllAccounts,
    host: host as McpHost,
    gateway: gateway as GithubGateway,
    broker: () => runtime?.broker ?? null,
    tools: (job, threadKey) => crewTools(crewToolDeps(db), job, threadKey),
    repos: hireRepos,
    github: hireGithub,
    onLost: (hireId) => runtime?.interrupt(hireId, { builds: true }),
    handbook: (hireId, knowledge) => handbookFor(db, hireId, runtimeHub?.products() ?? null, (f) => runtimeHub?.has(f) ?? false, process.platform, knowledge, directoryOf(runtimeHub)),
    knowledge: hireKnowledge,
    skills: (hireId) => pinnedSkills(db, hireId),
    stagePlugins: (job, threadKey, accountId) => stageWslPlugins(job, threadKey, accountId),
    timeZone: (hireId) => hireTimeZone(cachedHire(db, hireId)),
    speaker: (job) => speakerFor(job, runtimeHub?.directory() ?? null, cachedHire(db, job.hireId)?.ownerId ?? null),
    audit: (event, detail) => writeAudit(db, null, event, detail),
    openExternal: (url) => void shell.openExternal(url),
    belongsTo: (accountId, _token, accountUuid) => {
      const known = getAllAccounts().find((a) => a.id === accountId);
      const windowsUuid = known ? resolveAccountIdentity(known.configDir).accountUuid : null;
      return known !== undefined && accountUuid !== null && accountUuid === windowsUuid;
    },
    resources: { dir, relayScript: res.relayScript, shimDir: res.shimDir },
    recordsFile: path.join(app.getPath('userData'), 'crew', 'wsl-tmp.json'),
    leftoverRuns: () => leftoverWslRuns.splice(0),
    ...windowsSetupDeps(async () => {
      await runtime?.loop.tick();
    }),
  });
  return windowsCrew;
}

const runnable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
const runClaude = (): string => absoluteBin(claudePath(), process.env.PATH, os.homedir(), runnable);

const realDir = (file: string): string => {
  try {
    return path.dirname(fs.realpathSync(file));
  } catch {
    return path.dirname(file);
  }
};

function reopenedForRuns(): string[] {
  const exec = process.execPath;
  const bundle = exec.includes('.app/') ? exec.slice(0, exec.indexOf('.app/') + 4) : path.dirname(exec);
  return [bundle, app.getAppPath(), crewResourcePaths().shimDir, realDir(runClaude())];
}

export function crewPrepareDeps(signIn: CrewSignIn): PrepareDeps {
  const userData = app.getPath('userData');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const mac = process.platform === 'win32' ? null : crewProvision();
  return {
    windows: ensureWindowsCrew(signIn)?.windows,
    db: getDatabase(),
    signIn,
    accounts: getAllAccounts,
    loggedIn: (dir) => resolveAccountIdentity(dir).loggedIn,
    userData,
    home: os.homedir(),
    claudePath: runClaude(),
    env: process.env,
    timeZone: (hireId) => hireTimeZone(cachedHire(getDatabase(), hireId)),
    speaker: (job) => speakerFor(job, runtimeHub?.directory() ?? null, cachedHire(getDatabase(), job.hireId)?.ownerId ?? null),
    handbook: (hireId, knowledge) => handbookFor(getDatabase(), hireId, runtimeHub?.products() ?? null, (f) => runtimeHub?.has(f) ?? false, process.platform, knowledge, directoryOf(runtimeHub)),
    knowledge: hireKnowledge,
    buildHandbook: (hireId, buildId) => buildHandbookFor(getDatabase(), hireId, buildId),
    buildPlugin: mac ? (configDir, dest, run) => mac.buildPlugin(configDir, dest, run) : undefined,
    docsPlugin: mac ? (configDir, dest) => mac.docsPlugin(configDir, dest) : undefined,
    runtime: mac ? () => mac.runtime() : undefined,
    setupBroken: () => mac?.pinsError ?? null,
    setupFailed: (hireId, what, reason) => reportSetupFailure(hireId, what, reason),
    restoreSkills: (paths, hireId) => restoreSkills(paths, pinnedSkills(getDatabase(), hireId)),
    holds,
    usage: getUsage,
    accountCap: getCrewAccountCap,
    hireUsage: new HireDayUsage(getDatabase(), async (hireId, epoch, since) => {
      const frame = await runtimeHub?.usageRead(hireId, epoch, since);
      return frame ? frame.inputTokens + frame.cacheCreationTokens + frame.outputTokens : null;
    }),
    services: async (job, threadKey, runId) => {
      const manager = ensureServices();
      if (!(await host?.ready())) throw new ServicesNotReady('the Crew MCP host is not listening');
      return manager.start(job, threadKey, runId);
    },
    sandbox: () => ({
      accountDirs: getAllAccounts().map((a) => a.configDir),
      userDataEntries: listDir(userData),
      crewEntries: listDir(path.join(userData, 'crew')),
      sockets: [],
      socketRoot: `/tmp/cr-${uid}`,
      allowedDomains: [],
      reopen: reopenedForRuns(),
      listDir,
    }),
  };
}


function attach(hub: HubClient): CrewRuntime {
  runtime?.stop();
  detachHub?.();
  const db = getDatabase();
  const signIn = new CrewSignIn(db, safeStorage);
  const prepareDeps = crewPrepareDeps(signIn);
  prepareDeps.runtime?.();
  runtimeHub = hub;
  runtime = startCrewRuntime({
    db,
    hub,
    signIn,
    holds,
    slots,
    settled: () => {
      runtime?.loop.tick().catch((err) => log.warn('[Crew] could not pick up the next job', err));
    },
    accounts: getAllAccounts,
    prepare: (job: CrewJob, threadKey: string, runId: string): Promise<Prepared> =>
      prepareRun(prepareDeps, job, threadKey, runId),
    runEnded: (jobId) => {
      services?.end(jobId);
      windowsCrew?.end(jobId);
    },
    usage: { get: getUsage, set: setUsage },
    loggedIn: (account) => resolveAccountIdentity(account.configDir).loggedIn,
    remind: (reminder, account) => {
      try {
        new Notification({ title: 'Bodhi Crew', body: reminderText(reminder, account.label) }).show();
      } catch (err) {
        log.warn('[Crew] could not show a sign-in reminder', err);
      }
    },
    schedule: {
      hub,
      machineId: () => getPreference(MACHINE_ID_PREF),
      tellOwner: tellOwnerHere,
      directory: hoursLookup(() => hub.directory()),
    },
    home: crewHomeDeps(hub, signIn),
    autonomy: {
      reads: githubReads(),
      tokens: autonomyToken(db, hub, () => getPreference(MACHINE_ID_PREF), () => {
        ensureServices();
        return gateway;
      }),
      has: (feature) => hub.has(feature),
      catalog: () => hub.products(),
      hireGithub: (hireId) => ({ ...hireGithub(hireId), repos: hireRepos(hireId) }),
    },
    buildDirs: {
      remove: (hireId, buildId) => fs.rmSync(buildPaths(hirePaths(app.getPath('userData'), hireId), buildId).dir, { recursive: true, force: true }),
      sweep: (live) => {
        sweepBuildDirs(path.join(app.getPath('userData'), 'crew'), live);
      },
    },
  });
  const onToken = (frame: TokenFrame) => gateway?.onToken(frame);
  const onRefused = (frame: RefusedFrame) => gateway && forwardRefused(gateway, frame);
  hub.on('token', onToken);
  hub.on('refused', onRefused);
  detachHub = () => {
    hub.off('token', onToken);
    hub.off('refused', onRefused);
  };
  return runtime;
}

export function startCrew(): CrewRuntime {
  sweepLetGo(app.getPath('userData'), Date.now());
  try {
    if (process.platform === 'win32') {
      leftoverWslRuns = takeLeftoverRuns(getDatabase());
    } else {
      reapLeftoverRuns(getDatabase(), systemReap);
      sweepRunDirs(socketRoot(process.getuid?.() ?? 0), process.getuid?.() ?? 0).catch((err) => log.error('[Crew] could not sweep leftover run folders', err));
    }
  } catch (err) {
    log.error('[Crew] could not end leftover runs', err);
  }
  setCrewHubReplaced((hub) => attach(hub));
  setCrewInterrupt((hireId) => runtime?.interrupt(hireId, { builds: true }));
  const hub = startCrewHub();
  return runtime && runtimeHub === hub ? runtime : attach(hub);
}

/** Sign in for Crew on Windows; null off Windows or before Crew has started. */
export function crewWindowsSignIn(): WindowsCrew['signIn'] | null {
  return windowsCrew?.signIn ?? null;
}

/** Whether an account is signed in inside BodhiCrew; null off Windows or before Crew has started. */
export function crewWindowsLoggedIn(): WindowsCrew['loggedIn'] | null {
  return windowsCrew?.loggedIn ?? null;
}

/** The account an account's login inside BodhiCrew recorded; null off Windows or before Crew has started. */
export function crewWindowsIdentity(): WindowsCrew['identity'] | null {
  return windowsCrew?.identity ?? null;
}

/** The Windows setup screen's service; null off Windows or before Crew has started. */
export function crewWindowsSetup(): WindowsCrew['setup'] | null {
  return windowsCrew?.setup ?? null;
}

/** After Repair: the full check again, interop included, then held runs try again. */
export async function crewWindowsRepaired(): Promise<void> {
  await windowsCrew?.afterRepair();
  if (runtime) void runtime.loop.tick();
}

export function stopCrew(): void {
  setCrewHubReplaced(null);
  runtime?.quit();
  detachHub?.();
  detachHub = null;
  services?.endAll();
  windowsCrew?.endAll();
  windowsCrew = null;
  gateway?.stop();
  host?.close();
  services = null;
  gateway = null;
  host = null;
  runtime = null;
  runtimeHub = null;
  setCrewInterrupt(null);
  stopCrewHub();
}

/** A fresh login for the account: its auth-failure hold lifts and held runs try again. */
export function crewRecordSignIn(accountId: string, now = Date.now()): void {
  new CrewSignIn(getDatabase(), safeStorage).recordSignIn(accountId, now);
  if (runtime) void runtime.loop.tick();
}

export function crewRuntime(): CrewRuntime | null {
  return getCrewHub() ? runtime : null;
}
