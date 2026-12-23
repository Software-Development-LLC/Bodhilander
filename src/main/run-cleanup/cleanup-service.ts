/**
 * The storage cleanup service (#483): reaps worktrees whose PR resolved, plans
 * the orphan sweep, expires Claude's temp folders and bounds account
 * transcripts. Everything is async and yields between folders, so it never
 * blocks startup or quit; `stop()` cancels between folders.
 */
import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import * as runsRepo from '../repositories/runs';
import { getDatabase } from '../database';
import { getPreference } from '../repositories/preferences';
import { runCommand } from '../run-engine/command-runner';
import { bodhiRoot, ghBin, gitPath } from '../run-engine/machine-config';
import {
  CLEANUP_BUILD_OUTPUT_PREF,
  CLEANUP_PERIOD_PREF,
  CLEANUP_TEMP_DAYS_PREF,
  DEFAULT_BUILD_OUTPUT,
  DEFAULT_CLEANUP_PERIOD_DAYS,
  DEFAULT_TEMP_DAYS,
  type CleanupReport,
  type CleanupVerdict,
  type StorageUsage,
} from '../../shared/cleanup-types';
import { removeTreeSafe, sizeTreeSafe } from './fs-safe';
import { applyCleanupPeriod } from './account-retention';
import { expireTemp, measureTemp } from './temp-expiry';
import { planOrphans, reapOwner, removeConfirmed, type CleanupDeps, type PrLookup } from './worktree-cleanup';

const SWEEP_EVERY_MS = 30 * 60_000;
const STARTUP_DELAY_MS = 90_000;
const RECENT_MS = 2 * 86_400_000;

let timer: NodeJS.Timeout | null = null;
let cancelled = false;
let running: Promise<CleanupReport> | null = null;
let lastReport: CleanupReport | null = null;

const accountsRoot = (): string => path.join(app.getPath('userData'), 'claude-accounts');
// Claude Code writes its own scratch folders here, so this is the folder to expire, not one we create.
const tempRoot = (): string => path.join(os.tmpdir(), 'claude'); // NOSONAR(S5443) reads and prunes Claude's folders; creates nothing

function intPref(key: string, fallback: number): number {
  const n = Number(getPreference(key));
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function buildOutput(): string[] {
  const raw = getPreference(CLEANUP_BUILD_OUTPUT_PREF);
  const list = raw ? raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) : [];
  return list.length > 0 ? list : [...DEFAULT_BUILD_OUTPUT];
}

/** The PR for a branch (or number), over REST: GraphQL's budget is shared with the whole app. */
async function lookupPr(slug: string | null, branch: string, prNumber: number | null): Promise<PrLookup> {
  const unknown: PrLookup = { state: 'unknown', headSha: null };
  if (!slug) return unknown;
  let endpoint: string | null = null;
  if (prNumber) endpoint = `repos/${slug}/pulls/${prNumber}`;
  else if (branch) endpoint = `repos/${slug}/pulls?state=all&head=${slug.split('/')[0]}:${encodeURIComponent(branch)}&per_page=5`;
  if (!endpoint) return unknown;
  const res = await runCommand(ghBin(), ['api', endpoint], { timeoutMs: 30_000 });
  if (res.code !== 0) return unknown;
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
    if (rows.length === 0) return { state: 'none', headSha: null };
    const row = rows.find((r) => r.state === 'open') ?? rows[0];
    const head = (row.head as { sha?: string } | undefined)?.sha ?? null;
    if (row.state === 'open') return { state: 'open', headSha: head };
    return { state: row.merged_at ? 'merged' : 'closed', headSha: head };
  } catch {
    return unknown;
  }
}

function realDeps(root: string): CleanupDeps {
  return {
    git: (cwd, argv) => runCommand(gitPath(), argv, { cwd, timeoutMs: 60_000 }),
    exists: (p) => fs.existsSync(p),
    removeTree: removeTreeSafe,
    sizeOf: sizeTreeSafe,
    lastTouched: async (p) => {
      let newest = 0;
      try {
        for (const e of await fs.promises.readdir(p)) {
          if (e === 'node_modules') continue;
          const s = await fs.promises.lstat(path.join(p, e)).catch(() => null);
          if (s) newest = Math.max(newest, s.mtimeMs);
        }
      } catch {
        return Date.now(); // unreadable: treat as touched, so it is kept
      }
      return newest;
    },
    lookupPr,
    now: () => Date.now(),
    bodhiRoot: root,
    buildOutput: buildOutput(),
    recentMs: RECENT_MS,
    log: (line) => log.info(`[Cleanup] ${line}`),
  };
}

