/**
 * A hire's Claude account is given the plugins its runs load: copied from
 * another account on this machine that has them, else fetched from GitHub
 * outside any sandbox. A run is held only when neither works.
 */
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { copyPluginTree, copyTree, listed, newestVersion, PluginUnavailable, readJson } from './plugin-copy';


const basicAuth = (token: string): string => Buffer.from('x-access-token:' + token).toString('base64');

const exitCode = (err: unknown): number => {
  if (!err) return 0;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'number' ? code : 1;
};
export interface PluginSpec {
  which: 'bodhi' | 'docs';
  marketplace: string;
  plugin: string;
  /** owner/name on GitHub. */
  marketplaceRepo: string;
  /** The marketplace commit the plugin must come from; unpinned takes the newest cached version. */
  pin?: string;
  /** Load only these folders of the plugin's `skills/`. */
  skills?: readonly string[];
  /** Fetching it needs the owner's token. */
  private: boolean;
}

export const BODHI_PLUGIN: PluginSpec = {
  which: 'bodhi',
  marketplace: 'bodhi-marketplace',
  plugin: 'bodhi',
  marketplaceRepo: 'Software-Development-LLC/bodhi-claude-marketplace',
  private: true,
};

export interface DocsPin {
  marketplace: string;
  plugin: string;
  repo: string;
  sha: string;
  skills: string[];
}

export function docsPlugin(pin: DocsPin): PluginSpec {
  if (!/^[0-9a-f]{40}$/.test(pin.sha)) throw new Error(`the document skills pin is not a commit: ${pin.sha}`);
  return { which: 'docs', marketplace: pin.marketplace, plugin: pin.plugin, marketplaceRepo: pin.repo, pin: pin.sha, skills: pin.skills, private: false };
}

export type GitRun = (args: string[], token: string | null) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface RepairDeps {
  /** Every other Claude config dir on this machine. */
  donors: readonly string[];
  git?: GitRun;
  /** The owner's GitHub token, asked for only when no donor has a private plugin. */
  token?(): Promise<string | null>;
  now?(): number;
}

const key = (spec: PluginSpec): string => `${spec.plugin}@${spec.marketplace}`;
const pluginsDir = (configDir: string): string => path.join(configDir, 'plugins');
const marketplaceDir = (configDir: string, spec: PluginSpec): string => path.join(pluginsDir(configDir), 'marketplaces', spec.marketplace);
const cacheDir = (configDir: string, spec: PluginSpec): string => path.join(pluginsDir(configDir), 'cache', spec.marketplace, spec.plugin);
const knownFile = (configDir: string): string => path.join(pluginsDir(configDir), 'known_marketplaces.json');
const installedFile = (configDir: string): string => path.join(pluginsDir(configDir), 'installed_plugins.json');

type Entry = { installPath?: unknown; gitCommitSha?: unknown; version?: unknown } & Record<string, unknown>;

function installedEntry(configDir: string, spec: PluginSpec): Entry | null {
  const list = (readJson(installedFile(configDir))?.plugins as Record<string, unknown> | undefined)?.[key(spec)];
  const first: unknown = Array.isArray(list) ? list[0] : null;
  return first && typeof first === 'object' ? (first as Entry) : null;
}

/** The plugin folder a run copies from, or null when the account lacks the marketplace or the plugin. */
export function pluginSource(configDir: string, spec: PluginSpec): string | null {
  if (!fs.existsSync(marketplaceDir(configDir, spec)) || !readJson(knownFile(configDir))?.[spec.marketplace]) return null;
  const entry = installedEntry(configDir, spec);
  if (!entry) return null;
  if (spec.pin) {
    const at = typeof entry.installPath === 'string' ? entry.installPath : '';
    return entry.gitCommitSha === spec.pin && at && fs.existsSync(at) ? at : null;
  }
  const version = newestVersion(listed(cacheDir(configDir, spec)));
  return version ? path.join(cacheDir(configDir, spec), version) : null;
}

function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Moves `from` into place at `to`, replacing what was there. */
function replaceDir(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
}

