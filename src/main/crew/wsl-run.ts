/**
 * A run prepared inside BodhiCrew: posix paths, the WSL2 sandbox settings,
 * a private TMPDIR, and a crew-agent session relaying the run's gateway and
 * MCP connections to this process. It is launched through wsl.exe exec-run.
 */
import { posix } from 'path';
import { duplexPair, type Duplex } from 'stream';
import type Database from 'better-sqlite3';
import type { ClaudeAccount } from '../../shared/types';
import { resolveAccountRef } from './account-ref';
import { SteeringUnavailable } from './handbook';
import type { ApproveBroker } from './approve/broker';
import type { CrewSignIn } from './crew-token';
import type { GatewayRun } from './gateway/github-gateway';
import type { McpRun, McpServerHandler } from './mcp/host';
import type { SkillFile } from './protocol';
import { runArgs, wslRunEnv } from './run/env';
import type { CrewJob, Prepared } from './run/loop';
import { crewMcpServers } from './run/mcp-config';
import { wslSweepSteering } from './run/steering-sweep';
import { chooseSession, hireGitconfig, HOLD_MISSING, HOLD_SETUP, HOLD_SIGNED_OUT, hireAccountRef, runKnowledge, SETUP_REASONS, setupHold } from './run/prepare';
import { buildWslRunSettings, settingsForRun, WSL_BIN_DIR, WSL_CREW_DIR, WSL_HIRES_DIR, WSL_HOME_ROOT, WSL_NODE_DIR, wslHirePaths } from './run/sandbox-settings';
import { cwdFor, serverPortEnv, type HirePaths } from './run/scope';
import { bundlePath } from './tools/server';
import { makeWslTmpDir, newRunToken, removeWslTmpDir, runDirName, SocketRootError, type DistroSh, type TmpRecords } from './run/sockets';
import { asCrew, CREW_HOME, type WslExec } from './wsl';
import { KNOWLEDGE_DIR, knowledgeEntries, WSL_KNOWLEDGE_UNPACK, type KnowledgeSnapshot } from './knowledge';
import { RUN_GIT } from './gateway/git-relay';
import { AgentVersionError, startAgent, wslLaunch, type AgentChild, type AgentSession } from './wsl-agent';
import { CLAUDE_BIN, writeIntoDistro } from './wsl-setup';
import { pushTree, WSL_TREE_UNPACK } from './wsl-plugins';

export const WSL_ACCOUNTS_DIR = `${WSL_CREW_DIR}/accounts`;
export const WSL_MCP_RELAY = `${WSL_BIN_DIR}/crew-mcp.js`;
export const WSL_GH_SHIM_DIR = `${WSL_BIN_DIR}/gh-shim`;
const WSL_NODE = `${WSL_NODE_DIR}/bin/node`;
const CREW_UID = 1000;

/** An account's config dir inside BodhiCrew; its Windows-side token is never copied there. */
export function wslAccountDir(accountId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(accountId)) throw new Error(`not an account id: ${accountId}`);
  return posix.join(WSL_ACCOUNTS_DIR, accountId);
}

/** Whether the account's login inside BodhiCrew has left credentials; that login is what a Windows run uses. */
export async function wslLoggedIn(sh: DistroSh, accountId: string): Promise<boolean> {
  const r = await sh(`test -s ${shQuote(posix.join(wslAccountDir(accountId), '.credentials.json'))}`);
  return r.code === 0;
}

/** The account the login inside BodhiCrew recorded, or null when it recorded none. */
export async function wslIdentity(sh: DistroSh, accountId: string): Promise<{ accountUuid: string; email: string } | null> {
  const r = await sh(`cat ${shQuote(posix.join(wslAccountDir(accountId), '.claude.json'))}`);
  if (r.code !== 0) return null;
  try {
    const o = (JSON.parse(r.stdout) as { oauthAccount?: { accountUuid?: unknown; emailAddress?: unknown } }).oauthAccount;
    const uuid = typeof o?.accountUuid === 'string' ? o.accountUuid.trim() : '';
    const email = typeof o?.emailAddress === 'string' ? o.emailAddress.trim() : '';
    return uuid && email ? { accountUuid: uuid, email } : null;
  } catch {
    return null;
  }
}

