import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test';

const warned: string[] = [];
mock.module('electron-log', () => ({ default: { warn: (m: string) => warned.push(m), info() {}, error() {}, debug() {} } }));
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUNDLE_TOO_BIG, NO_BUNDLE } from '../git-relay';
import { hostGit, OUTPUT_TOO_BIG, runToFiles, takeDropFile } from '../git-exec';
import { hirePaths } from '../../run/scope';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-exec-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

function drop(body?: string) {
  const dir = path.join(root, `case-${++n}`);
  fs.mkdirSync(dir);
  const from = path.join(dir, 'drop.bundle');
  if (body !== undefined) fs.writeFileSync(from, body);
  return { from, held: path.join(dir, 'held') };
}

describe.skipIf(process.platform === 'win32')('taking a bundle from the drop folder', () => {
  test('a file within the cap is copied, and the drop file is gone', () => {
    const { from, held } = drop('bundle bytes');
    expect(takeDropFile(from, held, 100)).toBeNull();
    expect(fs.readFileSync(held, 'utf8')).toBe('bundle bytes');
    expect(fs.existsSync(from)).toBe(false);
    expect(fs.existsSync(`${held}.in`)).toBe(false);
  });

  test('a file over the cap is refused, and the drop file is gone', () => {
    const { from, held } = drop('x'.repeat(101));
    expect(takeDropFile(from, held, 100)).toBe(BUNDLE_TOO_BIG);
    expect(fs.existsSync(from)).toBe(false);
    expect(fs.existsSync(`${held}.in`)).toBe(false);
  });

  test('a symlink is refused and its target is never read or removed', () => {
    const { from, held } = drop();
    const secret = path.join(root, `secret-${n}`);
    fs.writeFileSync(secret, 'token');
    fs.symlinkSync(secret, from);
    expect(takeDropFile(from, held, 100)).toBe(NO_BUNDLE);
    expect(fs.existsSync(held)).toBe(false);
    expect(fs.readFileSync(secret, 'utf8')).toBe('token');
    expect(fs.existsSync(from)).toBe(false);
  });

  test('a FIFO or a folder is refused without blocking', () => {
    const fifo = drop();
    expect(spawnSync('mkfifo', [fifo.from]).status).toBe(0);
    expect(takeDropFile(fifo.from, fifo.held, 100)).toBe(NO_BUNDLE);
    const dir = drop();
    fs.mkdirSync(dir.from);
    expect(takeDropFile(dir.from, dir.held, 100)).toBe(NO_BUNDLE);
    expect(fs.existsSync(dir.from)).toBe(false);
  });

  test('a missing file is no bundle', () => {
    const { from, held } = drop();
    expect(takeDropFile(from, held, 100)).toBe(NO_BUNDLE);
  });

  test("the host git takes from the hire's drop folder into a private copy, removed on release", async () => {
    const userData = path.join(root, 'ud');
    const git = hostGit(userData, spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
    const dropDir = hirePaths(userData, 'h1').drop;
    fs.mkdirSync(dropDir, { recursive: true });
    fs.writeFileSync(path.join(dropDir, 'a.bundle'), 'b');
    const held = await git.takeBundle('h1', 'a.bundle');
    if ('refused' in held) throw new Error(held.refused);
    expect(held.path.startsWith(path.join(userData, 'crew-secrets'))).toBe(true);
    expect(fs.readdirSync(dropDir)).toEqual([]);
    await held.release();
    expect(fs.existsSync(path.dirname(held.path))).toBe(false);
    expect(await git.takeBundle('h1', 'a.bundle')).toEqual({ refused: NO_BUNDLE });
    expect(fs.readdirSync(path.join(userData, 'crew-secrets'))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('the host git credential', () => {
  test("a token reaches git's credential helper even when the user data path holds a quote", async () => {
    const userData = path.join(root, "o'brien", 'ud');
    const fake = path.join(root, 'git-fill');
    fs.writeFileSync(fake, '#!/bin/sh\nprintf "protocol=https\\nhost=github.com\\n\\n" | git "$@"\n', { mode: 0o755 });
    const out = await hostGit(userData, fake).exec(['credential', 'fill'], { token: 'tok-1' });
    expect(out).toMatchObject({ code: 0 });
    expect(out.stdout).toContain('password=tok-1');
    expect(out.stdout).toContain('username=x-access-token');
    expect(fs.readdirSync(path.join(userData, 'crew-secrets'))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('running a command to files', () => {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const io = () => fs.mkdtempSync(path.join(root, 'io-'));

  test('the exit code and both streams come back once it exits', async () => {
    const out = await runToFiles('sh', ['-c', 'echo out; echo err >&2; exit 3'], env, root, io());
    expect(out).toEqual({ code: 3, stdout: 'out\n', stderr: 'err\n' });
  });

  test('output past the cap is cut and reads as a failure', async () => {
    const out = await runToFiles('sh', ['-c', 'head -c 4194305 /dev/zero'], env, root, io());
    expect(out.code).toBe(1);
    expect(out.stdout.length).toBe(4 * 1024 * 1024);
  });

  test('a command that keeps writing is killed once its output passes the cap, long before its time is up', async () => {
    const started = Date.now();
    const dir = io();
    const out = await runToFiles('sh', ['-c', 'exec cat /dev/zero'], env, root, dir, 60_000);
    expect(out).toEqual({ code: 1, stdout: expect.any(String), stderr: OUTPUT_TOO_BIG });
    expect(out.stdout.length).toBe(4 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  test('a command that keeps writing to stderr is killed the same way', async () => {
    const started = Date.now();
    const out = await runToFiles('sh', ['-c', 'exec cat /dev/zero >&2'], env, root, io(), 60_000);
    expect(out).toEqual({ code: 1, stdout: '', stderr: OUTPUT_TOO_BIG });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  test('a command past its time is killed and reads as a failure', async () => {
    const started = Date.now();
    const out = await runToFiles('sh', ['-c', 'exec sleep 30'], env, root, io(), 200);
    expect(out.code).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test.each([
    ['EBADF on the stdout fd, as bun test produces when it closes the fd first', 1, 'EBADF'],
    ['EIO on the stdout fd', 1, 'EIO'],
    ['EIO on the stderr fd after stdout closed cleanly', 2, 'EIO'],
  ])('%s: both fds are closed, the child is still supervised and its full result comes back', async (_, failing, code) => {
    const close = fs.closeSync;
    const closed: number[] = [];
    const closes = spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
      close(fd);
      closed.push(fd);
      if (closed.length === failing) throw Object.assign(new Error(`${code}: close`), { code });
    });
    warned.length = 0;
    try {
      const out = await runToFiles('sh', ['-c', 'echo out; echo err >&2; exit 3'], env, root, io());
      expect(closed.slice(0, 2)).toHaveLength(2);
      expect(new Set(closed.slice(0, 2)).size).toBe(2);
      expect(out).toEqual({ code: 3, stdout: 'out\n', stderr: 'err\n' });
      expect(warned.join('\n')).toContain(`(${code})`);
    } finally {
      closes.mockRestore();
    }
  });

  test('a command that cannot start reads as a failure', async () => {
    expect((await runToFiles(path.join(root, 'no-such-git'), [], env, root, io())).code).toBe(1);
  });
});
