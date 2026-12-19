import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTreeSafe } from '../fs-safe';
import { expireTemp } from '../temp-expiry';
import { applyCleanupPeriod } from '../account-retention';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function linkDir(target: string, link: string): void {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

describe('removeTreeSafe', () => {
  it('deletes a scratch folder holding a link to node_modules and leaves the target intact', async () => {
    const live = path.join(tmp, 'live-worktree', 'node_modules');
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, 'dep.js'), 'x');
    const scratch = path.join(tmp, 'scratch');
    fs.mkdirSync(path.join(scratch, 'pad'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'pad', 'note.txt'), 'n');
    linkDir(live, path.join(scratch, 'pad', 'node_modules'));

    await removeTreeSafe(scratch);

    expect(fs.existsSync(scratch)).toBe(false);
    expect(fs.readFileSync(path.join(live, 'dep.js'), 'utf8')).toBe('x');
  });

  it('is a no-op for a path that is already gone', async () => {
    await expect(removeTreeSafe(path.join(tmp, 'nope'))).resolves.toBeUndefined();
  });
});

describe('expireTemp', () => {
  const day = 86_400_000;
  function session(project: string, id: string, ageDays: number): string {
    const dir = path.join(tmp, project, id);
    fs.mkdirSync(path.join(dir, 'scratchpad'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scratchpad', 'a.txt'), 'a');
    const t = new Date(Date.now() - ageDays * day);
    for (const p of [path.join(dir, 'scratchpad', 'a.txt'), path.join(dir, 'scratchpad'), dir]) fs.utimesSync(p, t, t);
    return dir;
  }

  it('removes old sessions, keeps young and live ones, and never follows a link', async () => {
    const old = session('proj', 'old-id', 30);
    const young = session('proj', 'young-id', 1);
    const live = session('proj', 'live-id', 30);
    const target = path.join(tmp, 'worktree', 'node_modules');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep.js'), 'k');
    linkDir(target, path.join(old, 'scratchpad', 'nm'));
    const oldTime = new Date(Date.now() - 30 * day);
    fs.utimesSync(path.join(old, 'scratchpad'), oldTime, oldTime);
    fs.utimesSync(old, oldTime, oldTime);

    const res = await expireTemp({ root: tmp, maxAgeDays: 7, now: Date.now(), liveSessionIds: new Set(['live-id']) });

    expect(res.removed).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.readFileSync(path.join(target, 'keep.js'), 'utf8')).toBe('k');
  });
});

describe('applyCleanupPeriod', () => {
  it('sets cleanupPeriodDays, keeps other keys, and skips a file that is not JSON', async () => {
    const a = path.join(tmp, 'a', '.claude');
    const b = path.join(tmp, 'b', '.claude');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(a, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    fs.writeFileSync(path.join(b, 'settings.json'), '{ not json');
    fs.mkdirSync(path.join(tmp, 'c', '.claude'), { recursive: true }); // no settings.json yet

    const res = await applyCleanupPeriod(tmp, 14);

    expect(JSON.parse(fs.readFileSync(path.join(a, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark', cleanupPeriodDays: 14 });
    expect(fs.readFileSync(path.join(b, 'settings.json'), 'utf8')).toBe('{ not json');
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'c', '.claude', 'settings.json'), 'utf8'))).toEqual({ cleanupPeriodDays: 14 });
    expect(res.skipped).toHaveLength(1);
    expect(res.updated).toHaveLength(2);
  });
  it('leaves an existing cleanupPeriodDays alone unless told to overwrite', async () => {
    const a = path.join(tmp, 'a', '.claude');
    fs.mkdirSync(a, { recursive: true });
    fs.writeFileSync(path.join(a, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 90 }));

    const kept = await applyCleanupPeriod(tmp, 14);
    expect(kept.updated).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(path.join(a, 'settings.json'), 'utf8')).cleanupPeriodDays).toBe(90);

    await applyCleanupPeriod(tmp, 14, true);
    expect(JSON.parse(fs.readFileSync(path.join(a, 'settings.json'), 'utf8')).cleanupPeriodDays).toBe(14);
  });
});
