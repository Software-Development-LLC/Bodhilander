/**
 * Stops a background task whose output file grows without limit (#482).
 *
 * Claude Code writes each background task's output to
 * `<tmp>/claude/<project hash>/<claude session id>/tasks/<task id>.output`.
 * A command stuck in a print loop once grew three of those files to 375 GB in
 * three days; nothing noticed. This watchdog lists those `tasks` folders every
 * tick and, when a file passes the hard cap or keeps growing faster than the
 * allowed rate for the whole window, kills the writer and tells the user.
 *
 * Scope and cost: only sessions Bodhilander started are looked at (matched by
 * the Claude session id in the path). Only directories are listed, never
 * followed through a link: session scratchpads hold junctions into worktree
 * `node_modules`. Every filesystem, process and clock effect is injected so the
 * decision logic is tested without a disk.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface WatchdogConfig {
  enabled: boolean;
  /** A file bigger than this is stopped at once. */
  capBytes: number;
  /** Growth above this many bytes per second counts as runaway... */
  rateBytesPerSec: number;
  /** ...once it has lasted this long. */
  windowMs: number;
  intervalMs: number;
}

export const DEFAULT_CONFIG: WatchdogConfig = {
  enabled: true,
  capBytes: 2 * 1024 ** 3,
  rateBytesPerSec: 10 * 1024 ** 2,
  windowMs: 60_000,
  intervalMs: 30_000,
};

const MB = 1024 ** 2;
export const HEAD_BYTES = 2048;
/** What is left of a stopped file: enough to read the cause, not enough to matter. */
export const KEEP_BYTES = 64 * 1024;

/** Preference keys (see `readConfig`). Values: MB, MB/s, seconds, seconds; enabled is 'false' to turn off. */
export const PREF_KEYS = {
  enabled: 'outputWatchdogEnabled',
  capMb: 'outputWatchdogCapMb',
  rateMbPerSec: 'outputWatchdogRateMbPerSec',
  windowSec: 'outputWatchdogWindowSec',
  intervalSec: 'outputWatchdogIntervalSec',
} as const;

function positive(raw: string | null, fallback: number, unit: number): number {
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n * unit : fallback;
}

/** Thresholds from preferences; anything missing or not a positive number keeps its default. */
export function readConfig(get: (key: string) => string | null): WatchdogConfig {
  return {
    enabled: get(PREF_KEYS.enabled) !== 'false',
    capBytes: positive(get(PREF_KEYS.capMb), DEFAULT_CONFIG.capBytes, MB),
    rateBytesPerSec: positive(get(PREF_KEYS.rateMbPerSec), DEFAULT_CONFIG.rateBytesPerSec, MB),
    windowMs: positive(get(PREF_KEYS.windowSec), DEFAULT_CONFIG.windowMs, 1000),
    intervalMs: positive(get(PREF_KEYS.intervalSec), DEFAULT_CONFIG.intervalMs, 1000),
  };
}

export interface OutputFile {
  file: string;
  claudeSessionId: string;
  taskId: string;
  size: number;
  birthMs: number;
}

export interface KnownSession {
  /** Bodhilander's own session id. */
  id: string;
  claudeSessionId: string;
  name: string;
  /** Pid of the session's pty, the root of everything it started; null when not running. */
  ptyPid: number | null;
}

export interface Stopped {
  session: KnownSession;
  taskId: string;
  file: string;
  size: number;
  reason: 'cap' | 'rate' | 'writer-unknown';
  head: string;
  killed: number[];
}

export interface WatchdogDeps {
  config: () => WatchdogConfig;
  sessions: () => KnownSession[];
  list: (known: Set<string>) => OutputFile[];
  now: () => number;
  /** Pids writing `file`, among the descendants of `ptyPid`. */
  findWriters: (file: string, ptyPid: number | null, birthMs: number) => Promise<number[]>;
  kill: (pid: number) => void;
  readHead: (file: string) => string;
  truncate: (file: string, bytes: number) => void;
  notify: (stopped: Stopped) => void;
  log: (message: string) => void;
}

interface Seen {
  size: number;
  at: number;
  /** When growth first went over the rate, or null. */
  fastSince: number | null;
  /** Size when it was last acted on, so one runaway gives one notice. */
  stoppedAt: number | null;
}

