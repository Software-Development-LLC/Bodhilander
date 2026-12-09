/**
 * Everything a run needs before it starts: the hire's account resolved
 * directly, the sign-in checked, the steering paths regenerated, the settings
 * written, and the session chosen. Any failure here means the run does not start.
 */
import * as fs from 'fs';
import * as path from 'path';
import type Database from 'better-sqlite3';
import type { AccountUsage, ClaudeAccount } from '../../../shared/types';
import type { CrewAccountCap } from '../../repositories/preferences';
import { resolveAccountRef, type ClaudeAccountRef } from '../account-ref';
import type { CrewSignIn } from '../crew-token';
import { holdState, type Holds } from '../holds';
import { SteeringUnavailable } from '../handbook';
import { KNOWLEDGE_DIR, writeKnowledge, type KnowledgeSnapshot } from '../knowledge';
import { writeAudit } from '../audit';
import { clearChatRules } from '../approve/rules';
import { consumeTaint, markTainted, sessionTainted } from '../taint';
import { runArgs, runEnv } from './env';
import type { CrewJob, Prepared } from './loop';
import { buildRunSettings, settingsForRun, type SandboxInput } from './sandbox-settings';
import { ServicesNotReady, type RunServices } from './services';
import { SocketRootError } from './sockets';
import { installedPluginsOff, PluginUnavailable } from './plugin-copy';
import { RuntimeUnavailable } from './runtime';
import { buildPaths, cwdFor, docsPluginDir, hirePaths, pluginDir, settingsPathFor, underTempDir, type BuildPaths, type HirePaths } from './scope';
import type { HireDayUsage } from './hire-usage';
import { freshReason, freshSessionInput, type Turn } from './sessions';
import { BODHI_API_DOMAIN, hireUsesBodhiApi } from './bodhi-api';
import { resumeInput } from './interrupted';
import { sweepSteering } from './steering-sweep';

export const HOLD_MISSING = 'held:missing';
export const HOLD_SIGNED_OUT = 'held:signed-out';
export const HOLD_SETUP = 'held:setup';

/** What the owner is told when a run is held for setup, by the failure that held it. */
export const SETUP_REASONS = {
  steering: "my skills for this role haven't synced to this machine yet",
  services: "the Crew tools host on this machine isn't running",
  repair: 'Crew setup on this machine needs repair',
  temp: 'my folder on this machine is inside a temporary folder',
  plugin: "the bodhi plugin isn't installed for my Claude account on this machine, and Crew couldn't install it",
  docs: "the document skills aren't installed for my Claude account on this machine, and Crew couldn't install them",
  python: "Python 3 isn't installed on this machine, so I can't make documents. Install it (for example with Homebrew) and I'll set the rest up myself",
  runtime: "Crew couldn't set up Python and Chromium on this machine",
} as const;

/** A setup hold for a known failure, or null when the error is not one setup can clear. */
export function setupHold(err: unknown): { hold: string; reason: string; detail: string } | null {
  let reason: string | null = null;
  if (err instanceof SteeringUnavailable) reason = SETUP_REASONS.steering;
  else if (err instanceof ServicesNotReady) reason = SETUP_REASONS.services;
  else if (err instanceof SocketRootError) reason = SETUP_REASONS.repair;
  else if (err instanceof PluginUnavailable) reason = err.plugin === 'docs' ? SETUP_REASONS.docs : SETUP_REASONS.plugin;
  else if (err instanceof RuntimeUnavailable) reason = err.kind === 'python' ? SETUP_REASONS.python : SETUP_REASONS.runtime;
  return reason ? { hold: HOLD_SETUP, reason, detail: (err as Error).message } : null;
}

