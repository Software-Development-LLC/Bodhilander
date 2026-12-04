import * as fs from 'fs';
import log from 'electron-log';

/** A directory's entries, or none when it cannot be read; a missing one is expected on a fresh install. */
export function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') log.debug('[Crew] nothing to list at', dir);
    else log.warn('[Crew] could not list', dir, code, err);
    return [];
  }
}