export interface WslRunDeps {
  db: Database.Database;
  signIn: CrewSignIn;
  accounts(): ClaudeAccount[];
  exec: WslExec;
  sh: DistroSh;
  records: TmpRecords;
  host: { register(run: McpRun): string; unregister(jobId: string): void; accept(conn: Duplex): void };
  gateway: { accept(run: GatewayRun, conn: Duplex): void };
  broker(): ApproveBroker | null;
  tools(job: CrewJob, threadKey: string): McpServerHandler;
  repos(hireId: string): string[];
  github?(hireId: string): Pick<GatewayRun, 'products' | 'access'>;
  agentVersion: string;
  spawnAgent(): AgentChild;
  reinstallAgent(): Promise<boolean>;
  /** The agent's stdio closed mid-run: the run is interrupted and its job re-queued. */
  onLost(hireId: string): void;
  /** These two throw SteeringUnavailable when the Hub's steering for the hire has not synced. */
  handbook(hireId: string, knowledge?: KnowledgeSnapshot[]): string;
  skills(hireId: string): SkillFile[];
  /** The hire's product snapshots for this run, refreshed from the Hub when due. */
  knowledge?(job: CrewJob): Promise<KnowledgeSnapshot[]>;
  timeZone(hireId: string): string | null;
  speaker?(job: CrewJob): string | null;
  model?(hireId: string): string | undefined;
  allowedDomains?(): string[];
  /** Repairs the hire's Windows-side account when it must and stages the run's plugin copies there; throws PluginUnavailable. */
  stagePlugins?(job: CrewJob, threadKey: string, accountId: string): Promise<{ bodhi: string; docs: string }>;
  now?(): number;
}

interface Open {
  session: AgentSession | null;
  tmpName: string | null;
  conns: Set<Duplex>;
}

export const shQuote = (s: string): string => "'" + s.replaceAll("'", String.raw`'\''`) + "'";
const q = shQuote;
const SAFE_SKILL_PATH = /^[\w./-]+$/;

function skillTarget(paths: HirePaths, file: SkillFile): string {
  const p = bundlePath(file.path);
  if (!p || !SAFE_SKILL_PATH.test(p)) throw new SteeringUnavailable(`a skill path BodhiCrew cannot hold: ${file.path}`);
  return posix.join(paths.skills, p);
}

/** One line per directory: the directory, a tab, and its entry names NUL-separated in base64, so no name can break the line. */
export function listLevelsScript(dirs: readonly string[]): string {
  return dirs.map((d) => `printf '%s\\t' ${q(d)}; for e in ${q(d)}/* ${q(d)}/.[!.]* ${q(d)}/..?*; do if [ -e "$e" ] || [ -L "$e" ]; then printf '%s\\000' "\${e##*/}"; fi; done | base64 | tr -d '\\n'; printf '\\n'`).join('; ');
}

export function parseLevels(dirs: readonly string[], stdout: string): Record<string, string[]> {
  const levels: Record<string, string[]> = Object.fromEntries(dirs.map((d) => [d, []]));
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t');
    const dir = line.slice(0, tab);
    if (tab < 0 || !Object.hasOwn(levels, dir)) continue;
    levels[dir] = Buffer.from(line.slice(tab + 1), 'base64').toString('utf8').split('\0').filter((n) => n !== '');
  }
  return levels;
}

/** Each directory from /home down to the hires dir, with its entries, for the file-tool denies. */
async function listLevels(sh: DistroSh): Promise<Record<string, string[]>> {
  const dirs = [WSL_HOME_ROOT, CREW_HOME, posix.dirname(WSL_CREW_DIR), WSL_CREW_DIR, WSL_HIRES_DIR];
  return parseLevels(dirs, (await sh(listLevelsScript(dirs))).stdout);
}

interface Build {
  job: CrewJob;
  threadKey: string;
  runId: string;
  accountId: string;
  token: string | null;
  broker: ApproveBroker;
  open: Open;
  now: number;
}

export class WslRuns {
  private readonly open = new Map<string, Open>();
  private readonly preparing = new Set<string>();

  constructor(private readonly deps: WslRunDeps) {}

  async prepare(job: CrewJob, threadKey: string, runId: string): Promise<Prepared> {
    // Counted before the first await, so setup's busy check and this count never interleave.
    this.preparing.add(job.id);
    try {
      return await this.prepareRun(job, threadKey, runId);
    } finally {
      this.preparing.delete(job.id);
    }
  }