export interface PrepareDeps {
  db: Database.Database;
  signIn: CrewSignIn;
  accounts(): ClaudeAccount[];
  loggedIn(configDir: string): boolean | undefined;
  userData: string;
  home: string;
  claudePath: string;
  env: Record<string, string | undefined>;
  timeZone(hireId: string): string | null;
  /** Who wrote a message job, as a line above its text; null leaves the text alone. */
  speaker?(job: CrewJob): string | null;
  /** The role's handbook for CLAUDE.md; throws SteeringUnavailable when the role has not synced. */
  handbook(hireId: string, knowledge?: KnowledgeSnapshot[]): string;
  /** The hire's product snapshots for this run, refreshed from the Hub when due; never throws. */
  knowledge?(job: CrewJob): Promise<KnowledgeSnapshot[]>;
  /** A build run's CLAUDE.md; throws SteeringUnavailable when it cannot be written. */
  buildHandbook?(hireId: string, buildId: string): string;
  /** Repairs the account's bodhi plugin when it must, then copies it to `dest`; throws PluginUnavailable when it cannot. */
  buildPlugin?(configDir: string, dest: string, run?: { job: CrewJob; threadKey: string }): void | Promise<void>;
  /** The same for the document skills; absent, runs go without them. */
  docsPlugin?(configDir: string, dest: string): void | Promise<void>;
  /** The Python and Chromium runtime when it is ready, else null while it is built in the background. Absent, runs go without it. */
  runtime?(): { root: string; bin: string } | null;
  /** Why this machine's Crew setup is broken past what a run can go without, or null. */
  setupBroken?(): string | null;
  /** A tool a run goes without, for the audit trail. */
  setupFailed?(hireId: string, what: string, reason: string): void;
  holds: Holds;
  usage(accountId: string): AccountUsage | null;
  accountCap(accountId: string): CrewAccountCap;
  hireUsage: HireDayUsage;
  /** Writes the hire's pinned bundle into skills/; throws SteeringUnavailable when it cannot be pinned. */
  restoreSkills?(paths: HirePaths, hireId: string): void;
  /** The run's MCP servers, gateway sockets and shim env; throws when they cannot be set up. */
  services(job: CrewJob, threadKey: string, runId: string): Promise<RunServices>;
  sandbox(paths: HirePaths, job: CrewJob, configDir: string): Omit<SandboxInput, 'paths' | 'scope' | 'configDir' | 'userData' | 'home'>;
  model?(hireId: string): string | undefined;
  now?(): number;
  underTemp?(dir: string): boolean;
  platform?: NodeJS.Platform;
  /** Windows runs happen only inside BodhiCrew: the setup gate, then the WSL2 preparation. */
  windows?: WindowsRuns;
}

export interface WindowsRuns {
  /** The hold while BodhiCrew's check fails; null once it passes. */
  gate(): Promise<string | null>;
  prepare?(job: CrewJob, threadKey: string, runId: string): Promise<Prepared>;
}

export function hireAccountRef(db: Database.Database, hireId: string): ClaudeAccountRef | null {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    const ref = (JSON.parse(row?.data ?? '{}') as { accountRef?: Partial<ClaudeAccountRef> }).accountRef;
    if (!ref || typeof ref.label !== 'string') return null;
    return { accountUuid: ref.accountUuid ?? null, email: ref.email ?? null, label: ref.label };
  } catch {
    return null;
  }
}

function hireDailyCap(db: Database.Database, hireId: string): number | null {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    const cap = (JSON.parse(row?.data ?? '{}') as { dailyTokenCap?: unknown }).dailyTokenCap;
    return typeof cap === 'number' && Number.isFinite(cap) && cap >= 0 ? cap : null;
  } catch {
    return null;
  }
}

/** Rate limit, the account's Crew cap, then the hire's own daily cap; the hire cap needs today's total only when it is set. */
async function usageHold(deps: PrepareDeps, job: CrewJob, accountId: string, now: number): Promise<string | null> {
  const dailyTokens = hireDailyCap(deps.db, job.hireId);
  const usedToday = dailyTokens === null ? 0 : await deps.hireUsage.usedToday(job.hireId, job.epoch, now, deps.timeZone(job.hireId));
  const cause = deps.holds.evaluate({
    accountId,
    signedIn: true,
    usage: deps.usage(accountId),
    cap: deps.accountCap(accountId),
    hireCap: { dailyTokens, usedToday },
    now,
  });
  return cause === null ? null : holdState(cause);
}

