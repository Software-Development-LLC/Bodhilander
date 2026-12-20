/**
 * Which processes are writing a background task's output file (#482).
 *
 * POSIX: `lsof -t` names the holders of the file. Windows has no such tool
 * without a download, so it falls back to the descendants of the session's pty
 * that were started within seconds of the file being created: the task's shell
 * and its children are born with the file, while the agent itself is older.
 */
import { execFile } from 'child_process';
import * as path from 'path';

/** How far from the file's creation a process may start and still be its writer. */
export const BIRTH_SLACK_MS = 15_000;

export interface ProcRow {
  pid: number;
  ppid: number;
  startMs: number;
}

/** Descendants of `root` (not `root`) started within the slack of `birthMs`. */
export function pickWriters(rows: ProcRow[], root: number, birthMs: number, slackMs = BIRTH_SLACK_MS): number[] {
  const kids = new Map<number, ProcRow[]>();
  for (const r of rows) {
    const list = kids.get(r.ppid) ?? [];
    list.push(r);
    kids.set(r.ppid, list);
  }
  const found: number[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    for (const k of kids.get(queue.shift() as number) ?? []) {
      if (seen.has(k.pid)) continue;
      seen.add(k.pid);
      queue.push(k.pid);
      if (Math.abs(k.startMs - birthMs) <= slackMs) found.push(k.pid);
    }
  }
  return found;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      // lsof exits 1 when nothing holds the file: that is an answer, not a failure.
      resolve(err && !stdout ? '' : String(stdout));
    });
  });
}

/** Pids that hold the file open for writing, from `lsof -F pa` (p<pid> then a<mode> lines). */
export function parseLsofWriters(out: string): number[] {
  const pids: number[] = [];
  let pid = 0;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('a') && /[wu]/.test(line.slice(1)) && Number.isInteger(pid) && pid > 1) pids.push(pid);
  }
  return pids;
}

export async function findWriters(file: string, ptyPid: number | null, birthMs: number): Promise<number[]> {
  if (process.platform !== 'win32') {
    return parseLsofWriters(await run('lsof', ['-F', 'pa', '--', file])).filter(n => n !== process.pid && n !== ptyPid);
  }
  if (!ptyPid) return [];
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script =
    '$ErrorActionPreference="Stop";' +
    'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; ' +
    'startMs=[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress';
  const out = await run(ps, ['-NoProfile', '-NonInteractive', '-Command', script]);
  if (!out.trim()) return [];
  const parsed = JSON.parse(out) as ProcRow | ProcRow[];
  return pickWriters(Array.isArray(parsed) ? parsed : [parsed], ptyPid, birthMs);
}

/** Kill one writer and what it started. */
export function killWriter(pid: number): void {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/F', '/T', '/PID', String(pid)], () => undefined);
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
}
