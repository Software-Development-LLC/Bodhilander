/** The gateway's own git on this machine: no user or system config, no hooks, a token only by credential helper. */
import { spawn } from 'child_process';
import log from 'electron-log';
import * as fs from 'fs';
import * as path from 'path';
import { hirePaths } from '../run/scope';
import { BUNDLE_TOO_BIG, MAX_BUNDLE_BYTES, NO_BUNDLE, type GitDeps, type GitResult, type HeldBundle } from './git-relay';

const MAX_OUTPUT = 4 * 1024 * 1024;

/** The helper reads the token from the file CREW_TOKEN_FILE names, so neither is ever in argv. */
export const CREDENTIAL_ARGS = ['-c', 'credential.helper=', '-c', `credential.helper=!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat "$CREW_TOKEN_FILE")"; }; f`];

export function gitEnv(home: string, tokenFile?: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(tokenFile ? { CREW_TOKEN_FILE: tokenFile } : {}) };
}

/**
 * Renames the run's file out of the drop folder first, so the run can no longer swap it, then copies
 * at most `max` bytes of a regular file into `held`; a symlink, a FIFO or an oversize file is refused.
 */
export function takeDropFile(from: string, held: string, max = MAX_BUNDLE_BYTES): string | null {
  const moved = `${held}.in`;
  try {
    fs.renameSync(from, moved);
  } catch {
    return NO_BUNDLE;
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(moved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return NO_BUNDLE;
    if (st.size > max) return BUNDLE_TOO_BIG;
    const out = fs.openSync(held, 'wx', 0o600);
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let total = 0;
      for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) {
        total += n;
        if (total > max) return BUNDLE_TOO_BIG;
        fs.writeSync(out, buf, 0, n);
      }
    } finally {
      fs.closeSync(out);
    }
    return null;
  } catch {
    return NO_BUNDLE;
  } finally {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(moved, { recursive: true, force: true });
  }
}

function readCapped(file: string): { text: string; over: boolean } {
  const size = fs.statSync(file).size;
  if (size <= MAX_OUTPUT) return { text: fs.readFileSync(file, 'utf8'), over: false };
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_OUTPUT);
    return { text: buf.subarray(0, fs.readSync(fd, buf, 0, MAX_OUTPUT, 0)).toString('utf8'), over: true };
  } finally {
    fs.closeSync(fd);
  }
}

// A soft cap: output can run past it by what the process writes in one watch interval.
const WATCH_MS = 25;
export const OUTPUT_TOO_BIG = `git wrote more than ${MAX_OUTPUT / 1024 / 1024} MiB of output, so it was stopped.`;

const fileSize = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

/**
 * Once the child is running it must stay supervised, so a failed close is logged, never thrown; close(2) frees the
 * fd even when it errors. EBADF means other code closed an fd it does not own: seen only under bun test, never in Electron.
 */
function closeGiven(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch (err) {
    log.warn(`[Crew] closing a git output fd failed (${(err as NodeJS.ErrnoException).code ?? String(err)}); the run carries on`);
  }
}

/**
 * Output goes to files, not pipes, so the result waits only on the exit and never on a pipe's end-of-file.
 * The files are watched while it runs, and a process that writes past the cap is killed then, not at exit.
 */
export function runToFiles(cmd: string, args: string[], env: Record<string, string>, cwd: string, io: string, timeoutMs = 300_000): Promise<GitResult> {
  const [outFile, errFile] = [path.join(io, 'stdout'), path.join(io, 'stderr')];
  const out = fs.openSync(outFile, 'w', 0o600);
  const err = fs.openSync(errFile, 'w', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd, args, { env, cwd, stdio: ['ignore', out, err] });
  } finally {
    closeGiven(out);
    closeGiven(err);
  }
  return new Promise<GitResult>((resolve) => {
    let settled = false;
    let overflowed = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const watch = setInterval(() => {
      if (fileSize(outFile) <= MAX_OUTPUT && fileSize(errFile) <= MAX_OUTPUT) return;
      overflowed = true;
      child.kill('SIGKILL');
    }, WATCH_MS);
    const settle = (exit: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      const [o, e] = [readCapped(outFile), readCapped(errFile)];
      if (overflowed) return resolve({ code: 1, stdout: o.text, stderr: OUTPUT_TOO_BIG });
      resolve({ code: exit === 0 && !o.over && !e.over ? 0 : Math.max(exit ?? 1, 1), stdout: o.text, stderr: e.text });
    };
    child.once('error', () => settle(null));
    child.once('exit', (code) => settle(code));
  });
}

/** `secretsDir` sits in userData beside `crew`, where no run can read. */
export function hostGit(userData: string, gitPath: string): GitDeps {
  const secretsDir = path.join(userData, 'crew-secrets');
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  return {
    mirror: (hireId, repo) => path.join(hirePaths(userData, hireId).mirrors, ...repo.split('/')) + '.git',
    clonesRoot: (hireId) => hirePaths(userData, hireId).repos,
    resolve: (p) => fs.promises.realpath(p).catch(() => null),
    takeBundle: async (hireId, name): Promise<HeldBundle | { refused: string }> => {
      const dir = fs.mkdtempSync(path.join(secretsDir, 'bundle-'));
      const held = path.join(dir, 'push.bundle');
      const refused = takeDropFile(path.join(hirePaths(userData, hireId).drop, name), held);
      if (refused !== null) {
        fs.rmSync(dir, { recursive: true, force: true });
        return { refused };
      }
      return { path: held, release: async () => fs.rmSync(dir, { recursive: true, force: true }) };
    },
    exec: async (args, opts) => {
      const scratch = fs.mkdtempSync(path.join(secretsDir, 'git-'));
      const io = fs.mkdtempSync(path.join(secretsDir, 'io-'));
      try {
        let auth: string[] = ['-c', 'credential.helper='];
        let file: string | undefined;
        if (opts?.token !== undefined) {
          file = path.join(scratch, 'token');
          fs.writeFileSync(file, opts.token, { mode: 0o600 });
          auth = CREDENTIAL_ARGS;
        }
        return await runToFiles(gitPath, [...auth, ...args], gitEnv(scratch, file), scratch, io);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
        fs.rmSync(io, { recursive: true, force: true });
      }
    },
  };
}