function lastTurns(db: Database.Database, hireId: string, threadKey: string): Turn[] {
  const rows = db
    .prepare(
      `SELECT j.text AS input, r.reply_text AS reply FROM crew_run r JOIN crew_job j ON j.id = r.job_id
       WHERE r.hire_id = ? AND r.thread_key = ? AND r.outcome = 'done'
         AND r.rowid > COALESCE((SELECT run_rowid FROM crew_taint_cutoff WHERE hire_id = ? AND thread_key = ?), 0)
       ORDER BY r.rowid DESC LIMIT 4`,
    )
    .all(hireId, threadKey, hireId, threadKey) as Turn[];
  return rows.reverse();
}

/** The cwd's steering paths come from the role and the bundle on every run, so nothing a run left there survives. */
export const HIRE_GITCONFIG = '[core]\n\texcludesFile = /dev/null\n\tattributesFile = /dev/null\n';

/** Commits a hire makes carry its own name, never the person whose machine ran them. */
export function hireGitconfig(db: Database.Database, hireId: string): string {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  let name = 'Crew hire';
  try {
    const raw = (JSON.parse(row?.data ?? '{}') as { name?: unknown }).name;
    if (typeof raw === 'string' && raw.trim() !== '') name = [...raw].filter((c) => c.charCodeAt(0) >= 0x20 && !'"\\<>'.includes(c)).join('').trim().slice(0, 80);
  } catch {
    // An unreadable cache keeps the generic name.
  }
  const id = hireId.replace(/[^A-Za-z0-9-]/g, '');
  return `${HIRE_GITCONFIG}[user]\n\tname = "${name} (Bodhi Crew)"\n\temail = ${id}@users.noreply.crew.gobodhi.com\n`;
}
const gitConfigPath = (paths: HirePaths): string => path.join(paths.git, 'gitconfig');

function regenerate(paths: HirePaths, cwd: string, readHandbook: () => string, gitconfig: string, restoreSkills?: (p: HirePaths) => void, extraDirs: string[] = [], knowledge?: KnowledgeSnapshot[]): void {
  const handbook = readHandbook();
  for (const dir of [paths.owner, paths.circle, paths.run, paths.ghConfig, paths.shell, paths.git, paths.repos, paths.mirrors, paths.drop, ...extraDirs]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(gitConfigPath(paths), gitconfig);
  sweepSteering(cwd);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), handbook);
  if (knowledge) writeKnowledge(path.join(cwd, KNOWLEDGE_DIR), knowledge);
  restoreSkills?.(paths);
}

/** A failed read leaves the run on its grounding text; product knowledge never holds a run. */
export async function runKnowledge(deps: Pick<PrepareDeps, 'knowledge'>, job: CrewJob): Promise<KnowledgeSnapshot[]> {
  try {
    return (await deps.knowledge?.(job)) ?? [];
  } catch {
    return [];
  }
}

/** The setup hold when the Hub's steering for the hire has not synced; any other failure throws. */
function steer(deps: PrepareDeps, hireId: string, paths: HirePaths, cwd: string, build: RunBuild | null, knowledge: KnowledgeSnapshot[]): Held | null {
  const restore = deps.restoreSkills;
  const handbook = build ? () => buildHandbookOf(deps, hireId, build.id) : () => deps.handbook(hireId, knowledge);
  try {
    regenerate(paths, cwd, handbook, hireGitconfig(deps.db, hireId), restore && ((p) => restore(p, hireId)), build ? [build.repos, build.cwd] : [], build ? undefined : knowledge);
    return null;
  } catch (err) {
    if (err instanceof SteeringUnavailable) return setupHold(err);
    throw err;
  }
}

/** What the run's CLAUDE.md says about a tool this machine cannot give it yet. */
export const UNAVAILABLE = {
  bodhi: '- The bodhi plugin is not installed on this machine, so its skills and commands are missing from this run.',
  docs: "- The document skills are not installed on this machine, so you can't make Word, Excel, PowerPoint or PDF files here. Say so if asked for one.",
  runtime: '- Documents and screenshots are not available on this machine yet: Crew is still setting up Python and Chromium. Say so if asked for one.',
} as const;

async function copyPlugin(work: () => void | Promise<void>): Promise<PluginUnavailable | null> {
  try {
    await work();
    return null;
  } catch (err) {
    if (err instanceof PluginUnavailable) return err;
    throw err;
  }
}

