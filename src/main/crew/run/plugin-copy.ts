/**
 * The installed bodhi plugin, copied where a build's sandbox can read it: runs
 * may not read the Claude account folder the plugin is installed in.
 */
import * as fs from 'fs';
import * as path from 'path';

export const BODHI_PLUGIN_CACHE = ['plugins', 'cache', 'bodhi-marketplace', 'bodhi'];
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** A run cannot start without its plugins, so it is held rather than started. */
export class PluginUnavailable extends Error {
  constructor(message: string, readonly plugin: 'bodhi' | 'docs' = 'bodhi') {
    super(message);
  }
}

/** The highest plain `x.y.z` name, compared number by number. */
export function newestVersion(names: readonly string[]): string | null {
  const parsed = names.flatMap((name) => {
    const m = SEMVER.exec(name);
    return m ? [{ name, v: m.slice(1).map(Number) }] : [];
  });
  const cmp = (a: number[], b: number[]) => a.map((x, i) => x - (b[i] ?? 0)).find((d) => d !== 0) ?? 0;
  parsed.sort((a, b) => cmp(b.v, a.v));
  return parsed[0]?.name ?? null;
}

const inside = (p: string, root: string): boolean => p === root || p.startsWith(`${root}${path.sep}`);

/** Copies a tree as real files. A linked file is copied only when it resolves inside `root`, and a linked folder never is, so no link reaches out of the plugin or loops. */
export function copyTree(src: string, dest: string, root: string): void {
  const link = fs.lstatSync(src).isSymbolicLink();
  if (link && !inside(fs.realpathSync(src), root)) return;
  const st = fs.statSync(src);
  if (st.isDirectory() && !link) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dest, name), root);
  } else if (st.isFile()) {
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, st.mode & 0o755);
  }
}

export const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** Plugin hooks and servers run outside the sandbox, so a build keeps only the plugin's own PreToolUse guards, and no MCP or LSP server. */
function stripToGuards(plugin: string): void {
  for (const name of ['.mcp.json', '.lsp.json']) fs.rmSync(path.join(plugin, name), { force: true });
  const manifest = path.join(plugin, '.claude-plugin', 'plugin.json');
  if (fs.existsSync(manifest)) {
    const { hooks: _hooks, mcpServers: _mcp, lspServers: _lsp, ...rest } = readJson(manifest) ?? {};
    fs.writeFileSync(manifest, JSON.stringify(rest, null, 2));
  }
  const hooksFile = path.join(plugin, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksFile)) return;
  const config = readJson(hooksFile);
  const events = config?.hooks as Record<string, unknown> | undefined;
  if (!config || !events || typeof events !== 'object') {
    fs.rmSync(hooksFile);
    return;
  }
  const kept = events.PreToolUse === undefined ? {} : { PreToolUse: events.PreToolUse };
  fs.writeFileSync(hooksFile, JSON.stringify({ ...config, hooks: kept }, null, 2));
}

export const listed = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** Replaces `dest` with a stripped copy of `source`, or of its listed skills alone under a manifest naming it. */
export function copyPluginTree(source: string, dest: string, only?: { name: string; skills: readonly string[] }): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const fresh = `${dest}.new`;
  const old = `${dest}.old`;
  fs.rmSync(fresh, { recursive: true, force: true });
  const real = fs.realpathSync(source);
  if (only) {
    fs.mkdirSync(path.join(fresh, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(fresh, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: only.name }, null, 2));
    for (const skill of only.skills) copyTree(path.join(real, 'skills', skill), path.join(fresh, 'skills', skill), real);
  } else {
    copyTree(real, fresh, real);
  }
  stripToGuards(fresh);
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(dest)) fs.renameSync(dest, old);
  fs.renameSync(fresh, dest);
  fs.rmSync(old, { recursive: true, force: true });
}

/** Replaces `dest` with the newest bodhi plugin installed for the account, and returns the version copied. */
export function copyBodhiPlugin(configDir: string, dest: string): string {
  const cache = path.join(configDir, ...BODHI_PLUGIN_CACHE);
  const version = newestVersion(listed(cache));
  if (!version) throw new PluginUnavailable(`no bodhi plugin is installed under ${cache}`);
  copyPluginTree(path.join(cache, version), dest);
  return version;
}

/** Every plugin the account has installed or enabled, turned off, so a build loads only its own copy. */
export function installedPluginsOff(configDir: string): Record<string, false> {
  const installed = readJson(path.join(configDir, 'plugins', 'installed_plugins.json'))?.plugins;
  const enabled = readJson(path.join(configDir, 'settings.json'))?.enabledPlugins;
  const names = [installed, enabled].flatMap((o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : []));
  return Object.fromEntries([...new Set(names)].map((name) => [name, false]));
}
