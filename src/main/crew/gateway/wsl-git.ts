/** The gateway's git on Windows, run as root inside BodhiCrew so the mirrors it writes are read-only to runs. */
import { posix } from 'path';
import { asRoot, type WslExec } from '../wsl';
import { wslHirePaths } from '../run/sandbox-settings';
import type { GitDeps } from './git-relay';

const quote = (s: string): string => "'" + s.replaceAll("'", String.raw`'\''`) + "'";

const HELPER = `credential.helper=!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat "$CREW_TOKEN_FILE")"; }; f`;

/** The token arrives on stdin and is kept in a root-only temp file for the helper; it is never in argv or git's environment. */
export function wslGitScript(args: string[], withToken: boolean): string {
  const auth = withToken ? ['-c', 'credential.helper=', '-c', HELPER] : ['-c', 'credential.helper='];
  return [
    'd=$(mktemp -d "${TMPDIR:-/tmp}/crew-git.XXXXXX") || exit 1',
    `trap 'rm -rf "$d"' EXIT`,
    `(umask 077; IFS= read -r t; printf '%s' "$t" > "$d/token")`,
    'cd "$d" || exit 1',
    `env -i PATH=/usr/bin:/bin HOME="$d" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 LC_ALL=C CREW_TOKEN_FILE="$d/token" git ${[...auth, ...args].map(quote).join(' ')}`,
  ].join('\n');
}

export function wslGit(exec: WslExec): GitDeps {
  return {
    mirror: (hireId, repo) => posix.join(wslHirePaths(hireId).mirrors, ...repo.split('/')) + '.git',
    clonesRoot: (hireId) => wslHirePaths(hireId).repos,
    resolve: async (p) => {
      const r = await exec(asRoot('realpath', '-e', '--', p), { timeoutMs: 30_000 });
      return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
    },
    exec: async (args, opts) => {
      const r = await exec(asRoot('sh', '-c', wslGitScript(args, opts?.token !== undefined)), { input: opts?.token === undefined ? '' : `${opts.token}\n`, timeoutMs: 300_000 });
      return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  };
}