/** Fresh plugin copies, the account repaired first. A run goes without one it cannot get; a build is held without bodhi. */
async function copyPlugins(deps: PrepareDeps, paths: HirePaths, configDir: string, run: { job: CrewJob; threadKey: string }): Promise<{ dirs: string[]; missing: PluginUnavailable[] } | Held> {
  const { buildPlugin, docsPlugin } = deps;
  const bodhi = buildPlugin ? await copyPlugin(() => buildPlugin(configDir, pluginDir(paths), run)) : new PluginUnavailable('this machine cannot copy the bodhi plugin');
  if (bodhi && run.job.kind === 'build') return setupHold(bodhi) as Held;
  const docs = docsPlugin ? await copyPlugin(() => docsPlugin(configDir, docsPluginDir(paths))) : null;
  const dirs = [...(bodhi ? [] : [pluginDir(paths)]), ...(docsPlugin && !docs ? [docsPluginDir(paths)] : [])];
  return { dirs, missing: [bodhi, docs].filter((e): e is PluginUnavailable => e !== null) };
}

/** Tells the run, and the audit trail, which tools it goes without. */
function noteUnavailable(deps: PrepareDeps, hireId: string, cwd: string, missing: readonly PluginUnavailable[], runtimeMissing: boolean): void {
  for (const err of missing) deps.setupFailed?.(hireId, err.plugin === 'docs' ? 'docs' : 'plugin', err.message);
  const lines = [...missing.map((err) => UNAVAILABLE[err.plugin]), ...(runtimeMissing ? [UNAVAILABLE.runtime] : [])];
  if (lines.length > 0) fs.appendFileSync(path.join(cwd, 'CLAUDE.md'), `\n${lines.join('\n')}\n`);
}

function buildHandbookOf(deps: PrepareDeps, hireId: string, buildId: string): string {
  if (!deps.buildHandbook) throw new SteeringUnavailable('builds have no handbook on this machine');
  return deps.buildHandbook(hireId, buildId);
}

/** The tainted session is dropped with its mark, and no later fresh session carries a turn from before this point. */
function forgetTaintedSession(db: Database.Database, hireId: string, threadKey: string): void {
  db.transaction(() => {
    db.prepare(`UPDATE crew_thread SET session_id = NULL WHERE hire_id = ? AND thread_key = ?`).run(hireId, threadKey);
    db.prepare(
      `INSERT INTO crew_taint_cutoff (hire_id, thread_key, run_rowid)
       VALUES (?, ?, (SELECT COALESCE(MAX(rowid), 0) FROM crew_run WHERE hire_id = ? AND thread_key = ?))
       ON CONFLICT(hire_id, thread_key) DO UPDATE SET run_rowid = excluded.run_rowid`,
    ).run(hireId, threadKey, hireId, threadKey);
    consumeTaint(db, hireId, threadKey);
  })();
}

/** The thread's session resumed, or a fresh one carrying the last turns when it can't be. A card decision resumes a tainted session, mark and all. */
export function chooseSession(
  db: Database.Database,
  job: CrewJob,
  threadKey: string,
  now: number,
  timeZone: string | null,
  accountId: string,
  speaker: string | null = null,
): { sessionId: string | null; input: string } {
  const text = job.resumeLead ? resumeInput(job.resumeLead, job.text) : job.text;
  const chosen = pickSession(db, { ...job, text: speaker ? `${speaker}\n\n${text}` : text }, threadKey, now, timeZone, accountId);
  if (job.tainted) markTainted(db, job.hireId, threadKey, job.askId ? 'ask' : `hire:${job.fromHireId ?? 'unknown'}`);
  return chosen;
}

