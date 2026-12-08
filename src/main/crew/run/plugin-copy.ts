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
  return parsed.sort((a, b) => cmp(b.v, a.v))[0]?.name ?? null;
}

/** Copies a tree as real files, following symlinks, so nothing in the copy points back into the account. */
function copyTree(src: string, dest: string): void {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dest, name));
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
  fs.rmSync(fresh, { recursive: true, force: true });
  copyTree(path.join(cache, version), fresh);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(fresh, dest);
  return version;
}
