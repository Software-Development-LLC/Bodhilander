import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { wslGit, wslGitScript } from '../wsl-git';
import type { WslExec } from '../../wsl';

const TOKEN = 'ghs_secretTOKEN123';
const PREFIX = ['-d', 'BodhiCrew', '-u', 'root', '--'];

function recorder(result = { code: 0 as number | null, stdout: '', stderr: '' }) {
  const calls: { args: string[]; input?: string | Buffer }[] = [];
  const exec: WslExec = async (args, opts) => (calls.push({ args, input: opts?.input }), result);
  return { calls, exec };
}

/** Runs the script the gateway would hand wsl.exe, here, with this machine's sh and git. */
const runHere = (tmp = os.tmpdir(), after = ''): WslExec => async (args, opts) => {
  expect(args.slice(0, PREFIX.length)).toEqual(PREFIX);
  const [cmd, ...rest] = args.slice(PREFIX.length);
  const input = `${opts?.input ?? ''}${after}`;
  const r = spawnSync(cmd, rest, { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', TMPDIR: tmp } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

describe('git inside BodhiCrew for the gateway', () => {
  test('runs as root, with the token on stdin and nowhere in argv', async () => {
    const r = recorder();
    await wslGit(r.exec).exec(['-C', '/m/x.git', 'fetch', 'https://github.com/acme/app.git'], { token: TOKEN });
    expect(r.calls[0].args.slice(0, PREFIX.length + 2)).toEqual([...PREFIX, 'sh', '-c']);
    expect(r.calls[0].args.join(' ')).not.toContain(TOKEN);
    expect(r.calls[0].input).toBe(`${TOKEN}\n`);
  });

  test('a call with no token sends none and clears every credential helper', async () => {
    const r = recorder();
    await wslGit(r.exec).exec(['rev-parse']);
    expect(r.calls[0].input).toBe('');
    expect(r.calls[0].args.at(-1)).not.toContain('CREW_TOKEN_FILE"');
    expect(r.calls[0].args.at(-1)).toContain("'credential.helper='");
  });

  test('the credential helper answers with the token read from stdin, and leaves no file behind', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-git-'));
    try {
      const git = wslGit(runHere(tmp, 'protocol=https\nhost=github.com\n\n'));
      const out = await git.exec(['credential', 'fill'], { token: TOKEN });
      expect(out.code).toBe(0);
      expect(out.stdout).toBe(`protocol=https\nhost=github.com\nusername=x-access-token\npassword=${TOKEN}\n`);
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('git argv is quoted so a glob or a quote reaches git untouched', async () => {
    const out = await wslGit(runHere()).exec(['-c', "user.name=O'Brien *", 'config', '--get', 'user.name']);
    expect(out).toEqual({ code: 0, stdout: "O'Brien *\n", stderr: '' });
  });

  test('git sees no environment from the caller and no global config', async () => {
    const out = await wslGit(runHere()).exec(['var', 'GIT_CONFIG_GLOBAL']);
    expect(out.stdout.trim()).toBe('/dev/null');
  });

  test('mirrors and clones live under the hire in BodhiCrew; a path that does not exist resolves to null', async () => {
    const r = recorder({ code: 1, stdout: '', stderr: 'No such file' });
    const git = wslGit(r.exec);
    expect(git.mirror('h1', 'acme/app')).toBe('/home/crew/.bodhilander/crew/hires/h1/mirrors/acme/app.git');
    expect(git.clonesRoot('h1')).toBe('/home/crew/.bodhilander/crew/hires/h1/repos');
    expect(await git.resolve('/x')).toBeNull();
    expect(r.calls[0].args).toEqual([...PREFIX, 'realpath', '-e', '--', '/x']);
  });

  test('wsl.exe that could not start is a failed git', async () => {
    expect((await wslGit(recorder({ code: null, stdout: '', stderr: 'gone' }).exec).exec(['status'])).code).toBe(1);
  });
});