function register(configDir: string, spec: PluginSpec, marketplace: Record<string, unknown>, entry: Entry): void {
  const known = readJson(knownFile(configDir)) ?? {};
  writeJson(knownFile(configDir), { ...known, [spec.marketplace]: { ...marketplace, installLocation: marketplaceDir(configDir, spec) } });
  const installed = readJson(installedFile(configDir)) ?? {};
  const plugins = (installed.plugins as Record<string, unknown> | undefined) ?? {};
  writeJson(installedFile(configDir), { version: 2, ...installed, plugins: { ...plugins, [key(spec)]: [{ scope: 'user', ...entry }] } });
}

const scratch = (configDir: string): string => {
  const dir = path.join(pluginsDir(configDir), `.crew-repair-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function copyFromDonor(configDir: string, spec: PluginSpec, donor: string): boolean {
  const source = pluginSource(donor, spec);
  if (!source) return false;
  const version = path.basename(source);
  const tmp = scratch(configDir);
  try {
    const mk = fs.realpathSync(marketplaceDir(donor, spec));
    copyTree(mk, path.join(tmp, 'marketplace'), mk);
    const real = fs.realpathSync(source);
    copyTree(real, path.join(tmp, 'plugin'), real);
    replaceDir(path.join(tmp, 'marketplace'), marketplaceDir(configDir, spec));
    const installPath = path.join(cacheDir(configDir, spec), version);
    replaceDir(path.join(tmp, 'plugin'), installPath);
    const now = new Date().toISOString();
    const donorKnown = (readJson(knownFile(donor))?.[spec.marketplace] as Record<string, unknown> | undefined) ?? {};
    register(configDir, spec, donorKnown, { ...installedEntry(donor, spec), installPath, version, installedAt: now, lastUpdated: now });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function fetchAt(git: GitRun, repo: string, ref: string, dir: string, token: string | null): Promise<string> {
  const steps = [['init', '-q', dir], ['-C', dir, 'fetch', '-q', '--depth', '1', '--end-of-options', `https://github.com/${repo}.git`, ref], ['-C', dir, 'checkout', '-q', 'FETCH_HEAD']];
  for (const args of steps) {
    const r = await git(args, token);
    if (r.code !== 0) throw new Error(`git ${args[args[0] === '-C' ? 2 : 0]} ${repo} failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
  }
  const head = await git(['-C', dir, 'rev-parse', 'HEAD'], null);
  return head.stdout.trim();
}

type MarketEntry = { name?: unknown; source?: unknown; version?: unknown };

async function cloneInto(configDir: string, spec: PluginSpec, git: GitRun, token: string | null): Promise<void> {
  const tmp = scratch(configDir);
  try {
    const mk = path.join(tmp, 'marketplace');
    const mkSha = await fetchAt(git, spec.marketplaceRepo, spec.pin ?? 'HEAD', mk, token);
    if (spec.pin && mkSha !== spec.pin) throw new Error(`fetched ${mkSha}, not the pinned ${spec.pin}`);
    const listing = readJson(path.join(mk, '.claude-plugin', 'marketplace.json'));
    const entry = ((listing?.plugins as MarketEntry[] | undefined) ?? []).find((p) => p?.name === spec.plugin);
    if (!entry) throw new Error(`${spec.marketplaceRepo} lists no plugin named ${spec.plugin}`);
    let plugin: string;
    let sha = mkSha;
    if (typeof entry.source === 'string') {
      plugin = path.join(tmp, 'plugin');
      const from = path.resolve(mk, entry.source);
      if (from !== mk && !from.startsWith(`${mk}${path.sep}`)) throw new Error(`${spec.plugin}'s source leaves its marketplace`);
      copyTree(from, plugin, mk);
    } else {
      const src = entry.source as { repo?: unknown; ref?: unknown } | undefined;
      if (typeof src?.repo !== 'string') throw new Error(`${spec.plugin} has a source this repair cannot fetch`);
      plugin = path.join(tmp, 'plugin');
      sha = await fetchAt(git, src.repo, typeof src.ref === 'string' ? src.ref : 'HEAD', plugin, token);
    }
    const manifestVersion = readJson(path.join(plugin, '.claude-plugin', 'plugin.json'))?.version;
    const named = [manifestVersion, entry.version].find((v): v is string => typeof v === 'string');
    const version = spec.pin ? spec.pin.slice(0, 12) : (named ?? sha.slice(0, 12));
    if (!/^[\w.-]+$/.test(version)) throw new Error(`${spec.plugin} has a version this repair cannot name: ${version}`);
    replaceDir(mk, marketplaceDir(configDir, spec));
    const installPath = path.join(cacheDir(configDir, spec), version);
    replaceDir(plugin, installPath);
    const now = new Date().toISOString();
    register(configDir, spec, { source: { source: 'github', repo: spec.marketplaceRepo }, lastUpdated: now }, { installPath, version, installedAt: now, lastUpdated: now, gitCommitSha: sha });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const locks = new Map<string, Promise<unknown>>();

/** One repair at a time per account folder, so two runs never rewrite its plugin files together. */
function serialised<T>(configDir: string, work: () => Promise<T>): Promise<T> {
  const prior = locks.get(configDir) ?? Promise.resolve();
  const next = prior.catch(() => undefined).then(work);
  locks.set(configDir, next);
  return next.finally(() => {
    if (locks.get(configDir) === next) locks.delete(configDir);
  });
}

export type RepairOutcome = 'present' | 'copied' | 'cloned';

/** Leaves the account with the plugin, or throws PluginUnavailable naming every way it tried. */
export function ensurePlugin(configDir: string, spec: PluginSpec, deps: RepairDeps): Promise<RepairOutcome> {
  return serialised(configDir, async () => {
    if (pluginSource(configDir, spec)) return 'present';
    const tried: string[] = [];
    for (const donor of deps.donors) {
      if (path.resolve(donor) === path.resolve(configDir)) continue;
      try {
        if (copyFromDonor(configDir, spec, donor) && pluginSource(configDir, spec)) return 'copied';
      } catch (err) {
        tried.push(`copy from ${donor}: ${(err as Error).message}`);
      }
    }
    if (!deps.git) throw new PluginUnavailable(`no account on this machine has ${key(spec)}, and this machine cannot fetch it`, spec.which);
    const token = spec.private ? ((await deps.token?.()) ?? null) : null;
    if (spec.private && !token) throw new PluginUnavailable(`no account on this machine has ${key(spec)}, and the owner's GitHub token was not granted to fetch it`, spec.which);
    try {
      await cloneInto(configDir, spec, deps.git, token);
    } catch (err) {
      tried.push(`fetch: ${(err as Error).message}`);
    }
    if (pluginSource(configDir, spec)) return 'cloned';
    throw new PluginUnavailable(`${key(spec)} could not be installed for ${configDir}: ${tried.join('; ') || 'no source had it'}`, spec.which);
  });
}

/** Repairs the account when it must, then replaces `dest` with the run's stripped copy of the plugin. */
export async function preparePlugin(spec: PluginSpec, configDir: string, dest: string, deps: RepairDeps): Promise<{ outcome: RepairOutcome; source: string }> {
  const outcome = await ensurePlugin(configDir, spec, deps);
  const source = pluginSource(configDir, spec);
  if (!source) throw new PluginUnavailable(`${key(spec)} vanished from ${configDir} after it was installed`, spec.which);
  try {
    copyPluginTree(source, dest, spec.skills ? { name: spec.plugin, skills: spec.skills } : undefined);
  } catch (err) {
    throw new PluginUnavailable(`${key(spec)} could not be copied for the run: ${(err as Error).message}`, spec.which);
  }
  return { outcome, source };
}

/** git with the token handed over in the environment, never on the command line or in a remote URL. */
/** `gitPath` is absolute, so no PATH lookup decides which git gets the token. */
export function systemGit(gitPath: string): GitRun {
  if (!path.isAbsolute(gitPath)) throw new Error(`git must be an absolute path, not ${gitPath}`);
  return (args, token) =>
    new Promise((resolve) => {
      const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never' };
      if (token) {
        Object.assign(env, {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth(token)}`,
        });
      }
      execFile(gitPath, args, { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: exitCode(err), stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) });
      });
    });
}
