/** The gateway's own git on this machine: no user or system config, no hooks, a token only by credential helper. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { hirePaths } from '../run/scope';
import { BUNDLE_TOO_BIG, MAX_BUNDLE_BYTES, NO_BUNDLE, type GitDeps, type GitResult, type HeldBundle } from './git-relay';

const MAX_OUTPUT = 4 * 1024 * 1024;

/** The helper reads the token from a file, so it is never in argv or in the environment `ps` can show. */
export function credentialArgs(file: string): string[] {
  if (file.includes("'")) throw new Error('the token file path cannot hold a quote');
  return ['-c', 'credential.helper=', '-c', `credential.helper=!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat '${file}')"; }; f`];
}

export function gitEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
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

/** `secretsDir` sits in userData beside `crew`, where no run can read. */
export function hostGit(userData: string, gitPath = 'git'): GitDeps {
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
      try {
        let auth: string[] = ['-c', 'credential.helper='];
        if (opts?.token !== undefined) {
          const file = path.join(scratch, 'token');
          fs.writeFileSync(file, opts.token, { mode: 0o600 });
          auth = credentialArgs(file);
        }
        return await new Promise<GitResult>((resolve) => {
          execFile(gitPath, [...auth, ...args], { env: gitEnv(scratch), cwd: scratch, maxBuffer: MAX_OUTPUT, timeout: 300_000 }, (err, stdout, stderr) => {
            const failed = (err as { code?: unknown } | null)?.code;
            const code = typeof failed === 'number' ? failed : Number(!!err);
            resolve({ code, stdout: String(stdout), stderr: String(stderr) });
          });
        });
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}
