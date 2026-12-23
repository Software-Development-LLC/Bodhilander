/**
 * The cleanup passes (#483) with every outside thing injected: the database,
 * the file system, git and `gh`, the clock. `cleanup-service.ts` wires the real
 * ones; a test wires fakes. Everything is async and yields between folders, so
 * it never blocks startup or quit; `stop()` cancels between folders.
 */
import * as path from 'path';
import type { CleanupReport, CleanupVerdict } from '../../shared/cleanup-types';
import type { CleanupOwnerRow } from '../repositories/runs';
import type { TempExpiryResult } from './temp-expiry';
import { planOrphans, reapOwner, removeConfirmed, sweepTrash, type CleanupDeps } from './worktree-cleanup';

export interface CleanupPorts {
  /** Null when no workspace root is configured. */
  deps(): CleanupDeps | null;
  owners(): CleanupOwnerRow[];
  listDir(root: string): string[];
  expireTemp(isCancelled: () => boolean): Promise<TempExpiryResult>;
  /** The transcript days a person stored, or null when none (or a bad one) is stored. */
  storedPeriodDays(): number | null;
  applyRetention(days: number, overwrite: boolean): Promise<unknown>;
  warn(message: string, err?: unknown): void;
}

export interface Cleanup {
  run(): Promise<CleanupReport>;
  removeOrphans(paths: string[]): Promise<{ removed: string[]; kept: CleanupVerdict[]; freedBytes: number }>;
  last(): CleanupReport | null;
  retentionNow(): Promise<unknown>;
  /** Cancel between folders and wait for the pass in flight, up to `timeoutMs`. */
  stop(timeoutMs: number): Promise<void>;
  /** Allow passes again after `stop()`. */
  resume(): void;
}

export function createCleanup(ports: CleanupPorts): Cleanup {
  let cancelled = false;
  let running: Promise<CleanupReport> | null = null;
  let lastReport: CleanupReport | null = null;
  // A pass and a person's confirmed removal never overlap: both move and delete folders.
  const settled: Promise<unknown> = Promise.resolve();
  let queue: Promise<unknown> = settled;
  const exclusive = <T>(job: () => Promise<T>): Promise<T> => {
    const result = queue.then(job, job);
    queue = result.catch(() => undefined);
    return result;
  };

  /** Reap each finished owner whose PR resolved; returns every path a run row names. */
  const reapFinished = async (deps: CleanupDeps, report: CleanupReport): Promise<Set<string>> => {
    const known = new Set<string>();
    for (const owner of ports.owners()) {
      known.add(path.resolve(owner.worktree));
      if (owner.scratch) known.add(path.resolve(owner.scratch));
      if (cancelled) break;
      if (owner.prNumber === null && !owner.prUrl) continue; // no PR yet: nothing resolved
      // A live run (not terminal, or a gate open) may be using this folder, whatever its PR says. Rows of
      // different runs can share one path, so `reapOwner` also asks who else holds it.
      if (owner.live) continue;
      try {
        const one = await reapOwner(deps, owner);
        report.removed.push(...one.removed);
        report.kept.push(...one.kept);
        report.freedBytes += one.freedBytes;
      } catch (err) {
        ports.warn(`[Cleanup] ${owner.worktree}:`, err);
      }
    }
    return known;
  };

  const pass = async (): Promise<CleanupReport> => {
    const report: CleanupReport = { removed: [], kept: [], freedBytes: 0, orphans: [], tempRemoved: 0, finishedAt: '' };
    const deps = ports.deps();
    if (deps) {
      report.freedBytes += await sweepTrash(deps, ports.listDir(deps.bodhiRoot));
      const known = await reapFinished(deps, report);
      if (!cancelled) report.orphans = await planOrphans(deps, ports.listDir, known);
    }
    if (!cancelled) {
      const temp = await ports.expireTemp(() => cancelled);
      report.tempRemoved = temp.removed;
      report.freedBytes += temp.freedBytes;
    }
    // Only a value someone stored goes into accounts; with none stored, Claude Code's own default applies.
    const days = ports.storedPeriodDays();
    if (days !== null && !cancelled) await ports.applyRetention(days, false).catch((err) => ports.warn('[Cleanup] retention:', err));
    report.finishedAt = new Date().toISOString();
    lastReport = report;
    return report;
  };

  return {
    run() {
      if (running) return running;
      running = exclusive(pass).finally(() => {
        running = null;
      });
      return running;
    },
    removeOrphans(paths) {
      return exclusive(async () => {
        const deps = ports.deps();
        if (!deps) return { removed: [], kept: [], freedBytes: 0 };
        const out = await removeConfirmed(deps, paths);
        if (lastReport) lastReport = { ...lastReport, orphans: lastReport.orphans.filter((o) => !out.removed.includes(o.path)) };
        return out;
      });
    },
    last: () => lastReport,
    async retentionNow() {
      // Only a valid stored number overwrites accounts; a blank or bad value must never fall back to the default here.
      const days = ports.storedPeriodDays();
      if (days === null) return null;
      return ports.applyRetention(days, true);
    },
    async stop(timeoutMs) {
      cancelled = true;
      // The pass in flight, and any confirmed removal queued or running behind it.
      const inFlight = queue;
      if (!running && inFlight === settled) return;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      });
      await Promise.race([inFlight.then(() => undefined, () => undefined), limit]);
      if (timer) clearTimeout(timer);
    },
    resume() {
      cancelled = false;
    },
  };
}
