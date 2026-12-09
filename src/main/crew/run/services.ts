/**
 * What a run is given before it starts and loses when it ends: its MCP
 * registration (approve broker and Crew tools), a run-private socket
 * directory with the GitHub gateway listening in it, and the shim's env.
 */
import * as fs from 'fs';
import type * as http from 'http';
import * as path from 'path';
import { listenBodhiApi } from './bodhi-api-proxy';
import type { ApproveBroker } from '../approve/broker';
import { resolveWriteRoots, type ResolvedRoots, type WriteRoots } from '../approve/write-roots';
import { RUN_GIT } from '../gateway/git-relay';
import type { GatewayRun, GithubGateway } from '../gateway/github-gateway';
import type { McpHost, McpServerHandler } from '../mcp/host';
import { crewMcpServers } from './mcp-config';
import { serverPortEnv } from './scope';
import type { CrewJob } from './loop';
import { ensureSocketRoot, makeRunDir, newRunToken, removeRunDir, socketPath, socketRoot, type SocketFs } from './sockets';

export { gatewayGh, ghCommand, pathWithout } from '../../gh-bin';

/** Setup that may come right later: the run is held, not failed. */
export class ServicesNotReady extends Error {}

export interface RunServices {
  /** The token the relay reads on descriptor 3, written by the caller to the file it names here. */
  mcpToken: string;
  mcpServers(tokenFile: string): Record<string, unknown>;
  sockets: string[];
  pathFirst: string;
  env: Record<string, string>;
  /** Hands the broker the run's writable roots, from the settings the run is started with. */
  setWritable?(roots: WriteRoots): void;
}

export interface RunServicesDeps {
  host: McpHost;
  broker(): ApproveBroker | null;
  tools(job: CrewJob, threadKey: string): McpServerHandler;
  gateway: GithubGateway;
  repos(hireId: string): string[];
  github?(hireId: string): Pick<GatewayRun, 'products' | 'access' | 'roleWrites' | 'branchPrefix' | 'boards'>;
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
  /** The Bodhi API for chat runs of an opted-in hire: whether a hire may reach it, and what a use of it does. */
  bodhiApi?: { allowed(hireId: string): boolean; used(job: CrewJob, threadKey: string): void; upstream?: string };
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

interface Open {
  dir: string;
  api?: http.Server;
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
    const open: Open = { dir };
    this.open.set(job.id, open);
    try {
      const ghSocket = socketPath(dir, 'gh');
      const gatewayToken = newRunToken();
      let writable: ResolvedRoots | null = null;
      await this.deps.gateway.listen(ghSocket, { jobId: job.id, hireId: job.hireId, threadKey, requestedBy: job.requestedBy, ...this.gatewayScope(job), token: gatewayToken });
      const api = this.deps.bodhiApi;
      const apiSocket = api && job.kind !== 'build' && api.allowed(job.hireId) ? socketPath(dir, 'bodhi-api') : null;
      if (api && apiSocket) open.api = await listenBodhiApi(apiSocket, { onUse: () => api.used(job, threadKey), upstream: api.upstream });
      const mcpToken = this.deps.host.register({
        jobId: job.id,
        hireId: job.hireId,
        servers: {
          approve: broker.handler({ jobId: job.id, hireId: job.hireId, threadKey, scope: job.scope, requestedBy: job.requestedBy, writable: () => writable }),
          tools: this.deps.tools(job, threadKey),
        },
      });
      return {
        setWritable: (roots) => {
          writable = resolveWriteRoots(roots);
        },
        mcpToken,
        mcpServers: (tokenFile) => crewMcpServers({ execPath: this.deps.execPath, script: this.deps.relayScript, socket: this.deps.host.socketPath, tokenFile }),
        sockets: apiSocket ? [ghSocket, apiSocket] : [ghSocket],
        pathFirst: this.deps.shimDir,
        env: {
          CREW_GH_SOCKET: ghSocket,
          CREW_GH_TOKEN: gatewayToken,
          CREW_NODE: this.deps.execPath,
          CREW_GH_SHIM_JS: path.join(this.deps.shimDir, 'gh-shim.js'),
          CREW_REAL_GIT: this.deps.realGit ?? RUN_GIT,
          ...serverPortEnv(job),
          ...(apiSocket ? { CREW_BODHI_API_SOCKET: apiSocket } : {}),
          ...(this.deps.drop ? { CREW_GIT_DROP: this.deps.drop(job.hireId) } : {}),
        },
      };
    } catch (err) {
      this.end(job.id);
      throw err;
    }
  }

  /** A build reaches its own repo only, never the hire's other repos or the org a products hire may name. */
  private gatewayScope(job: CrewJob): Pick<GatewayRun, 'repos' | 'products' | 'access' | 'roleWrites' | 'branchPrefix' | 'buildId' | 'clonesRoot' | 'boards'> {
    const { products, boards, ...github } = this.deps.github?.(job.hireId) ?? {};
    if (job.kind !== 'build') return { repos: this.deps.repos(job.hireId), ...github, ...(products === undefined ? {} : { products }), ...(boards ? { boards } : {}) };
    const repo = this.deps.buildRepo?.(job.id) ?? null;
    return { repos: repo ? [repo] : [], ...github, buildId: job.id, ...(this.deps.buildClones ? { clonesRoot: this.deps.buildClones(job.hireId, job.id) } : {}) };
  }

  /** Every outcome ends here: the MCP token retired, the listener closed, the directory gone. */
  end(jobId: string): void {
    this.deps.host.unregister(jobId);
    this.deps.gateway.close(jobId);
    const open = this.open.get(jobId);
    open?.api?.close();
    if (open) removeRunDir(open.dir, this.deps.fsx);
    this.open.delete(jobId);
  }

  endAll(): void {
    for (const id of [...this.open.keys()]) this.end(id);
  }
}
