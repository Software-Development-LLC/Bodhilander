import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const WRAPPER = path.join(import.meta.dir, '../../../../../resources/crew/gh-shim/git');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-wrapper-'));
fs.mkdirSync(path.join(dir, 'clone', 'sub'), { recursive: true });
const echo = (name: string) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\necho "${name} $(pwd -P)"\nfor a in "$@"; do echo "[$a]"; done\n`, { mode: 0o755 });
  return p;
};
const NODE = echo('node');
const REAL = echo('real-git');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function git(...args: string[]) {
  const r = spawnSync('sh', [WRAPPER, ...args], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CREW_NODE: NODE, CREW_GH_SHIM_JS: 'shim.js', CREW_REAL_GIT: REAL } });
  const [who, ...rest] = r.stdout.trim().split('\n');
  return { code: r.status, who: who?.split(' ')[0], cwd: who?.split(' ').slice(1).join(' '), args: rest.map((l) => l.slice(1, -1)), stderr: r.stderr };
}
const real = fs.realpathSync(dir);

describe.skipIf(process.platform === 'win32')('the git wrapper inside a run', () => {
  test('push, fetch and pull go to the gateway with their arguments', () => {
    for (const verb of ['push', 'fetch', 'pull']) {
      expect(git(verb, 'origin', 'main')).toMatchObject({ who: 'node', args: ['shim.js', '--git', verb, 'origin', 'main'] });
    }
  });

  test('-C before the verb is followed into the folder, and still goes to the gateway', () => {
    expect(git('-C', 'clone', '-C', 'sub', 'push', 'origin', 'b')).toEqual({ code: 0, who: 'node', cwd: `${real}/clone/sub`, args: ['shim.js', '--git', 'push', 'origin', 'b'], stderr: '' });
  });

  test('other global options are read past, and their values are not mistaken for the verb', () => {
    expect(git('-c', 'push.default=x', '--no-pager', 'fetch')).toMatchObject({ who: 'node', cwd: real, args: ['shim.js', '--git', 'fetch'] });
    expect(git('-c', 'push', 'status')).toMatchObject({ who: 'real-git', args: ['-c', 'push', 'status'] });
    expect(git('-C', 'push', 'log')).toMatchObject({ who: 'real-git' });
  });

  test('everything else is local git, with its arguments untouched', () => {
    expect(git('-C', 'clone', 'commit', '-m', 'push it')).toMatchObject({ who: 'real-git', cwd: real, args: ['-C', 'clone', 'commit', '-m', 'push it'] });
    expect(git()).toMatchObject({ who: 'real-git', args: [] });
  });

  test('--git-dir or --work-tree on a network verb is refused rather than pushed from the wrong repo', () => {
    const r = git('--git-dir=/elsewhere', 'push');
    expect(r.code).toBe(128);
    expect(r.stderr).toContain('takes -C <dir>');
  });

  test('a -C folder that does not exist fails like git does', () => {
    expect(git('-C', 'missing', 'push').code).toBe(128);
  });
});
