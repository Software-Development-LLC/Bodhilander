import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';

const DONE_PREF = 'legacyCrewFilesRemoved';
const TRIES_PREF = 'legacyCrewFilesTries';
const MAX_TRIES = 3;
const DISTRO = 'BodhiCrew';

export type UnregisterResult = 'done' | 'absent' | 'failed';
export type CleanupAnswer = 'delete' | 'keep' | 'later';

export interface LegacyCrewFilesDeps {
  dirs: string[];
  getPref(key: string): string | null;
  setPref(key: string, value: string): void;
  /** Unregisters the BodhiCrew WSL distro, whose disk sits in `distroDir`; absent off Windows. */
  unregisterDistro?: () => Promise<UnregisterResult>;
  distroDir?: string;
  rm?: (dir: string) => Promise<void>;
  exists?: (dir: string) => Promise<boolean>;
  /** Asks before anything is deleted, naming what is there; 'later' asks again next launch. */
  confirm: (present: string[]) => Promise<CleanupAnswer>;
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

/** The distro folder only on Windows, where Crew kept one; Crew fell back to userData without LOCALAPPDATA. */
export function crewDistroDirFor(platform: string, localAppData: string | undefined, userData: string): string | undefined {
  return platform === 'win32' ? crewDistroDir(localAppData ?? userData) : undefined;
}

/** A Windows system tool's exit code (null when it is missing, -1 when it timed out) and its stdout. */
export type RunTool = (exe: string, args: string[]) => Promise<{ code: number | null; out: string }>;

const system32 = (exe: string) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);

function exitCode(err: Error | null): number | null {
  if (!err) return 0;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return null;
  return typeof code === 'number' ? code : -1;
}

const runTool: RunTool = (exe, args) =>
  new Promise((resolve) => {
    execFile(system32(exe), args, { timeout: 60_000, windowsHide: true }, (err, stdout) => {
      resolve({ code: exitCode(err), out: stdout });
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
  if (unregister.code === 0) return 'done';
  if (unregister.code === null) return 'absent';
  // WSL records each distro's name under Lxss; any answer but a clean listing keeps the disk.
  const lxss = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';
  const names = await run('reg.exe', ['query', lxss, '/s', '/v', 'DistributionName']);
  if (names.code !== 0) return 'failed';
  return new RegExp(`DistributionName\\s+REG_SZ\\s+${DISTRO}\\s*$`, 'mi').test(names.out) ? 'failed' : 'absent';
}

/** Deletes Crew's leftover folders once the user agrees, off the startup path; gives up after a few failed launches. */
export async function removeLegacyCrewFiles(deps: LegacyCrewFilesDeps): Promise<void> {
  if (deps.getPref(DONE_PREF) === 'true') return;
  const exists = deps.exists ?? ((dir: string) => fs.promises.access(dir).then(() => true, () => false));
  const all = [...deps.dirs, ...(deps.distroDir ? [deps.distroDir] : [])];
  const present: string[] = [];
  for (const dir of all) if (await exists(dir)) present.push(dir);
  if (present.length === 0) {
    deps.setPref(DONE_PREF, 'true');
    return;
  }

  const answer = await deps.confirm(present);
  if (answer === 'later') return;
  if (answer === 'keep') {
    deps.setPref(DONE_PREF, 'true');
    return;
  }

  const tries = Number(deps.getPref(TRIES_PREF) ?? '0') + 1;
  deps.setPref(TRIES_PREF, String(tries));
  const rm = deps.rm ?? ((dir: string) => fs.promises.rm(dir, { recursive: true, force: true }));
  const unregistered = deps.unregisterDistro ? await deps.unregisterDistro() : 'absent';
  const left: string[] = [];
  for (const dir of present) {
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

/** What the confirmation says is in the folders, naming WSL only where a distro folder is present. */
export function describeCrewLeftovers(present: string[], distroDir: string | undefined): string {
  const parts = ['hire clones (including any commits that were never pushed)', 'work folders', 'builds'];
  if (distroDir && present.includes(distroDir)) parts.push('the BodhiCrew WSL distro and its saved backups');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