function pickSession(db: Database.Database, job: CrewJob, threadKey: string, now: number, timeZone: string | null, accountId: string): { sessionId: string | null; input: string } {
  const thread = db.prepare(`SELECT session_id, account_id, updated_at FROM crew_thread WHERE hire_id = ? AND thread_key = ?`).get(job.hireId, threadKey) as
    | { session_id: string | null; account_id: string | null; updated_at: string | null }
    | undefined;
  const lastRunAt = thread?.updated_at ? Date.parse(`${thread.updated_at.replace(' ', 'T')}Z`) : null;
  const reason = freshReason(
    {
      sessionId: thread?.session_id ?? null,
      contextTokens: null,
      lastRunAt: Number.isNaN(lastRunAt) ? null : lastRunAt,
      tainted: job.kind !== 'card' && sessionTainted(db, job.hireId, threadKey),
      moved: false,
      otherAccount: !!thread?.account_id && thread.account_id !== accountId,
    },
    now,
    timeZone,
  );
  if (!reason) return { sessionId: thread?.session_id ?? null, input: job.text };
  clearChatRules(db, job.hireId, threadKey);
  if (reason === 'tainted') forgetTaintedSession(db, job.hireId, threadKey);
  if (reason === 'other-account') writeAudit(db, job.hireId, 'session-other-account', { threadKey, sessionAccountId: thread?.account_id, runAccountId: accountId });
  return { sessionId: null, input: freshSessionInput(reason, lastTurns(db, job.hireId, threadKey), job.text) };
}

/** A Windows run never runs natively: it waits on BodhiCrew's check, then is prepared inside WSL2. */
async function prepareWindowsRun(deps: PrepareDeps, job: CrewJob, threadKey: string, runId: string): Promise<Prepared> {
  const windows = deps.windows;
  const hold = windows ? await windows.gate() : HOLD_SETUP;
  if (hold) return { hold };
  if (!windows?.prepare) return { hold: HOLD_SETUP };
  const ref = hireAccountRef(deps.db, job.hireId);
  const account = ref ? resolveAccountRef(ref, deps.accounts()) : null;
  const held = account ? await usageHold(deps, job, account.id, deps.now?.() ?? Date.now()) : null;
  return held ? { hold: held } : windows.prepare(job, threadKey, runId);
}

type Held = Extract<Prepared, { hold: string }>;

type RunAccount = NonNullable<ReturnType<typeof resolveAccountRef>>;

/** The hire's account, signed in and under its usage limits, with the Crew token when the sign-in mode uses one. */
async function admitAccount(deps: PrepareDeps, job: CrewJob, now: number): Promise<{ hold: string } | { account: RunAccount; token: string | null }> {
  const ref = hireAccountRef(deps.db, job.hireId);
  const account = ref ? resolveAccountRef(ref, deps.accounts()) : null;
  if (!account) return { hold: HOLD_MISSING };
  if (!deps.signIn.signedIn(account.id, deps.loggedIn(account.configDir), now)) return { hold: HOLD_SIGNED_OUT };
  const tokenMode = deps.signIn.mode() === 'token';
  const token = tokenMode ? deps.signIn.tokenFor(account.id, now) : null;
  if (tokenMode && token === null) return { hold: HOLD_SIGNED_OUT };
  const held = await usageHold(deps, job, account.id, now);
  return held ? { hold: held } : { account, token };
}

/** The setup hold when the run's services cannot start yet. */
async function startServices(deps: PrepareDeps, job: CrewJob, threadKey: string, runId: string): Promise<{ services: RunServices } | Held> {
  try {
    return { services: await deps.services(job, threadKey, runId) };
  } catch (err) {
    const held = setupHold(err);
    if (held) return held;
    throw err;
  }
}

type RunBuild = BuildPaths & { id: string };

function clonesFor(build: { repos: string } | null, paths: HirePaths, scope: CrewJob['scope']): string[] {
  if (build) return [build.repos];
  return scope === 'owner' ? [paths.repos] : [];
}

interface RunFilesInput {
  job: CrewJob;
  runId: string;
  paths: HirePaths;
  build: RunBuild | null;
  services: RunServices;
  configDir: string;
  bodhiApi: boolean;
  runtime: string | null;
}

