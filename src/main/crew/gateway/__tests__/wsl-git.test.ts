import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { wslDropScript, wslGit, wslGitScript, wslTakeScript } from '../wsl-git';
import { BUNDLE_TOO_BIG, NO_BUNDLE } from '../git-relay';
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

describe.skipIf(process.platform === 'win32')('git inside BodhiCrew for the gateway', () => {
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

  describe('taking a push bundle, run here with sh', () => {
    function hire(body?: string | ((drop: string) => void)) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-take-'));
      const drop = path.join(root, 'git-drop');
      fs.mkdirSync(drop);
      if (typeof body === 'string') fs.writeFileSync(path.join(drop, 'b.bundle'), body);
      else body?.(drop);
      const take = (max = 100) => spawnSync('sh', ['-c', wslTakeScript(drop, 'b.bundle', root, max)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
      return { root, drop, take, done: () => fs.rmSync(root, { recursive: true, force: true }) };
    }

    test('a file within the cap lands in a private folder beside the drop, and the drop file is gone', () => {
      const h = hire('bundle bytes');
      try {
        const r = h.take();
        expect(r.status).toBe(0);
        const held = r.stdout.trim();
        expect(path.dirname(path.dirname(held))).toBe(h.root);
        expect(fs.readFileSync(held, 'utf8')).toBe('bundle bytes');
        expect(fs.statSync(path.dirname(held)).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(h.drop)).toEqual([]);
        expect(fs.readdirSync(path.dirname(held))).toEqual(['push.bundle']);
      } finally {
        h.done();
      }
    });

    test('over the cap exits 4 and leaves nothing behind', () => {
      const h = hire('x'.repeat(101));
      try {
        expect(h.take().status).toBe(4);
        expect(fs.readdirSync(h.root)).toEqual(['git-drop']);
        expect(fs.readdirSync(h.drop)).toEqual([]);
      } finally {
        h.done();
      }
    });

    test('a symlink or a missing file exits 3 and its target is untouched', () => {
      const h = hire((drop) => fs.symlinkSync('/etc/hosts', path.join(drop, 'b.bundle')));
      try {
        expect(h.take().status).toBe(3);
        expect(fs.readdirSync(h.root)).toEqual(['git-drop']);
        expect(h.take().status).toBe(3);
        expect(fs.existsSync('/etc/hosts')).toBe(true);
      } finally {
        h.done();
      }
    });

    test('the answer is refused unless it is a held bundle under this hire', async () => {
      const at = (stdout: string, code = 0) => wslGit(recorder({ code, stdout, stderr: '' }).exec).takeBundle('h1', 'b.bundle');
      const ok = await at('/var/tmp/crew-bundle.Ab12Cd/push.bundle\n');
      expect('path' in ok && ok.path).toBe('/var/tmp/crew-bundle.Ab12Cd/push.bundle');
      expect(await at('/home/crew/.bodhilander/crew/hires/h1/crew-bundle.Ab12Cd/push.bundle\n')).toEqual({ refused: NO_BUNDLE });
      expect(await at('/var/tmp/crew-bundle.Ab12Cd/../push.bundle\n')).toEqual({ refused: NO_BUNDLE });
      expect(await at('/etc/passwd\n')).toEqual({ refused: NO_BUNDLE });
      expect(await at('', 4)).toEqual({ refused: BUNDLE_TOO_BIG });
    });

    test('release removes the held folder as root', async () => {
      const r = recorder({ code: 0, stdout: '/var/tmp/crew-bundle.Ab12Cd/push.bundle\n', stderr: '' });
      const held = await wslGit(r.exec).takeBundle('h1', 'b.bundle');
      if ('refused' in held) throw new Error(held.refused);
      expect(r.calls[0].args.at(-1)).toContain("mktemp -d '/var/tmp/crew-bundle.XXXXXX'");
      await held.release();
      expect(r.calls.at(-1)?.args).toEqual([...PREFIX, 'rm', '-rf', '--', '/var/tmp/crew-bundle.Ab12Cd']);
    });

    test('the drop folder is root-owned 1733, and a symlink in its place is removed first', () => {
      const s = wslDropScript('/h/git-drop');
      expect(s).toContain(`cd -P -- '/h/git-drop' && [ "$(pwd -P)" = '/h/git-drop' ] && chown root:root . && chmod 1733 .`);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-drop-'));
      try {
        const target = path.join(dir, 'target');
        fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(dir, 'git-drop'));
        spawnSync('sh', ['-c', s.replace(/ && chown.*$/, '').replaceAll('/h/git-drop', path.join(dir, 'git-drop'))]);
        expect(fs.lstatSync(path.join(dir, 'git-drop')).isDirectory()).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('the drop folder is settled through its own directory, never through a symlink above it', () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-drop-')));
      try {
        fs.mkdirSync(path.join(dir, 'real'));
        fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'hire'));
        const settle = (drop: string) => spawnSync('sh', ['-c', wslDropScript(drop).replace(' && chown root:root . && chmod 1733 .', ' && touch settled')]);
        settle(path.join(dir, 'hire', 'git-drop'));
        expect(fs.existsSync(path.join(dir, 'real', 'git-drop', 'settled'))).toBe(false);
        settle(path.join(dir, 'real', 'git-drop'));
        expect(fs.existsSync(path.join(dir, 'real', 'git-drop', 'settled'))).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
