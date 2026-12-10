/**
 * Finding a real gh for the app to run. A Mac app launched by launchd gets a
 * PATH without Homebrew.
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

/** An absolute gh, searching PATH then Homebrew and /usr/local; null when there is none. */
export function absoluteGh(configured: string, pathEnv: string | undefined, isExec: (file: string) => boolean = canExec): string | null {
  if (path.isAbsolute(configured)) return configured;
  const dirs = [...(pathEnv ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d)), ...GH_FALLBACK_DIRS];
  for (const dir of dirs) {
    const gh = path.join(path.resolve(dir), configured);
    if (isExec(gh)) return gh;
  }
  return null;
}
