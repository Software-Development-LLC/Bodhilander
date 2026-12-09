/**
 * What a Mac run is given beyond its sandbox: the bodhi plugin and the
 * document skills on its account, repaired when missing, and the shared
 * Python and Chromium runtime.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseVersions, type CrewVersions } from './artifacts';
import type { CrewJob } from './run/loop';
import { BODHI_PLUGIN, docsPlugin, preparePlugin, systemGit, type GitRun, type PluginSpec, type RepairDeps } from './run/plugin-repair';
import { PluginUnavailable } from './run/plugin-copy';
import { CREW_RUNTIME, MacRuntime, RuntimeUnavailable, type RuntimeExec, type RuntimePaths } from './run/runtime';
import { macScreenshotter, type Screenshotter } from './tools/screenshot';

export type OwnerToken = (run: { job: CrewJob; threadKey: string }) => Promise<string | null>;

export interface ProvisionDeps {
  userData: string;
  resourcesDir: string;
  /** Every Claude config dir on this machine, the hire's own included. */
  configDirs(): string[];
  git: string;
  ownerToken: OwnerToken;
  log(line: string): void;
  /** Setup that failed in the background, for the audit trail. */
  setupFailed?(what: 'runtime' | 'pins', reason: string): void;
  platform?: NodeJS.Platform;
  arch?: string;
}

let versions: CrewVersions | null = null;

export function crewVersions(resourcesDir: string): CrewVersions {
  versions ??= parseVersions(fs.readFileSync(path.join(resourcesDir, 'versions.json'), 'utf8'), fs.readFileSync(path.join(resourcesDir, 'requirements.txt'), 'utf8'));
  return versions;
}

const exitCode = (err: unknown): number => {
  if (!err) return 0;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'number' ? code : 1;
};

/** A command run outside any sandbox, with the app's PATH and nothing else of its environment changed. */
export const execRuntime: RuntimeExec = (cmd, args, env) =>
  new Promise((resolve) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: exitCode(err), stdout: String(stdout), stderr: String(stderr) || (err?.message ?? '') });
    });
  });

/** The account folders a missing plugin may be copied from: every other Bodhilander account, then the default one. */
export function donorDirs(configDirs: readonly string[], home: string, own: string): string[] {
  return [...new Set([...configDirs, path.join(home, '.claude')])].filter((d) => path.resolve(d) !== path.resolve(own));
}

export interface Provision {
  buildPlugin(configDir: string, dest: string, run?: { job: CrewJob; threadKey: string }): Promise<void>;
  docsPlugin(configDir: string, dest: string): Promise<void>;
  /** The runtime when it is ready, else null with a build started in the background. */
  runtime(): { root: string; bin: string } | null;
  screenshot: Screenshotter;
  runtimeRoot: string;
  /** Why the app's own pins cannot be read, or null when they can. */
  pinsError: string | null;
}

function readPins(resourcesDir: string): CrewVersions | string {
  try {
    return crewVersions(resourcesDir);
  } catch (err) {
    return (err as Error).message;
  }
}

export function macProvision(deps: ProvisionDeps): Provision {
  const read = readPins(deps.resourcesDir);
  const pins = typeof read === 'string' ? null : read;
  const pinsError = typeof read === 'string' ? `Crew's pinned versions cannot be read: ${read}` : null;
  if (pinsError) {
    deps.log(`[Crew] ${pinsError}`);
    deps.setupFailed?.('pins', pinsError);
  }
  const git: GitRun = systemGit(deps.git);
  const root = path.join(deps.userData, CREW_RUNTIME);
  const runtimePins = pins ? { python: pins.python, chromium: pins.chromium, lock: pins.pythonLock } : null;
  const rt = runtimePins
    ? new MacRuntime({
        root, pins: runtimePins, exec: execRuntime, platform: deps.platform ?? process.platform, arch: deps.arch ?? process.arch, log: deps.log,
        onFailure: (err) => {
          deps.log(`[Crew] runtime setup: ${err.message}`);
          deps.setupFailed?.('runtime', err.message);
        },
      })
    : null;
  const ready = (): Promise<RuntimePaths> => {
    const p = rt?.ready() ?? null;
    return p ? Promise.resolve(p) : Promise.reject(new RuntimeUnavailable(pinsError ?? 'Python and Chromium are still being set up', 'repair'));
  };
  const repair = (configDir: string, token: RepairDeps['token']): RepairDeps => ({ donors: donorDirs(deps.configDirs(), os.homedir(), configDir), git, token });
  const prepare = async (spec: PluginSpec, configDir: string, dest: string, token?: RepairDeps['token']) => {
    const { outcome, source } = await preparePlugin(spec, configDir, dest, repair(configDir, token));
    if (outcome !== 'present') deps.log(`[Crew] ${spec.plugin}@${spec.marketplace} ${outcome} into ${configDir}`);
    deps.log(`[Crew] run plugin: ${spec.plugin} ${path.basename(source)}`);
  };
  return {
    buildPlugin: (configDir, dest, run) => prepare(BODHI_PLUGIN, configDir, dest, run ? () => deps.ownerToken(run) : undefined),
    docsPlugin: async (configDir, dest) => {
      if (!pins) throw new PluginUnavailable(pinsError ?? 'no pins', 'docs');
      await prepare(docsPlugin(pins.documentSkills), configDir, dest);
    },
    runtime: () => {
      const p = rt?.ready() ?? null;
      return p ? { root: p.root, bin: p.bin } : null;
    },
    screenshot: runtimePins ? macScreenshotter({ userData: deps.userData, runtime: ready, pins: runtimePins, exec: execRuntime }) : async () => ({ ok: false, reason: `Screenshots are not set up on this machine: ${pinsError}` }),
    runtimeRoot: root,
    pinsError,
  };
}
