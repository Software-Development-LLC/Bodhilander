/**
 * What a run is given before it starts and loses when it ends: its MCP
 * registration (approve broker and Crew tools), a run-private socket
 * directory with the GitHub gateway listening in it, and the shim's env.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ApproveBroker } from '../approve/broker';
import { RUN_GIT } from '../gateway/git-relay';
import type { GatewayRun, GithubGateway } from '../gateway/github-gateway';
import type { McpHost, McpServerHandler } from '../mcp/host';
import { crewMcpServers } from './mcp-config';
import type { CrewJob } from './loop';
import { ensureSocketRoot, makeRunDir, newRunToken, removeRunDir, socketPath, socketRoot, type SocketFs } from './sockets';

/** Setup that may come right later: the run is held, not failed. */
export class ServicesNotReady extends Error {}

export interface RunServices {
  /** The token the relay reads on descriptor 3, written by the caller to the file it names here. */
  mcpToken: string;
  mcpServers(tokenFile: string): Record<string, unknown>;
  sockets: string[];
  pathFirst: string;
  env: Record<string, string>;
}

export interface RunServicesDeps {
  host: McpHost;
  broker(): ApproveBroker | null;
  tools(job: CrewJob, threadKey: string): McpServerHandler;
  gateway: GithubGateway;
  repos(hireId: string): string[];
  github?(hireId: string): Pick<GatewayRun, 'products' | 'access' | 'roleWrites' | 'branchPrefix'>;
  /** A build's own clones folder. */
  buildClones?(hireId: string, buildId: string): string;
  /** The one repo a build works in; its gateway reaches no other. */
  buildRepo?(buildId: string): string | null;
  /** The hire's folder for push bundles. */
  drop?(hireId: string): string;
  uid: number;
  execPath: string;
  relayScript: string;
  shimDir: string;
  /** The git the run's wrapper hands every local command to. */
  realGit?: string;
  fsx?: SocketFs;
}

function canExec(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The first git on PATH outside the shim's folder and the home folder the run cannot read, else the system one. */
export function runGit(pathEnv: string | undefined, skip: string[], isExec: (file: string) => boolean = canExec): string {
  const skipped = skip.map((d) => path.resolve(d));
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const here = path.resolve(dir);
    if (skipped.some((d) => here === d || here.startsWith(d + path.sep))) continue;
    const git = path.join(here, 'git');
    if (isExec(git)) return git;
  }
  return RUN_GIT;
}

const GH_FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

const under = (dir: string, skipped: string[]): boolean => {
  const here = path.resolve(dir);
  return skipped.some((d) => here === d || here.startsWith(d + path.sep));
};

/** PATH with the skipped folders taken out. */
export function pathWithout(pathEnv: string | undefined, skip: string[]): string {
  const skipped = skip.map((d) => path.resolve(d));
  return (pathEnv ?? '')
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir) && !under(dir, skipped))
    .join(path.delimiter);
}

/** The gh the gateway itself runs: never the shim it serves, and found even when launchd left Homebrew off PATH. */
export function gatewayGh(configured: string, pathEnv: string | undefined, skip: string[], isExec: (file: string) => boolean = canExec): string | null {
  const skipped = skip.map((d) => path.resolve(d));
  if (path.isAbsolute(configured) && !under(path.dirname(configured), skipped)) return configured;
  const name = path.isAbsolute(configured) ? path.basename(configured) : configured;
  const dirs = [...(pathEnv ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d) && !under(d, skipped)), ...GH_FALLBACK_DIRS];
  for (const dir of dirs) {
    const gh = path.join(path.resolve(dir), name);
    if (isExec(gh)) return gh;
  }
  return null;
}

/** What the gateway runs for gh, looked up on every call so a gh installed later is found without a restart. */
export function ghCommand(configured: string, pathEnv: string | undefined, shimDir: string, platform: NodeJS.Platform, isExec: (file: string) => boolean = canExec): { bin: string; path: string } {
  if (platform === 'win32') return { bin: configured, path: pathEnv ?? '' };
  return { bin: gatewayGh(configured, pathEnv, [shimDir], isExec) ?? configured, path: pathWithout(pathEnv, [shimDir]) };
}

interface Open {
  dir: string;
}

export class RunServiceManager {
  private readonly open = new Map<string, Open>();

  constructor(private readonly deps: RunServicesDeps) {}

  async start(job: CrewJob, threadKey: string, runId: string): Promise<RunServices> {
    const broker = this.deps.broker();
    if (!broker) throw new ServicesNotReady('the approve broker is not running');
    this.end(job.id);
    const root = socketRoot(this.deps.uid);
    ensureSocketRoot(root, this.deps.uid, this.deps.fsx);
    const dir = makeRunDir(root, runId, this.deps.fsx);
    this.open.set(job.id, { dir });
    try {
      const ghSocket = socketPath(dir, 'gh');
      const gatewayToken = newRunToken();
      await this.deps.gateway.listen(ghSocket, { jobId: job.id, hireId: job.hireId, threadKey, requestedBy: job.requestedBy, ...this.gatewayScope(job), token: gatewayToken });
      const mcpToken = this.deps.host.register({
        jobId: job.id,
        hireId: job.hireId,
        servers: {
          approve: broker.handler({ jobId: job.id, hireId: job.hireId, threadKey, scope: job.scope, requestedBy: job.requestedBy }),
          tools: this.deps.tools(job, threadKey),
        },
      });
      return {
        mcpToken,
        mcpServers: (tokenFile) => crewMcpServers({ execPath: this.deps.execPath, script: this.deps.relayScript, socket: this.deps.host.socketPath, tokenFile }),
        sockets: [ghSocket],
        pathFirst: this.deps.shimDir,
        env: {
          CREW_GH_SOCKET: ghSocket,
          CREW_GH_TOKEN: gatewayToken,
          CREW_NODE: this.deps.execPath,
          CREW_GH_SHIM_JS: path.join(this.deps.shimDir, 'gh-shim.js'),
          CREW_REAL_GIT: this.deps.realGit ?? RUN_GIT,
          ...(this.deps.drop ? { CREW_GIT_DROP: this.deps.drop(job.hireId) } : {}),
        },
      };
    } catch (err) {
      this.end(job.id);
      throw err;
    }
  }

  /** A build reaches its own repo only, never the hire's other repos or the org a products hire may name. */
  private gatewayScope(job: CrewJob): Pick<GatewayRun, 'repos' | 'products' | 'access' | 'roleWrites' | 'branchPrefix' | 'buildId' | 'clonesRoot'> {
    const { products, ...github } = this.deps.github?.(job.hireId) ?? {};
    if (job.kind !== 'build') return { repos: this.deps.repos(job.hireId), ...github, ...(products === undefined ? {} : { products }) };
    const repo = this.deps.buildRepo?.(job.id) ?? null;
    return { repos: repo ? [repo] : [], ...github, buildId: job.id, ...(this.deps.buildClones ? { clonesRoot: this.deps.buildClones(job.hireId, job.id) } : {}) };
  }

  /** Every outcome ends here: the MCP token retired, the listener closed, the directory gone. */
  end(jobId: string): void {
    this.deps.host.unregister(jobId);
    this.deps.gateway.close(jobId);
    const open = this.open.get(jobId);
    if (open) removeRunDir(open.dir, this.deps.fsx);
    this.open.delete(jobId);
  }

  endAll(): void {
    for (const id of [...this.open.keys()]) this.end(id);
  }
}
