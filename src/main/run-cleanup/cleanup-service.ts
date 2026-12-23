/**
 * The storage cleanup service (#483): wires the real database, file system,
 * git and `gh` into `cleanup-core` and owns the timer. Reaps worktrees whose
 * PR resolved (only for finished runs), plans the orphan sweep, expires
 * Claude's temp folders and bounds account transcripts.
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
  DEFAULT_TEMP_DAYS,
  type CleanupReport,
  type CleanupVerdict,
  type StorageUsage,
} from '../../shared/cleanup-types';
import { removeTreeSafe, sizeTreeSafe } from './fs-safe';
import { applyCleanupPeriod } from './account-retention';
import { createCleanup } from './cleanup-core';
import { lookupPrWith } from './pr-lookup';
import { expireTemp, measureTemp } from './temp-expiry';
import type { CleanupDeps, RunOwnership } from './worktree-cleanup';

const SWEEP_EVERY_MS = 30 * 60_000;
const STARTUP_DELAY_MS = 90_000;
const RECENT_MS = 2 * 86_400_000;
/** How long quitting waits for a pass partway through a folder before going on without it. */
const QUIT_WAIT_MS = 1_200;

let timer: NodeJS.Timeout | null = null;

const accountsRoot = (): string => path.join(app.getPath('userData'), 'claude-accounts');
// Claude Code writes its own scratch folders here, so this is the folder to expire, not one we create.
// It is not ours, so `expireTemp` checks it is a real directory this user owns before deleting under it.
const tempRoot = (): string => path.join(os.tmpdir(), 'claude');

function intPref(key: string, fallback: number): number {
  const n = Number(getPreference(key));
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function buildOutput(): string[] {
  const raw = getPreference(CLEANUP_BUILD_OUTPUT_PREF);
  const list = raw ? raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) : [];
  return list.length > 0 ? list : [...DEFAULT_BUILD_OUTPUT];
}

const samePath = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/** Read fresh on every call: a run can take a folder at any moment. */
function runOwnership(p: string): RunOwnership {
  const want = samePath(p);
  let held: RunOwnership = 'none';
  for (const o of runsRepo.listCleanupOwners()) {
    if (samePath(o.worktree) !== want && (!o.scratch || samePath(o.scratch) !== want)) continue;
    if (o.live) return 'live';
    held = 'finished';
  }
  return held;
}

function realDeps(root: string): CleanupDeps {
  return {
    git: (cwd, argv) => runCommand(gitPath(), argv, { cwd, timeoutMs: 60_000 }),
    exists: (p) => fs.existsSync(p),
    removeTree: removeTreeSafe,
    rename: (from, to) => fs.promises.rename(from, to),
    runOwnership,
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
    lookupPr: (slug, branch, prNumber) => lookupPrWith((args) => runCommand(ghBin(), [...args], { timeoutMs: 30_000 }), slug, branch, prNumber),
    now: () => Date.now(),
    bodhiRoot: root,
    buildOutput: buildOutput(),
    recentMs: RECENT_MS,
    log: (line) => log.info(`[Cleanup] ${line}`),
  };
}

/** Claude session ids a running session or an open gate owns: their temp folders are never expired. */
function liveSessionIds(): Set<string> {
  try {
    const db = getDatabase();
    const sessions = db.prepare('SELECT claude_session_id FROM sessions WHERE ended_at IS NULL AND claude_session_id IS NOT NULL').all() as { claude_session_id: string }[];
    // A gate waiting on a person keeps its scratchpad however long it waits.
    const gates = db.prepare('SELECT claude_session_id FROM run_gates WHERE ended_at IS NULL AND claude_session_id IS NOT NULL').all() as { claude_session_id: string }[];
    return new Set([...sessions, ...gates].map((r) => r.claude_session_id));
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

function storedPeriodDays(): number | null {
  const raw = getPreference(CLEANUP_PERIOD_PREF);
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

const cleanup = createCleanup({
  deps: () => {
    const root = bodhiRoot();
    return root ? realDeps(root) : null;
  },
  owners: () => runsRepo.listCleanupOwners(),
  listDir,
  expireTemp: async (isCancelled) => {
    const out = await expireTemp({
      root: tempRoot(),
      maxAgeDays: intPref(CLEANUP_TEMP_DAYS_PREF, DEFAULT_TEMP_DAYS),
      now: Date.now(),
      liveSessionIds: liveSessionIds(),
      isCancelled,
    });
    if (out.skipped) log.warn(`[Cleanup] temp expiry skipped: ${out.skipped}`);
    return out;
  },
  storedPeriodDays,
  applyRetention: (days, overwrite) => applyCleanupPeriod(accountsRoot(), days, overwrite),
  warn: (message, err) => log.warn(message, err),
});

/** Items 1-3 of #483: reap resolved owners, list orphans (never deleting them), expire temp. */
export const runCleanup = (): Promise<CleanupReport> => cleanup.run();

/** Delete the orphan folders a person confirmed (each re-judged first). */
export const removeConfirmedOrphans = (paths: string[]): Promise<{ removed: string[]; kept: CleanupVerdict[]; freedBytes: number }> => cleanup.removeOrphans(paths);

export const lastCleanupReport = (): CleanupReport | null => cleanup.last();

/** Re-apply transcript retention now (after the setting changes). */
export const applyRetentionNow = (): Promise<unknown> => cleanup.retentionNow();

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

export function startCleanupService(): void {
  if (timer) return;
  cleanup.resume();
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

/** Stop the timer, cancel between folders and wait (briefly) for a pass partway through one. */
export async function stopCleanupService(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  await cleanup.stop(QUIT_WAIT_MS);
}
