import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';

const DONE_PREF = 'legacyCrewFilesRemoved';
const TRIES_PREF = 'legacyCrewFilesTries';
const MAX_TRIES = 3;
const DISTRO = 'BodhiCrew';

export type UnregisterResult = 'done' | 'absent' | 'failed';

export interface LegacyCrewFilesDeps {
  dirs: string[];
  getPref(key: string): string | null;
  setPref(key: string, value: string): void;
  /** Unregisters the BodhiCrew WSL distro, whose disk sits in `distroDir`; absent off Windows. */
  unregisterDistro?: () => Promise<UnregisterResult>;
  distroDir?: string;
  rm?: (dir: string) => Promise<void>;
  /** Tells the user once that the cleanup gave up, naming what is left. */
  notifyGaveUp?: (left: string[]) => void;
}

/** Folders only the removed Crew feature wrote in app data: hire clones and notes, builds, knowledge. */
export function crewLeftoverDirs(userData: string): string[] {
  return [path.join(userData, 'crew'), path.join(userData, 'crew-knowledge')];
}

/** Where Crew kept the BodhiCrew distro's disk, its downloads and Repair's backups on Windows. */
export function crewDistroDir(localAppData: string): string {
  return path.join(localAppData, 'Bodhilander', 'crew');
}

/** Exit code of a Windows system tool, or null when it is missing. */
export type RunTool = (exe: string, args: string[]) => Promise<number | null>;

const system32 = (exe: string) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);

const runTool: RunTool = (exe, args) =>
  new Promise((resolve) => {
    execFile(system32(exe), args, { timeout: 60_000, windowsHide: true }, (err) => {
      if (!err) return resolve(0);
      const code = (err as NodeJS.ErrnoException).code;
      resolve(code === 'ENOENT' ? null : typeof code === 'number' ? code : 1);
    });
  });

async function holdsDisk(dir: string): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(dir, { recursive: true });
    return entries.some((e) => String(e).toLowerCase().endsWith('.vhdx'));
  } catch {
    return false;
  }
}

/** Unregisters BodhiCrew if its disk is still in `distroDir`; 'failed' means the disk must be left alone. */
export async function unregisterBodhiCrew(distroDir: string, run: RunTool = runTool): Promise<UnregisterResult> {
  if (!(await holdsDisk(distroDir))) return 'absent';
  const unregister = await run('wsl.exe', ['--unregister', DISTRO]);
  if (unregister === 0) return 'done';
  if (unregister === null) return 'absent';
  // WSL records each distro under Lxss; reg.exe exits 1 when no entry names BodhiCrew.
  const lxss = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';
  const found = await run('reg.exe', ['query', lxss, '/s', '/f', DISTRO, '/d', '/e']);
  return found === 0 ? 'failed' : 'absent';
}

/** Deletes Crew's leftover folders off the startup path; gives up after a few failed launches. */
export async function removeLegacyCrewFiles(deps: LegacyCrewFilesDeps): Promise<void> {
  if (deps.getPref(DONE_PREF) === 'true') return;
  const tries = Number(deps.getPref(TRIES_PREF) ?? '0') + 1;
  deps.setPref(TRIES_PREF, String(tries));

  const rm = deps.rm ?? ((dir: string) => fs.promises.rm(dir, { recursive: true, force: true }));
  const unregistered = deps.unregisterDistro ? await deps.unregisterDistro() : 'absent';
  const left: string[] = [];
  for (const dir of [...deps.dirs, ...(deps.distroDir ? [deps.distroDir] : [])]) {
    if (dir === deps.distroDir && unregistered === 'failed') {
      left.push(dir);
      log.warn(`[Crew cleanup] could not unregister ${DISTRO}; keeping ${dir} so its disk survives`);
      continue;
    }
    try {
      await rm(dir);
    } catch (e) {
      left.push(dir);
      log.warn(`[Crew cleanup] could not remove ${dir}:`, (e as Error).message);
    }
  }

  if (left.length === 0 || tries >= MAX_TRIES) {
    deps.setPref(DONE_PREF, 'true');
    if (left.length > 0) {
      log.warn(`[Crew cleanup] giving up after ${tries} launches; delete by hand: ${left.join(', ')}`);
      deps.notifyGaveUp?.(left);
    }
  }
}
