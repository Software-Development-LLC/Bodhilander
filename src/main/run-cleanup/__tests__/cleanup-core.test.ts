import { describe, expect, it } from 'bun:test';
import * as path from 'path';
import type { CleanupOwnerRow } from '../../repositories/runs';
import { createCleanup, type CleanupPorts } from '../cleanup-core';
import type { CleanupDeps } from '../worktree-cleanup';
import { make, ROOT, WT, type World } from './fakes';

const SCRATCH = `${WT}-scratch`;
const row = (over: Partial<CleanupOwnerRow> = {}): CleanupOwnerRow => ({
  runId: 'r1',
  repo: 'api',
  worktree: WT,
  scratch: SCRATCH,
  branch: 'feat/x',
  base: 'development',
  prNumber: 5,
  prUrl: 'https://github.com/acme/api/pull/5',
  live: false,
  ...over,
});

interface Rig {
  ports: CleanupPorts;
  deps: CleanupDeps;
  removed: string[];
  gitCalls: string[][];
  retention: { days: number; overwrite: boolean }[];
  expireCalls: number;
  warnings: string[];
}

function rig(opts: { world?: World; owners?: CleanupOwnerRow[]; stored?: number | null; noRoot?: boolean; dirs?: string[]; expire?: () => Promise<{ removed: number; freedBytes: number }> }): Rig {
  const m = make({ existing: [WT, SCRATCH, path.join(WT, '.git')], ...opts.world });
  const r: Rig = { ports: undefined as never, deps: m.deps, removed: m.removed, gitCalls: m.gitCalls, retention: [], expireCalls: 0, warnings: [] };
  r.ports = {
    deps: () => (opts.noRoot ? null : m.deps),
    owners: () => opts.owners ?? [],
    listDir: () => opts.dirs ?? [],
    expireTemp: async () => {
      r.expireCalls += 1;
      return opts.expire ? opts.expire() : { removed: 2, freedBytes: 50 };
    },
    storedPeriodDays: () => (opts.stored === undefined ? null : opts.stored),
    applyRetention: async (days, overwrite) => {
      r.retention.push({ days, overwrite });
      return {};
    },
    warn: (message) => r.warnings.push(message),
  };
  return r;
}

describe('runCleanup', () => {
  it('reaps a finished owner whose PR resolved, then expires temp', async () => {
    const r = rig({ owners: [row()] });
    const report = await createCleanup(r.ports).run();
    expect(report.removed).toEqual([WT, SCRATCH]);
    expect(report.tempRemoved).toBe(2);
    expect(report.freedBytes).toBe(200 + 50);
    expect(report.finishedAt).not.toBe('');
  });

  it('skips an owner with no PR yet', async () => {
    const r = rig({ owners: [row({ prNumber: null, prUrl: null })] });
    const report = await createCleanup(r.ports).run();
    expect(report.removed).toEqual([]);
    expect(r.gitCalls).toEqual([]);
  });

  it('skips an owner whose run is still live, though its PR is closed', async () => {
    const r = rig({ owners: [row({ live: true })] });
    const report = await createCleanup(r.ports).run();
    expect(report.removed).toEqual([]);
    expect(r.gitCalls).toEqual([]);
  });

  it("does not list a live or finished run's folder as an orphan", async () => {
    const r = rig({ owners: [row({ live: true })], dirs: ['_wt-x-api'] });
    expect((await createCleanup(r.ports).run()).orphans).toEqual([]);
  });

  it('stops between owners once cancelled, and starts neither the orphan list nor temp expiry', async () => {
    const r = rig({ owners: [row()], dirs: ['_wt-x-api'] });
    const c = createCleanup(r.ports);
    await c.stop(10);
    const report = await c.run();
    expect(report.removed).toEqual([]);
    expect(report.orphans).toEqual([]);
    expect(r.expireCalls).toBe(0);
    expect(r.retention).toEqual([]);
    c.resume();
    expect((await c.run()).tempRemoved).toBe(2);
  });

  it('does a temp pass even when no workspace root is configured', async () => {
    const r = rig({ noRoot: true, owners: [row()] });
    const report = await createCleanup(r.ports).run();
    expect(report.removed).toEqual([]);
    expect(report.tempRemoved).toBe(2);
  });

  it('runs one pass at a time', async () => {
    const r = rig({});
    const c = createCleanup(r.ports);
    const [a, b] = [c.run(), c.run()];
    expect(a).toBe(b);
    await a;
    expect(r.expireCalls).toBe(1);
  });

  it('keeps the report of the last pass', async () => {
    const c = createCleanup(rig({}).ports);
    expect(c.last()).toBeNull();
    const report = await c.run();
    expect(c.last()).toBe(report);
  });
});