  private async prepareRun(job: CrewJob, threadKey: string, runId: string): Promise<Prepared> {
    const d = this.deps;
    const now = d.now?.() ?? Date.now();
    const ref = hireAccountRef(d.db, job.hireId);
    const account = ref ? resolveAccountRef(ref, d.accounts()) : null;
    if (!account) return { hold: HOLD_MISSING };
    const loggedIn = d.signIn.mode() === 'login' ? await this.loggedIn(account.id) : undefined;
    if (!d.signIn.signedIn(account.id, loggedIn, now)) return { hold: HOLD_SIGNED_OUT };
    const token = d.signIn.mode() === 'token' ? d.signIn.tokenFor(account.id, now) : null;
    if (d.signIn.mode() === 'token' && token === null) return { hold: HOLD_SIGNED_OUT };
    const broker = d.broker();
    if (!broker) return { hold: HOLD_SETUP };

    this.end(job.id);
    const open: Open = { session: null, tmpName: null, conns: new Set() };
    this.open.set(job.id, open);
    try {
      return await this.build({ job, threadKey, runId, accountId: account.id, token, broker, open, now });
    } catch (err) {
      this.end(job.id);
      if (err instanceof AgentVersionError) return { hold: HOLD_SETUP, reason: SETUP_REASONS.repair, detail: err.message };
      const held = setupHold(err);
      if (held) return held;
      throw err;
    }
  }

  private async build(b: Build): Promise<Prepared> {
    const { job, threadKey, runId, accountId, token, broker, open, now } = b;
    const d = this.deps;
    const paths = wslHirePaths(job.hireId);
    const knowledge = await runKnowledge(d, job);
    const handbook = d.handbook(job.hireId, knowledge);
    const skills = d.skills(job.hireId).map((f) => ({ target: skillTarget(paths, f), content: f.content }));
    const records: TmpRecords = {
      add: (name) => {
        open.tmpName = name;
        d.records.add(name);
      },
      remove: (name) => d.records.remove(name),
      list: () => d.records.list(),
    };
    const tmpDir = await makeWslTmpDir(d.sh, CREW_UID, records);
    const gatewayToken = newRunToken();
    const gatewayRun: GatewayRun = { jobId: job.id, hireId: job.hireId, threadKey, requestedBy: job.requestedBy, repos: d.repos(job.hireId), ...d.github?.(job.hireId), token: gatewayToken };
    const mcpToken = d.host.register({
      jobId: job.id,
      hireId: job.hireId,
      servers: {
        // No writable roots: they would be Linux paths, so every file write here raises the card.
        approve: broker.handler({ jobId: job.id, hireId: job.hireId, threadKey, scope: job.scope, requestedBy: job.requestedBy }),
        tools: d.tools(job, threadKey),
      },
    });
    const connect = (sock: string): Duplex => {
      const [ours, theirs] = duplexPair();
      open.conns.add(ours);
      ours.on('close', () => open.conns.delete(ours));
      if (sock === 'gh') d.gateway.accept(gatewayRun, theirs);
      else d.host.accept(theirs);
      return ours;
    };
    const started = await startAgent({
      spawn: d.spawnAgent,
      reinstall: d.reinstallAgent,
      version: d.agentVersion,
      uid: CREW_UID,
      name: runDirName(runId),
      sockets: ['gh'],
      privateSockets: ['mcp'],
      now: () => d.now?.() ?? Date.now(),
      connect,
      onLost: () => d.onLost(job.hireId),
    });
    open.session = started.session;

    const cwd = cwdFor(paths, job.scope);
    const configDir = wslAccountDir(accountId);
    const gitConfig = posix.join(paths.git, 'gitconfig');
    const clones = job.scope === 'owner' ? [paths.repos] : [];
    const mk = [paths.owner, paths.circle, paths.run, paths.ghConfig, paths.shell, paths.git, ...clones, configDir].map(q).join(' ');
    const regen = await d.sh(`umask 077 && mkdir -p ${mk} && ${wslSweepSteering(cwd)} && rm -rf ${q(paths.skills)} && mkdir -p ${q(paths.skills)}`);
    if (regen.code !== 0) throw new SocketRootError({ type: 'hire-folder', uid: null, mode: null });
    await this.write(posix.join(cwd, 'CLAUDE.md'), handbook, '0644');
    await this.writeKnowledge(paths.run, posix.join(cwd, KNOWLEDGE_DIR), knowledge);
    await this.write(gitConfig, hireGitconfig(d.db, job.hireId), '0644');
    for (const s of skills) await this.write(s.target, s.content, '0644');
    const pluginDirs = await this.pushPlugins(job, threadKey, accountId, paths);

    const levels = await listLevels(d.sh);
    const settings = settingsForRun({ hireId: job.hireId, runId }, () => buildWslRunSettings({
      hireId: job.hireId,
      scope: job.scope,
      uid: CREW_UID,
      configDir,
      accountDirs: [WSL_ACCOUNTS_DIR],
      clones,
      runDir: started.served.dir,
      tmpDir,
      levels,
      allowedDomains: d.allowedDomains?.() ?? [],
    }));
    const settingsPath = posix.join(paths.run, `settings-${job.scope}.json`);
    const mcpConfigPath = posix.join(paths.run, `mcp-${job.scope}.json`);
    await this.write(settingsPath, JSON.stringify(settings, null, 2), '0600');
    const mcpTokenPath = posix.join(paths.run, `mcp-${job.scope}.token`);
    await this.write(mcpTokenPath, mcpToken, '0600');
    const mcpServers = crewMcpServers({ execPath: WSL_NODE, script: WSL_MCP_RELAY, socket: started.served.sockets.mcp, tokenFile: mcpTokenPath });
    await this.write(mcpConfigPath, JSON.stringify({ mcpServers }), '0600');

    const { sessionId, input } = chooseSession(d.db, job, threadKey, now, d.timeZone(job.hireId), accountId, d.speaker?.(job) ?? null);
    const gh = started.served.sockets.gh;
    return wslLaunch({
      command: CLAUDE_BIN,
      args: runArgs({ sessionId, settingsPath, mcpConfigPath, model: d.model?.(job.hireId), pluginDirs }),
      cwd,
      env: wslRunEnv({
        configDir,
        ghConfigDir: paths.ghConfig,
        shellDir: paths.shell,
        gitConfig,
        tokenOnFd: token !== null,
        pathFirst: WSL_GH_SHIM_DIR,
        extra: { CREW_GH_SOCKET: gh, CREW_GH_TOKEN: gatewayToken, CREW_NODE: WSL_NODE, CREW_GH_SHIM_JS: `${WSL_GH_SHIM_DIR}/gh-shim.js`, CREW_REAL_GIT: RUN_GIT, ...serverPortEnv(job) },
        tmpDir,
        home: CREW_HOME,
        user: 'crew',
      }),
      input,
      accountId,
      sessionId,
      token,
    });
  }

