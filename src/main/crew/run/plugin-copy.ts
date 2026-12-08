/**
 * The installed bodhi plugin, copied where a build's sandbox can read it: runs
 * may not read the Claude account folder the plugin is installed in.
 */
import * as fs from 'fs';
import * as path from 'path';

export const BODHI_PLUGIN_CACHE = ['plugins', 'cache', 'bodhi-marketplace', 'bodhi'];
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** A build cannot run team-up without it, so the run is held rather than started. */
export class PluginUnavailable extends Error {}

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
function copyTree(src: string, dest: string, root: string): void {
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

const listed = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** Replaces `dest` with the newest bodhi plugin installed for the account, and returns the version copied. */
export function copyBodhiPlugin(configDir: string, dest: string): string {
  const cache = path.join(configDir, ...BODHI_PLUGIN_CACHE);
  const version = newestVersion(listed(cache));
  if (!version) throw new PluginUnavailable(`no bodhi plugin is installed under ${cache}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const fresh = `${dest}.new`;
  const old = `${dest}.old`;
  fs.rmSync(fresh, { recursive: true, force: true });
  const source = fs.realpathSync(path.join(cache, version));
  copyTree(source, fresh, source);
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(dest)) fs.renameSync(dest, old);
  fs.renameSync(fresh, dest);
  fs.rmSync(old, { recursive: true, force: true });
  return version;
}
