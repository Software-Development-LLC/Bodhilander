import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildPaths, hirePaths, sweepBuildDirs } from '../scope';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function userData(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-scope-'));
  roots.push(dir);
  return dir;
}

describe('sweepBuildDirs', () => {
  test('removes the folders of builds no longer live, and orphans, and keeps the rest of the hire folder', () => {
    const ud = userData();
    const make = (hire: string, build: string) => {
      const { repos } = buildPaths(hirePaths(ud, hire), build);
      fs.mkdirSync(path.join(repos, 'o', 'r'), { recursive: true });
      fs.writeFileSync(path.join(repos, 'o', 'r', 'f'), 'x');
    };
    make('h1', 'live');
    make('h1', 'ended');
    make('h2', 'orphan');
    fs.mkdirSync(hirePaths(ud, 'h1').owner, { recursive: true });
    fs.mkdirSync(path.join(ud, 'crew', 'h2', 'builds', 'bad name'), { recursive: true });
    fs.writeFileSync(path.join(ud, 'crew', 'h2', 'builds', 'stray-file'), 'x');
    const live = new Set(['live', 'bad name']);
    const removed = sweepBuildDirs(path.join(ud, 'crew'), (id) => live.has(id));
    expect(removed.sort()).toEqual(['bad name', 'ended', 'orphan']);
    expect(fs.existsSync(buildPaths(hirePaths(ud, 'h1'), 'live').dir)).toBe(true);
    expect(fs.existsSync(buildPaths(hirePaths(ud, 'h1'), 'ended').dir)).toBe(false);
    expect(fs.existsSync(path.join(ud, 'crew', 'h2', 'builds', 'orphan'))).toBe(false);
    expect(fs.existsSync(hirePaths(ud, 'h1').owner)).toBe(true);
    expect(fs.existsSync(path.join(ud, 'crew', 'h2', 'builds', 'stray-file'))).toBe(true);
  });

  test('a crew folder that does not exist yet removes nothing', () => {
    expect(sweepBuildDirs(path.join(userData(), 'crew'), () => false)).toEqual([]);
  });
});
