/** The gateway's git on Windows, run as root inside BodhiCrew so the mirrors it writes are read-only to runs. */
import { posix } from 'path';
import { asRoot, type WslExec } from '../wsl';
import { wslHirePaths } from '../run/sandbox-settings';
import { BUNDLE_TOO_BIG, MAX_BUNDLE_BYTES, NO_BUNDLE, type GitDeps } from './git-relay';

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

/** Root's, and sticky, so the run can neither rename nor reach a held bundle. */
export const WSL_HELD_ROOT = '/var/tmp';

/** The drop file is renamed into a root-only folder before it is checked or read, so the run cannot swap it. */
export function wslTakeScript(drop: string, name: string, heldRoot = WSL_HELD_ROOT, max = MAX_BUNDLE_BYTES): string {
  const template = quote(posix.join(heldRoot, 'crew-bundle.XXXXXX'));
  const dropped = quote(posix.join(drop, name));
  return [
    `d=$(mktemp -d ${template}) || exit 1`,
    `mv -f -- ${dropped} "$d/in" 2>/dev/null || { rm -rf "$d"; exit 3; }`,
    `if [ -L "$d/in" ] || [ ! -f "$d/in" ]; then rm -rf "$d"; exit 3; fi`,
    `(umask 077; head -c ${max + 1} < "$d/in" > "$d/push.bundle") && rm -f "$d/in" || { rm -rf "$d"; exit 3; }`,
    `[ "$(wc -c < "$d/push.bundle")" -le ${max} ] || { rm -rf "$d"; exit 4; }`,
    `printf '%s\n' "$d/push.bundle"`,
  ].join('\n');
}

/** Root-owned and 1733: a run creates its bundle there but cannot list, read or remove anyone's. */
export function wslDropScript(drop: string): string {
  const d = quote(drop);
  const settle = `cd -P -- ${d} && [ "$(pwd -P)" = ${d} ] && chown root:root . && chmod 1733 .`;
  return `if [ -L ${d} ] || { [ -e ${d} ] && [ ! -d ${d} ]; }; then rm -f -- ${d}; fi; mkdir -p -- ${d} && ${settle}`;
}

const HELD = /^\/var\/tmp\/crew-bundle\.[A-Za-z0-9]{6}\/push\.bundle$/;

export function wslGit(exec: WslExec): GitDeps {
  return {
    mirror: (hireId, repo) => posix.join(wslHirePaths(hireId).mirrors, ...repo.split('/')) + '.git',
    clonesRoot: (hireId) => wslHirePaths(hireId).repos,
    resolve: async (p) => {
      const r = await exec(asRoot('realpath', '-e', '--', p), { timeoutMs: 30_000 });
      return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
    },
    takeBundle: async (hireId, name) => {
      const paths = wslHirePaths(hireId);
      const r = await exec(asRoot('sh', '-c', wslTakeScript(paths.drop, name)), { timeoutMs: 120_000 });
      const held = r.stdout.trim();
      if (r.code !== 0 || !HELD.test(held)) return { refused: r.code === 4 ? BUNDLE_TOO_BIG : NO_BUNDLE };
      const release = async (): Promise<void> => {
        await exec(asRoot('rm', '-rf', '--', posix.dirname(held)), { timeoutMs: 30_000 });
      };
      return { path: held, release };
    },
    exec: async (args, opts) => {
      const r = await exec(asRoot('sh', '-c', wslGitScript(args, opts?.token !== undefined)), { input: opts?.token === undefined ? '' : `${opts.token}\n`, timeoutMs: 300_000 });
      return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  };
}
