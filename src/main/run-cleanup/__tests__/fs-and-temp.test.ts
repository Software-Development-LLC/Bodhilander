import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTreeSafe } from '../fs-safe';
import { expireTemp, measureTemp, untrustedRootReason } from '../temp-expiry';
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

describe('expireTemp refuses a temp root it cannot trust (blocker 2)', () => {
  const day = 86_400_000;
  const old = new Date(Date.now() - 30 * day);
  /** `<dir>/old-project/old-session/a.txt`, aged 30 days. */
  function victim(dir: string): string {
    const session = path.join(dir, 'old-project', 'old-session');
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, 'a.txt'), 'precious');
    for (const p of [path.join(session, 'a.txt'), session, path.dirname(session)]) fs.utimesSync(p, old, old);
    return session;
  }
  const opts = (root: string) => ({ root, maxAgeDays: 7, now: Date.now(), liveSessionIds: new Set<string>() });

  it('does not follow a root that is a link to somebody else\'s folder', async () => {
    const home = path.join(tmp, 'victim-home');
    const session = victim(home);
    const root = path.join(tmp, 'claude');
    linkDir(home, root);

    const res = await expireTemp(opts(root));

    expect(res.removed).toBe(0);
    expect(res.skipped).toMatch(/is a link/);
    expect(fs.readFileSync(path.join(session, 'a.txt'), 'utf8')).toBe('precious');
  });

  it('measures nothing under a link, and skips a root that is a plain file', async () => {
    const home = path.join(tmp, 'victim-home');
    victim(home);
    const root = path.join(tmp, 'claude');
    linkDir(home, root);
    expect(await measureTemp(root)).toEqual({ bytes: 0, count: 0 });
    const file = path.join(tmp, 'file');
    fs.writeFileSync(file, 'x');
    expect((await expireTemp(opts(file))).skipped).toMatch(/not a directory/);
  });

  it('expires nothing, and says nothing is wrong, when the root does not exist', async () => {
    const res = await expireTemp(opts(path.join(tmp, 'nope')));
    expect(res).toEqual({ removed: 0, freedBytes: 0 });
  });

  it.skipIf(process.platform === 'win32')('skips a root that is writable by its group or everyone', async () => {
    const root = path.join(tmp, 'claude');
    const session = victim(root);
    for (const mode of [0o770, 0o757, 0o777]) {
      fs.chmodSync(root, mode);
      const res = await expireTemp(opts(root));
      expect(res.skipped).toMatch(/writable by its group or everyone/);
      expect(fs.existsSync(session)).toBe(true);
    }
  });

  it.skipIf(process.platform === 'win32')('expires under a root only this user can write', async () => {
    const root = path.join(tmp, 'claude');
    const session = victim(root);
    fs.chmodSync(root, 0o755);
    expect(await untrustedRootReason(root)).toBeNull();
    const res = await expireTemp(opts(root));
    expect(res.removed).toBe(1);
    expect(fs.existsSync(session)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || typeof process.getuid !== 'function')('skips a root owned by another user', async () => {
    const real = process.getuid;
    const root = path.join(tmp, 'claude');
    victim(root);
    fs.chmodSync(root, 0o755);
    // Pretend to be a different user rather than needing a second account.
    process.getuid = () => (real?.call(process) ?? 0) + 1;
    try {
      expect(await untrustedRootReason(root)).toMatch(/owned by another user/);
    } finally {
      process.getuid = real;
    }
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

describe('applyCleanupPeriod reuses the settings helpers', () => {
  it('reads an empty settings file as {} instead of skipping it', async () => {
    const a = path.join(tmp, 'a', '.claude');
    fs.mkdirSync(a, { recursive: true });
    fs.writeFileSync(path.join(a, 'settings.json'), '');
    const res = await applyCleanupPeriod(tmp, 14);
    expect(res.updated).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(a, 'settings.json'), 'utf8'))).toEqual({ cleanupPeriodDays: 14 });
  });

  it('skips a settings file that is JSON but not an object, and an account with no config dir', async () => {
    const a = path.join(tmp, 'a', '.claude');
    fs.mkdirSync(a, { recursive: true });
    fs.writeFileSync(path.join(a, 'settings.json'), '[1,2]');
    fs.mkdirSync(path.join(tmp, 'b'), { recursive: true });
    const res = await applyCleanupPeriod(tmp, 14);
    expect(res.updated).toEqual([]);
    expect(res.skipped).toHaveLength(1);
    expect(fs.readFileSync(path.join(a, 'settings.json'), 'utf8')).toBe('[1,2]');
    expect(fs.existsSync(path.join(tmp, 'b', '.claude'))).toBe(false);
  });

  it('two overlapping passes both succeed and leave valid JSON (no shared temp name to collide on)', async () => {
    for (const id of ['a', 'b', 'c']) {
      fs.mkdirSync(path.join(tmp, id, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(tmp, id, '.claude', 'settings.json'), JSON.stringify({ theme: id }));
    }
    const [one, two] = await Promise.all([applyCleanupPeriod(tmp, 14, true), applyCleanupPeriod(tmp, 14, true)]);
    expect(one.skipped).toEqual([]);
    expect(two.skipped).toEqual([]);
    for (const id of ['a', 'b', 'c']) {
      expect(JSON.parse(fs.readFileSync(path.join(tmp, id, '.claude', 'settings.json'), 'utf8'))).toEqual({ theme: id, cleanupPeriodDays: 14 });
      expect(fs.readdirSync(path.join(tmp, id, '.claude'))).toEqual(['settings.json']);
    }
  });

  it('refuses a bad day count', async () => {
    fs.mkdirSync(path.join(tmp, 'a', '.claude'), { recursive: true });
    expect((await applyCleanupPeriod(tmp, 0, true)).updated).toEqual([]);
    expect((await applyCleanupPeriod(tmp, 1.5, true)).updated).toEqual([]);
  });
});