/** The run's sandbox settings and MCP config, each written owner-only, named per scope or per build. */
function writeRunFiles(deps: PrepareDeps, { job, runId, paths, build, services, configDir, bodhiApi, runtime }: RunFilesInput) {
  const fileTag = build ? `build-${build.id}` : job.scope;
  const settingsPath = build ? path.join(paths.run, `settings-${fileTag}.json`) : settingsPathFor(paths, job.scope);
  const base = deps.sandbox(paths, job, configDir);
  const sandbox: SandboxInput = {
    ...base, ...(runtime ? { runtime } : {}), allowedDomains: bodhiApi ? [...base.allowedDomains, BODHI_API_DOMAIN] : base.allowedDomains, clones: clonesFor(build, paths, job.scope), sockets: [...base.sockets, ...services.sockets], paths, scope: job.scope, configDir, userData: deps.userData, home: deps.home,
    ...(build ? { build: { dir: build.dir, cwd: build.cwd } } : {}),
  };
  const settings = settingsForRun({ hireId: job.hireId, runId }, () => buildRunSettings(sandbox));
  settings.enabledPlugins = installedPluginsOff(configDir);
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  services.setWritable?.({ allow: settings.sandbox.filesystem.allowWrite, deny: settings.sandbox.filesystem.denyWrite });
  const mcpConfigPath = path.join(paths.run, `mcp-${fileTag}.json`);
  const mcpTokenPath = path.join(paths.run, `mcp-${fileTag}.token`);
  fs.writeFileSync(mcpTokenPath, services.mcpToken, { mode: 0o600 });
  fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: services.mcpServers(mcpTokenPath) }), { mode: 0o600 });
  return { settings, settingsPath, mcpConfigPath };
}

export async function prepareRun(deps: PrepareDeps, job: CrewJob, threadKey: string, runId: string): Promise<Prepared> {
  if ((deps.platform ?? process.platform) === 'win32') return prepareWindowsRun(deps, job, threadKey, runId);
  const now = deps.now?.() ?? Date.now();
  const admitted = await admitAccount(deps, job, now);
  if ('hold' in admitted) return admitted;
  const { account, token } = admitted;

  const broken = deps.setupBroken?.() ?? null;
  if (broken) return { hold: HOLD_SETUP, reason: SETUP_REASONS.repair, detail: broken };
  const paths = hirePaths(deps.userData, job.hireId);
  const underTemp = deps.underTemp ?? ((dir: string) => underTempDir(dir, deps.env.TMPDIR));
  if (underTemp(deps.userData) || underTemp(paths.root)) return { hold: HOLD_SETUP, reason: SETUP_REASONS.temp, detail: paths.root };

  const started = await startServices(deps, job, threadKey, runId);
  if ('hold' in started) return started;
  const { services } = started;
  const build: RunBuild | null = job.kind === 'build' ? { id: job.id, ...buildPaths(paths, job.id) } : null;
  const bodhiApi = !build && hireUsesBodhiApi(deps.db, job.hireId);
  const cwd = build?.cwd ?? cwdFor(paths, job.scope);
  const knowledge = build ? [] : await runKnowledge(deps, job);
  const unsteered = steer(deps, job.hireId, paths, cwd, build, knowledge);
  if (unsteered) return unsteered;
  const plugins = await copyPlugins(deps, paths, account.configDir, { job, threadKey });
  if ('hold' in plugins) return plugins;
  const runtime = deps.runtime?.() ?? null;
  noteUnavailable(deps, job.hireId, cwd, plugins.missing, deps.runtime !== undefined && runtime === null);
  const { settings, settingsPath, mcpConfigPath } = writeRunFiles(deps, { job, runId, paths, build, services, configDir: account.configDir, bodhiApi, runtime: runtime?.root ?? null });
  const pluginDirs = plugins.dirs;
  const pathFirst = [services.pathFirst, runtime?.bin].filter(Boolean).join(':') || undefined;

  const { sessionId, input } = chooseSession(deps.db, job, threadKey, now, deps.timeZone(job.hireId), account.id, deps.speaker?.(job) ?? null);
  return {
    command: deps.claudePath,
    args: runArgs({ sessionId, settingsPath, mcpConfigPath, model: deps.model?.(job.hireId), pluginDirs }),
    cwd,
    env: runEnv(deps.env, { configDir: account.configDir, ghConfigDir: paths.ghConfig, shellDir: paths.shell, tokenOnFd: token !== null, pathFirst, extra: build ? { ...services.env, BODHI_ROOT: build.bodhiRoot } : services.env, home: deps.home, reopened: settings.sandbox.filesystem.allowRead, gitConfig: gitConfigPath(paths) }),
    input,
    accountId: account.id,
    sessionId,
    token,
  };
}