describe('transcript retention in the background pass', () => {
  it('writes nothing when no value was ever stored', async () => {
    const r = rig({ stored: null });
    await createCleanup(r.ports).run();
    expect(r.retention).toEqual([]);
  });

  it('fills only unset accounts with a stored value', async () => {
    const r = rig({ stored: 14 });
    await createCleanup(r.ports).run();
    expect(r.retention).toEqual([{ days: 14, overwrite: false }]);
  });

  it('a failure there is logged, not thrown', async () => {
    const r = rig({ stored: 14 });
    r.ports.applyRetention = async () => {
      throw new Error('disk');
    };
    const report = await createCleanup(r.ports).run();
    expect(report.finishedAt).not.toBe('');
    expect(r.warnings.length).toBe(1);
  });
});

describe('applyRetentionNow', () => {
  it('refuses a blank or invalid preference and writes nothing', async () => {
    const r = rig({ stored: null });
    expect(await createCleanup(r.ports).retentionNow()).toBeNull();
    expect(r.retention).toEqual([]);
  });

  it('overwrites accounts with a valid stored number', async () => {
    const r = rig({ stored: 21 });
    await createCleanup(r.ports).retentionNow();
    expect(r.retention).toEqual([{ days: 21, overwrite: true }]);
  });
});

describe('removeOrphans', () => {
  it('removes a confirmed orphan and drops it from the last report', async () => {
    const r = rig({ owners: [], dirs: ['_wt-x-api'], world: { existing: [WT, path.join(WT, '.git')] } });
    const c = createCleanup(r.ports);
    expect((await c.run()).orphans.map((o) => o.path)).toEqual([WT]);
    const out = await c.removeOrphans([WT]);
    expect(out.removed).toEqual([WT]);
    expect(c.last()?.orphans).toEqual([]);
  });

  it('keeps a folder a run owns and leaves it in the report', async () => {
    const r = rig({ dirs: ['_wt-x-api'], world: { existing: [WT, path.join(WT, '.git')] } });
    const c = createCleanup(r.ports);
    await c.run();
    r.deps.runOwnership = () => 'live'; // a run resumed into it after the list was built
    const out = await c.removeOrphans([WT]);
    expect(out.removed).toEqual([]);
    expect(out.kept[0].reason).toBe('a run owns this folder');
    expect(c.last()?.orphans.map((o) => o.path)).toEqual([WT]);
  });

  it('does nothing without a workspace root', async () => {
    const c = createCleanup(rig({ noRoot: true }).ports);
    expect(await c.removeOrphans([path.join(ROOT, '_wt-a')])).toEqual({ removed: [], kept: [], freedBytes: 0 });
  });
});

describe('a pass and a confirmed removal never overlap', () => {
  it('runs the removal after the pass in flight', async () => {
    let release: () => void = () => undefined;
    const events: string[] = [];
    const r = rig({
      dirs: ['_wt-x-api'],
      world: { existing: [WT, path.join(WT, '.git')] },
      expire: () => new Promise((resolve) => (release = () => { events.push('pass end'); resolve({ removed: 0, freedBytes: 0 }); })),
    });
    const origRename = r.deps.rename;
    r.deps.rename = async (from, to) => { events.push('rename'); return origRename(from, to); };
    const c = createCleanup(r.ports);
    const pass = c.run();
    const removal = c.removeOrphans([WT]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual([]); // the removal is waiting
    release();
    await pass;
    await removal;
    expect(events).toEqual(['pass end', 'rename']);
  });

  it('a failed pass does not block the next removal', async () => {
    const r = rig({ dirs: ['_wt-x-api'], world: { existing: [WT, path.join(WT, '.git')] }, expire: async () => { throw new Error('boom'); } });
    const c = createCleanup(r.ports);
    await expect(c.run()).rejects.toThrow('boom');
    expect((await c.removeOrphans([WT])).removed).toEqual([WT]);
  });
});

describe('stop', () => {
  it('waits for a pass in flight, but only up to the timeout', async () => {
    let release: () => void = () => undefined;
    const r = rig({ expire: () => new Promise((resolve) => (release = () => resolve({ removed: 0, freedBytes: 0 }))) });
    const c = createCleanup(r.ports);
    const pass = c.run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    await c.stop(40);
    expect(Date.now() - started).toBeLessThan(500);
    release();
    await pass;
  });

  it('also waits for a confirmed removal still running', async () => {
    const r = rig({ dirs: ['_wt-x-api'], world: { existing: [WT, path.join(WT, '.git')] } });
    let release: () => void = () => undefined;
    const origSize = r.deps.sizeOf;
    r.deps.sizeOf = (p) => new Promise((resolve) => (release = () => resolve(origSize(p))));
    const c = createCleanup(r.ports);
    const removal = c.removeOrphans([WT]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    let stopped = false;
    const stop = c.stop(2000).then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await removal;
    await stop;
    expect(stopped).toBe(true);
  });

  it('returns at once when idle', async () => {
    await createCleanup(rig({}).ports).stop(10_000);
  });
});