function liveSessionIds(): Set<string> {
  try {
    const rows = getDatabase().prepare('SELECT claude_session_id FROM sessions WHERE ended_at IS NULL AND claude_session_id IS NOT NULL').all() as { claude_session_id: string }[];
    return new Set(rows.map((r) => r.claude_session_id));
  } catch {
    return new Set();
  }
}

function listDir(root: string): string[] {
  try {
    return fs.readdirSync(root);
  } catch {
    return [];
  }
}

/** Items 1-3 of #483: reap resolved owners, list orphans (never deleting them), expire temp. */
export function runCleanup(): Promise<CleanupReport> {
  if (running) return running;
  running = (async (): Promise<CleanupReport> => {
    const report: CleanupReport = { removed: [], kept: [], freedBytes: 0, orphans: [], tempRemoved: 0, finishedAt: '' };
    const root = bodhiRoot();
    if (root) {
      const deps = realDeps(root);
      const known = new Set<string>();
      for (const owner of runsRepo.listCleanupOwners()) {
        known.add(path.resolve(owner.worktree));
        if (owner.scratch) known.add(path.resolve(owner.scratch));
        if (cancelled) break;
        if (owner.prNumber === null && !owner.prUrl) continue; // no PR yet: nothing resolved
        try {
          const one = await reapOwner(deps, owner);
          report.removed.push(...one.removed);
          report.kept.push(...one.kept);
          report.freedBytes += one.freedBytes;
        } catch (err) {
          log.warn(`[Cleanup] ${owner.worktree}:`, err);
        }
      }
      if (!cancelled) report.orphans = await planOrphans(deps, listDir, known);
    }
    if (!cancelled) {
      const temp = await expireTemp({
        root: tempRoot(),
        maxAgeDays: intPref(CLEANUP_TEMP_DAYS_PREF, DEFAULT_TEMP_DAYS),
        now: Date.now(),
        liveSessionIds: liveSessionIds(),
        isCancelled: () => cancelled,
      });
      report.tempRemoved = temp.removed;
      report.freedBytes += temp.freedBytes;
    }
    await applyCleanupPeriod(accountsRoot(), intPref(CLEANUP_PERIOD_PREF, DEFAULT_CLEANUP_PERIOD_DAYS)).catch((err) => log.warn('[Cleanup] retention:', err));
    report.finishedAt = new Date().toISOString();
    lastReport = report;
    return report;
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Delete the orphan folders a person confirmed (each re-judged first). */
export async function removeConfirmedOrphans(paths: string[]): Promise<{ removed: string[]; kept: CleanupVerdict[]; freedBytes: number }> {
  const root = bodhiRoot();
  if (!root) return { removed: [], kept: [], freedBytes: 0 };
  const out = await removeConfirmed(realDeps(root), paths);
  if (lastReport) lastReport = { ...lastReport, orphans: lastReport.orphans.filter((o) => !out.removed.includes(o.path)) };
  return out;
}

export function lastCleanupReport(): CleanupReport | null {
  return lastReport;
}

export async function storageUsage(): Promise<StorageUsage> {
  const root = bodhiRoot();
  let worktreeBytes = 0;
  let worktreeCount = 0;
  if (root) {
    for (const name of listDir(root)) {
      if (!name.startsWith('_wt-')) continue;
      worktreeCount += 1;
      worktreeBytes += await sizeTreeSafe(path.join(root, name));
    }
  }
  const temp = await measureTemp(tempRoot());
  let transcriptBytes = 0;
  for (const name of listDir(accountsRoot())) transcriptBytes += await sizeTreeSafe(path.join(accountsRoot(), name, '.claude', 'projects'));
  return { worktreeBytes, worktreeCount, tempBytes: temp.bytes, tempCount: temp.count, transcriptBytes, bodhiRoot: root };
}

/** Re-apply transcript retention now (after the setting changes). */
export async function applyRetentionNow(): Promise<unknown> {
  // Only a valid stored number overwrites accounts; a blank or bad value must never fall back to the default here.
  const n = Number(getPreference(CLEANUP_PERIOD_PREF));
  if (!Number.isInteger(n) || n < 1) return null;
  return applyCleanupPeriod(accountsRoot(), n, true);
}

export function startCleanupService(): void {
  if (timer) return;
  cancelled = false;
  const tick = (): void => {
    void runCleanup().catch((err) => log.warn('[Cleanup] pass failed:', err));
  };
  // Late and then slow: a sweep must never compete with the app starting up.
  timer = setTimeout(function again() {
    tick();
    timer = setTimeout(again, SWEEP_EVERY_MS);
    timer.unref?.();
  }, STARTUP_DELAY_MS);
  timer.unref?.();
}

export function stopCleanupService(): void {
  cancelled = true;
  if (timer) clearTimeout(timer);
  timer = null;
}