  /** The same stripped plugin copies a Mac run gets, unpacked into the hire's folder in BodhiCrew. */
  private async pushPlugins(job: CrewJob, threadKey: string, accountId: string, paths: HirePaths): Promise<string[]> {
    if (!this.deps.stagePlugins) return [];
    const staged = await this.deps.stagePlugins(job, threadKey, accountId);
    const script = posix.join(paths.run, 'tree-unpack.js');
    await this.write(script, WSL_TREE_UNPACK, '0600');
    const dirs: Array<[string, string]> = [[staged.bodhi, posix.join(paths.root, 'plugin')], [staged.docs, posix.join(paths.root, 'plugin-docs')]];
    for (const [from, to] of dirs) await pushTree(this.deps.exec, WSL_NODE, script, from, to);
    return dirs.map(([, to]) => to);
  }

  /** The login fallback's credentials live in the account's dir inside BodhiCrew. */
  private loggedIn(accountId: string): Promise<boolean> {
    return wslLoggedIn(this.deps.sh, accountId);
  }

  /** One exec for the whole snapshot: the folder replaced, every file read-only. */
  private async writeKnowledge(run: string, dest: string, knowledge: KnowledgeSnapshot[]): Promise<void> {
    const script = posix.join(run, 'knowledge-unpack.js');
    await this.write(script, WSL_KNOWLEDGE_UNPACK, '0600');
    const r = await this.deps.exec(asCrew('sh', '-c', `${WSL_NODE} ${q(script)} ${q(dest)}`), { input: JSON.stringify(knowledgeEntries(knowledge)) });
    if (r.code !== 0) throw new Error(`could not write ${dest} in BodhiCrew`);
  }

  private async write(dest: string, body: string, mode: string): Promise<void> {
    const r = await writeIntoDistro(this.deps.exec, dest, body, mode);
    if (r.code !== 0) throw new Error(`could not write ${dest} in BodhiCrew`);
  }

  /** Every outcome ends here: the agent stopped, its relays closed, the MCP token retired, the TMPDIR removed. */
  end(jobId: string): void {
    const open = this.open.get(jobId);
    this.open.delete(jobId);
    this.deps.host.unregister(jobId);
    if (!open) return;
    open.session?.stop();
    for (const c of open.conns) c.destroy();
    if (open.tmpName) void removeWslTmpDir(this.deps.sh, CREW_UID, this.deps.records, open.tmpName).catch(() => undefined);
  }

  endAll(): void {
    for (const id of [...this.open.keys()]) this.end(id);
  }

  activeCount(): number {
    return new Set([...this.open.keys(), ...this.preparing]).size;
  }

  /** The names of TMPDIRs a live run still owns, for the start sweep. */
  liveTmpNames(): Set<string> {
    return new Set([...this.open.values()].flatMap((o) => (o.tmpName ? [o.tmpName] : [])));
  }
}
