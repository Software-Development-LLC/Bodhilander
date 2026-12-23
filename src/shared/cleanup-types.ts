/**
 * Shapes shared by the storage-cleanup service (main) and Settings → Storage
 * (renderer). Plain data, so they cross the IPC boundary unchanged.
 */

/** Why a folder is kept or removed, with its size. */
export interface CleanupVerdict {
  /** Absolute path of the worktree or scratch folder. */
  path: string;
  /** `remove` is safe to delete; `keep` has a reason. */
  verdict: 'remove' | 'keep';
  /** Present when `verdict` is `keep`. */
  reason: string | null;
  /** Bytes on disk (links counted as links, never followed). 0 when not measured. */
  bytes: number;
}

export interface StorageUsage {
  worktreeBytes: number;
  worktreeCount: number;
  tempBytes: number;
  tempCount: number;
  transcriptBytes: number;
  /** Null when no workspace root is configured. */
  bodhiRoot: string | null;
}

export interface CleanupReport {
  /** Folders removed this pass. */
  removed: string[];
  /** Folders kept, each with the reason. */
  kept: CleanupVerdict[];
  freedBytes: number;
  /** Orphan worktrees awaiting a person's confirmation (never deleted without it). */
  orphans: CleanupVerdict[];
  tempRemoved: number;
  finishedAt: string;
}

/** Days of transcripts Claude Code keeps per managed account (`cleanupPeriodDays`). */
export const CLEANUP_PERIOD_PREF = 'cleanup.transcriptDays';
export const CLEANUP_TEMP_DAYS_PREF = 'cleanup.tempDays';
export const CLEANUP_BUILD_OUTPUT_PREF = 'cleanup.buildOutput';
export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
export const DEFAULT_TEMP_DAYS = 7;
/** Untracked build output that never counts as uncommitted work. */
export const DEFAULT_BUILD_OUTPUT = ['.scannerwork'];
