/**
 * Finding a real gh for the app to run. A Mac app launched by launchd gets a
 * PATH without Homebrew, and a Crew run's PATH puts the gh shim first.
 */
import * as fs from 'fs';
import * as path from 'path';

function canExec(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

const GH_FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/** The folder holding Crew's gh shim: the sources in dev, the extra resources when packaged. */
export function crewShimDir(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  const { app } = require('electron') as typeof import('electron');
  return app.isPackaged ? path.join(process.resourcesPath, 'crew', 'gh-shim') : path.join(app.getAppPath(), 'resources', 'crew', 'gh-shim');
}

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

/** An absolute gh outside the skipped folders, with Homebrew and /usr/local after PATH; null when there is none. */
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
