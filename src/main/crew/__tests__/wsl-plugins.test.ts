import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TREE_MARKER, pushTree, treeEntries, treeHash } from '../wsl-plugins';
import type { WslExec } from '../wsl-setup';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function staged(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tree-'));
  roots.push(d);
  fs.mkdirSync(path.join(d, 'skills', 'xlsx'), { recursive: true });
  fs.writeFileSync(path.join(d, 'skills', 'xlsx', 'SKILL.md'), 'xlsx');
  fs.writeFileSync(path.join(d, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  return d;
}

describe('pushing a plugin copy into BodhiCrew', () => {
  test('sends the tree as crew once, and skips it while the same tree is there', async () => {
    const dir = staged();
    const there = { hash: '' };
    const calls: Array<{ argv: string[]; input?: string }> = [];
    const exec: WslExec = async (argv, opts) => {
      calls.push({ argv, input: opts?.input as string | undefined });
      if (argv.includes('cat')) return there.hash ? { code: 0, stdout: `${there.hash}\n`, stderr: '' } : { code: 1, stdout: '', stderr: '' };
      there.hash = argv[argv.length - 1].split(' ').pop()!.replaceAll("'", '');
      return { code: 0, stdout: '', stderr: '' };
    };
    expect(await pushTree(exec, '/opt/node', '/run/tree-unpack.js', dir, '/home/crew/h/plugin')).toBe('pushed');
    const sent = JSON.parse(calls[1].input!);
    expect(sent.map((e: [string, string, number]) => e[0]).sort()).toEqual(['run.sh', 'skills/xlsx/SKILL.md']);
    expect(calls.every((c) => c.argv.includes('crew'))).toBe(true);
    expect(calls[0].argv).toContain(`/home/crew/h/plugin/${TREE_MARKER}`);
    expect(await pushTree(exec, '/opt/node', '/run/tree-unpack.js', dir, '/home/crew/h/plugin')).toBe('same');
    fs.writeFileSync(path.join(dir, 'skills', 'xlsx', 'SKILL.md'), 'changed');
    expect(await pushTree(exec, '/opt/node', '/run/tree-unpack.js', dir, '/home/crew/h/plugin')).toBe('pushed');
  });

  test('the hash follows content and mode, and a relative destination is refused', async () => {
    const dir = staged();
    const h = treeHash(treeEntries(dir));
    fs.chmodSync(path.join(dir, 'run.sh'), 0o644);
    if (process.platform !== 'win32') expect(treeHash(treeEntries(dir))).not.toBe(h);
    await expect(pushTree(async () => ({ code: 0, stdout: '', stderr: '' }), 'n', 's', dir, 'plugin')).rejects.toThrow('not a distro path');
  });
});
