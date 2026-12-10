import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';

const DONE_PREF = 'legacyCrewFilesRemoved';
const TRIES_PREF = 'legacyCrewFilesTries';
const MAX_TRIES = 3;

export interface LegacyCrewFilesDeps {
  dirs: string[];
  getPref(key: string): string | null;
  setPref(key: string, value: string): void;
  /** Unregisters the BodhiCrew WSL distro, whose disk sits in one of `dirs`; absent off Windows. */
  unregisterDistro?: () => Promise<void>;
  rm?: (dir: string) => Promise<void>;
}

/** Folders only the removed Crew feature wrote: hire clones and notes, builds, and on Windows its distro, downloads and backups. */
export function crewLeftoverDirs(userData: string, localAppData: string | undefined): string[] {
  const dirs = [path.join(userData, 'crew'), path.join(userData, 'crew-knowledge')];
  if (localAppData) dirs.push(path.join(localAppData, 'Bodhilander', 'crew'));
  return dirs;
}

export function unregisterBodhiCrew(): Promise<void> {
  // A machine that never set Crew up has no distro; the non-zero exit is expected there.
  return new Promise((resolve) => {
    execFile('wsl.exe', ['--unregister', 'BodhiCrew'], { timeout: 60_000, windowsHide: true }, () => resolve());
  });
}

/** Deletes Crew's leftover folders off the startup path; gives up after a few failed launches. */
export async function removeLegacyCrewFiles(deps: LegacyCrewFilesDeps): Promise<void> {
  if (deps.getPref(DONE_PREF) === 'true') return;
  const tries = Number(deps.getPref(TRIES_PREF) ?? '0') + 1;
  deps.setPref(TRIES_PREF, String(tries));

  const rm = deps.rm ?? ((dir: string) => fs.promises.rm(dir, { recursive: true, force: true }));
  let failed = 0;
  if (deps.unregisterDistro) await deps.unregisterDistro();
  for (const dir of deps.dirs) {
    try {
      await rm(dir);
    } catch (e) {
      failed++;
      log.warn(`[Crew cleanup] could not remove ${dir}:`, (e as Error).message);
    }
  }

  if (failed === 0 || tries >= MAX_TRIES) {
    deps.setPref(DONE_PREF, 'true');
    if (failed > 0) log.warn(`[Crew cleanup] giving up after ${tries} launches; delete the folders above by hand`);
  }
}
