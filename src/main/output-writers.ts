/**
 * Which processes are writing a background task's output file (#482).
 *
 * POSIX: `lsof` names the holders of the file. Windows: the Restart Manager
 * (rstrtmgr.dll, built in) lists the processes holding it, each with its start
 * time. The agent also holds the file open, to read it, so a holder that
 * started before the file was created is not its writer and is left alone.
 */
import { execFile } from 'child_process';
import * as path from 'path';

/** Clock slack between a file's creation time and its writer's start time. */
export const BIRTH_SLACK_MS = 1_000;

export interface Holder {
  pid: number;
  startMs: number;
}

/** Holders that started at or after the file was created, minus the app itself and the session's pty. */
export function pickHolders(holders: Holder[], birthMs: number, exclude: Array<number | null>, slackMs = BIRTH_SLACK_MS): number[] {
  const skip = new Set(exclude.filter((n): n is number => n !== null));
  const pids = new Set<number>();
  for (const h of holders) {
    if (!Number.isInteger(h.pid) || h.pid <= 4 || skip.has(h.pid)) continue;
    if (h.startMs < birthMs - slackMs) continue;
    pids.add(h.pid);
  }
  return [...pids];
}

/** Runs a command. `okCodes` are exit codes that are an answer, not a failure; any other failure rejects, so the caller can log it. */
function run(cmd: string, args: string[], env?: NodeJS.ProcessEnv, okCodes: number[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env },
      (err, stdout) => {
        if (err && !(typeof err.code === 'number' && okCodes.includes(err.code) && !stdout)) {
          reject(new Error(`${path.basename(cmd)} failed: ${err.message}`));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/** Pids that hold the file open for writing, from `lsof -F pa` (p<pid> then a<mode> lines). */
export function parseLsofWriters(out: string): number[] {
  const pids = new Set<number>();
  let pid = 0;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('a') && /[wu]/.test(line.slice(1)) && Number.isInteger(pid) && pid > 1) pids.add(pid);
  }
  return [...pids];
}

/** C# for PowerShell's Add-Type: `<pid> <start ms since 1970>` for each process holding the file in BODHI_RM_FILE. Raw, so C# gets its own `\n`; FILETIME is named in full, as .NET has two. */
const RESTART_MANAGER_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class BodhiRm {
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svc);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, out uint reasons);
  public static string Holders(string file) {
    uint h; var key = new StringBuilder(33);
    int rc = RmStartSession(out h, 0, key);
    if (rc != 0) throw new Exception("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(h, 1, new[] { file }, 0, null, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources " + rc);
      uint needed = 0, count = 0, reasons;
      var info = new RM_PROCESS_INFO[0];
      for (int i = 0; i < 5; i++) {
        rc = RmGetList(h, out needed, ref count, info, out reasons);
        if (rc == 0) break;
        if (rc != 234) throw new Exception("RmGetList " + rc);
        count = needed; info = new RM_PROCESS_INFO[needed];
      }
      if (rc != 0) throw new Exception("RmGetList " + rc);
      var sb = new StringBuilder();
      for (int i = 0; i < count; i++) {
        var t = info[i].Process.ProcessStartTime;
        long ft = ((long)(uint)t.dwHighDateTime << 32) | (uint)t.dwLowDateTime;
        sb.Append(info[i].Process.dwProcessId).Append(' ').Append(ft / 10000 - 11644473600000L).Append('\n');
      }
      return sb.ToString();
    } finally { RmEndSession(h); }
  }
}`;

/** The PowerShell command, base64 UTF-16LE for -EncodedCommand (no quoting to get wrong). */
export function restartManagerCommand(): string {
  const script = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${RESTART_MANAGER_CS.trim()}\n'@\n[Console]::Out.Write([BodhiRm]::Holders($env:BODHI_RM_FILE))`;
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** `<pid> <startMs>` lines from the script above. */
export function parseHolders(out: string): Holder[] {
  const rows: Holder[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\d+) (-?\d+)$/.exec(line.trim());
    if (m) rows.push({ pid: Number(m[1]), startMs: Number(m[2]) });
  }
  return rows;
}

export async function findWriters(file: string, ptyPid: number | null, birthMs: number): Promise<number[]> {
  if (process.platform !== 'win32') {
    // lsof exits 1 when nothing holds the file: that is an answer, not a failure.
    const out = await run('lsof', ['-F', 'pa', '--', file], undefined, [1]);
    return parseLsofWriters(out).filter(n => n !== process.pid && n !== ptyPid);
  }
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = await run(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', restartManagerCommand()], { BODHI_RM_FILE: file });
  return pickHolders(parseHolders(out), birthMs, [process.pid, ptyPid]);
}

/** Kill one writer (on Windows with what it started). Rejects when Windows refuses, so nothing is reported stopped that is not. */
export async function killWriter(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    // 128: no such process, so it is gone already.
    await new Promise<void>((resolve, reject) => {
      execFile(taskkill, ['/F', '/T', '/PID', String(pid)], { timeout: 15_000, windowsHide: true }, err =>
        err && err.code !== 128 ? reject(new Error(`taskkill failed: ${err.message}`)) : resolve());
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
}