export class OutputWatchdog {
  private readonly seen = new Map<string, Seen>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: WatchdogDeps) {}

  start(): void {
    if (this.timer) return;
    const loop = (): void => {
      const delay = this.deps.config().intervalMs;
      this.timer = setTimeout(() => {
        void this.tick().finally(loop);
      }, delay);
      this.timer.unref?.();
    };
    loop();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One scan. Never throws: a failed scan must not take the app with it. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const config = this.deps.config();
      if (!config.enabled) {
        this.seen.clear();
        return;
      }
      const sessions = this.deps.sessions().filter(s => s.claudeSessionId);
      const bySid = new Map(sessions.map(s => [s.claudeSessionId, s]));
      const files = this.deps.list(new Set(bySid.keys()));
      const now = this.deps.now();
      const alive = new Set<string>();
      for (const f of files) {
        alive.add(f.file);
        const reason = this.judge(f, now, config);
        const session = bySid.get(f.claudeSessionId);
        if (reason && session) await this.stopIt(f, session, reason);
      }
      for (const key of [...this.seen.keys()]) if (!alive.has(key)) this.seen.delete(key);
    } catch (err) {
      this.deps.log(`output watchdog scan failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private judge(f: OutputFile, now: number, c: WatchdogConfig): 'cap' | 'rate' | null {
    const prev = this.seen.get(f.file);
    const entry: Seen = { size: f.size, at: now, fastSince: null, stoppedAt: prev?.stoppedAt ?? null };
    this.seen.set(f.file, entry);

    // Already dealt with: only act again if it grew well past where we left it.
    if (entry.stoppedAt !== null && f.size <= entry.stoppedAt + MB) return null;
    if (f.size > c.capBytes) return 'cap';
    if (!prev || now <= prev.at) return null;

    const rate = ((f.size - prev.size) * 1000) / (now - prev.at);
    if (rate > c.rateBytesPerSec) {
      entry.fastSince = prev.fastSince ?? prev.at;
      if (now - entry.fastSince >= c.windowMs) return 'rate';
    }
    return null;
  }

  private async stopIt(f: OutputFile, session: KnownSession, reason: 'cap' | 'rate'): Promise<void> {
    const entry = this.seen.get(f.file);
    const head = this.safeHead(f.file);
    let killed: number[] = [];
    try {
      const writers = await this.deps.findWriters(f.file, session.ptyPid, f.birthMs);
      for (const pid of writers) {
        try {
          this.deps.kill(pid);
          killed.push(pid);
        } catch (err) {
          this.deps.log(`output watchdog could not kill ${pid}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      killed = [];
      this.deps.log(`output watchdog could not find the writer of ${f.file}: ${(err as Error).message}`);
    }
    if (killed.length > 0) {
      try {
        this.deps.truncate(f.file, KEEP_BYTES);
      } catch {
        // Held open on Windows or already gone: the writer is dead, the size is only a size.
      }
    }
    if (entry) {
      entry.stoppedAt = f.size;
      entry.fastSince = null;
    }
    const stopped: Stopped = {
      session,
      taskId: f.taskId,
      file: f.file,
      size: f.size,
      reason: killed.length > 0 ? reason : 'writer-unknown',
      head,
      killed,
    };
    this.deps.log(
      `output watchdog: ${f.taskId} (${session.name}) ${f.size} bytes, ${reason}, killed [${killed.join(',')}]`,
    );
    this.deps.notify(stopped);
  }

  private safeHead(file: string): string {
    try {
      return this.deps.readHead(file);
    } catch {
      return '';
    }
  }
}

/** `<tmp>/claude`, where Claude Code keeps task output. */
export function outputRoot(tmp: string = os.tmpdir()): string {
  return path.join(tmp, 'claude');
}

/**
 * The `.output` files of the given Claude sessions. Lists directories only
 * (a Dirent from readdir does not follow links) and lstat's each file, so a
 * junction or symlink anywhere on the path is skipped, not entered.
 */
export function listOutputFiles(root: string, known: Set<string>): OutputFile[] {
  const out: OutputFile[] = [];
  if (known.size === 0) return out;
  for (const hash of dirs(root)) {
    const hashDir = path.join(root, hash);
    for (const sid of dirs(hashDir)) {
      if (!known.has(sid)) continue;
      const tasks = path.join(hashDir, sid, 'tasks');
      let names: string[];
      try {
        names = fs.readdirSync(tasks);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.output')) continue;
        const file = path.join(tasks, name);
        try {
          const st = fs.lstatSync(file);
          if (!st.isFile()) continue;
          out.push({ file, claudeSessionId: sid, taskId: name.slice(0, -'.output'.length), size: st.size, birthMs: st.birthtimeMs });
        } catch {
          // Gone between the listing and the stat.
        }
      }
    }
  }
  return out;
}

function dirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.isSymbolicLink())
      .map(e => e.name);
  } catch {
    return [];
  }
}

export function readHead(file: string, bytes = HEAD_BYTES): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Notification text: session, task, size, and the first lines of the file. */
export function describe(s: Stopped): { title: string; body: string } {
  const mb = (s.size / MB).toFixed(s.size >= 1024 ** 3 ? 0 : 1);
  const lines = s.head.split(/\r?\n/).filter(l => l.trim()).slice(0, 3).map(l => l.slice(0, 120)).join(' | ');
  const what =
    s.reason === 'writer-unknown'
      ? `could not find the process writing it; delete ${s.file}`
      : s.reason === 'cap'
        ? 'stopped: over the size cap'
        : 'stopped: growing too fast';
  return {
    title: `Background task output stopped: ${s.session.name}`,
    body: `Task ${s.taskId} is ${mb} MB, ${what}. Starts: ${lines || '(empty)'}`,
  };
}
