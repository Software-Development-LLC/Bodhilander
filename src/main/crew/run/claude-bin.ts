import { posix as path } from 'path';

/** Where the Claude installers put `claude` when the app's PATH does not name it. */
const FALLBACK_DIRS = (home: string) => [path.join(home, '.local/bin'), path.join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin'];

/**
 * The absolute path a run launches. A run's PATH drops the home folder, so a
 * bare name would miss a `claude` installed there; an absolute one is also
 * what lets its folder be re-opened to the sandbox.
 */
export function absoluteBin(configured: string, pathValue: string | undefined, home: string, runnable: (file: string) => boolean): string {
  if (path.isAbsolute(configured) || configured.includes('/')) return configured;
  const dirs = [...(pathValue ?? '').split(':').filter((d) => path.isAbsolute(d)), ...FALLBACK_DIRS(home)];
  for (const dir of dirs) {
    const file = path.join(dir, configured);
    if (runnable(file)) return file;
  }
  return configured;
}
