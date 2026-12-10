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
  /** Unregisters the BodhiCrew WSL distro, whose disk sits in `distroDir`; absent off Windows. */
  unregisterDistro?: () => Promise<UnregisterResult>;
  distroDir?: string;
  rm?: (dir: string) => Promise<void>;
}

/** Folders only the removed Crew feature wrote: hire clones and notes, builds, and on Windows its distro, downloads and backups. */
export function crewLeftoverDirs(userData: string, localAppData: string | undefined): string[] {
  const dirs = [path.join(userData, 'crew'), path.join(userData, 'crew-knowledge')];
  if (localAppData) dirs.push(path.join(localAppData, 'Bodhilander', 'crew'));
  return dirs;
}

export type UnregisterResult = 'done' | 'absent' | 'failed';

const DISTRO = 'BodhiCrew';
const wslExe = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');

function wsl(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(wslExe(), args, { timeout: 60_000, windowsHide: true, encoding: 'buffer' }, (err, stdout) => {
      // wsl.exe writes UTF-16LE unless WSL_UTF8 is set.
      const out = stdout.includes(0) ? stdout.toString('utf16le') : stdout.toString('utf8');
      resolve({ code: err ? 1 : 0, out });
    });
  });
}

async function holdsDisk(dir: string): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(dir, { recursive: true });
    return entries.some((e) => String(e).toLowerCase().endsWith('.vhdx'));
  } catch {
    return false;
  }
}

/** Unregisters BodhiCrew if its disk is still in `distroDir`; 'failed' means the disk must be left alone. */
export async function unregisterBodhiCrew(distroDir: string): Promise<UnregisterResult> {
  if (!(await holdsDisk(distroDir))) return 'absent';
  if ((await wsl(['--unregister', DISTRO])).code === 0) return 'done';
  const list = await wsl(['--list', '--quiet']);
  if (list.code !== 0) return 'failed';
  const names = list.out.replace(/\0/g, '').split(/\r?\n/).map((n) => n.trim());
  return names.includes(DISTRO) ? 'failed' : 'absent';
}

/** Deletes Crew's leftover folders off the startup path; gives up after a few failed launches. */
export async function removeLegacyCrewFiles(deps: LegacyCrewFilesDeps): Promise<void> {
  if (deps.getPref(DONE_PREF) === 'true') return;
  const tries = Number(deps.getPref(TRIES_PREF) ?? '0') + 1;
  deps.setPref(TRIES_PREF, String(tries));

  const rm = deps.rm ?? ((dir: string) => fs.promises.rm(dir, { recursive: true, force: true }));
  let failed = 0;
  const unregistered = deps.unregisterDistro ? await deps.unregisterDistro() : 'absent';
  for (const dir of deps.dirs) {
    if (dir === deps.distroDir && unregistered === 'failed') {
      failed++;
      log.warn(`[Crew cleanup] could not unregister ${DISTRO}; keeping ${dir} so its disk survives`);
      continue;
    }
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
