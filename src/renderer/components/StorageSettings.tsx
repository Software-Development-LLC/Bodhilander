import React, { useCallback, useEffect, useRef, useState } from 'react';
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

/** `1.4 GB`, `820 MB`: sizes for the Storage view. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function defaultFor(key: string): string {
  if (key === CLEANUP_PERIOD_PREF) return String(DEFAULT_CLEANUP_PERIOD_DAYS);
  if (key === CLEANUP_TEMP_DAYS_PREF) return String(DEFAULT_TEMP_DAYS);
  return DEFAULT_BUILD_OUTPUT.join(', ');
}

/**
 * Settings → Storage (#483): what runs leave on disk, the retention settings,
 * and "Clean up now". Worktrees cut outside the app are listed with a verdict
 * and removed only after the person confirms the list.
 */
export const StorageSettings: React.FC = () => {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [report, setReport] = useState<CleanupReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcriptDays, setTranscriptDays] = useState(String(DEFAULT_CLEANUP_PERIOD_DAYS));
  const [tempDays, setTempDays] = useState(String(DEFAULT_TEMP_DAYS));
  const [buildOutput, setBuildOutput] = useState(DEFAULT_BUILD_OUTPUT.join(', '));

  const saved = useRef<Record<string, string> | null>(null);

  const refresh = useCallback(async () => {
    try {
      setUsage(await window.electronAPI.cleanupUsage());
      setReport(await window.electronAPI.cleanupLast());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read storage use');
    }
  }, []);

  useEffect(() => {
    void refresh();
    void Promise.all([CLEANUP_PERIOD_PREF, CLEANUP_TEMP_DAYS_PREF, CLEANUP_BUILD_OUTPUT_PREF].map((k) => window.electronAPI.getPreference(k)))
      .then(([t, d, b]) => {
        if (t) setTranscriptDays(t);
        if (d) setTempDays(d);
        if (b) setBuildOutput(b);
        // What is stored (nothing, if never set): a blur with the same text is not a change.
        saved.current = { [CLEANUP_PERIOD_PREF]: t ?? '', [CLEANUP_TEMP_DAYS_PREF]: d ?? '', [CLEANUP_BUILD_OUTPUT_PREF]: b ?? '' };
      })
      .catch(() => undefined);
  }, [refresh]);

  const save = async (key: string, value: string): Promise<void> => {
    const next = value.trim();
    // Nothing stored yet and the field still shows its default, or the text is as stored: leave it.
    // Saving would rewrite every account's cleanupPeriodDays for no reason.
    if (saved.current === null) return;
    const before = saved.current[key] ?? '';
    if (key !== CLEANUP_BUILD_OUTPUT_PREF && !/^[1-9]\d*$/.test(next)) {
      // Empty, 0 or not a whole number: keep what was stored and show it again.
      const back = before || defaultFor(key);
      if (key === CLEANUP_PERIOD_PREF) setTranscriptDays(back);
      else setTempDays(back);
      return;
    }
    if (next === before) return;
    if (before === '' && next === defaultFor(key)) return;
    try {
      await window.electronAPI.setPreference(key, next);
      saved.current = { ...saved.current, [key]: next };
      if (key === CLEANUP_PERIOD_PREF) await window.electronAPI.cleanupApplyRetention();
    } catch {
      setError('That setting did not save');
    }
  };

  const cleanNow = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setReport(await window.electronAPI.cleanupRun());
      setUsage(await window.electronAPI.cleanupUsage());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Cleanup failed');
    } finally {
      setBusy(false);
    }
  };

  const removable: CleanupVerdict[] = report?.orphans.filter((o) => o.verdict === 'remove') ?? [];
  const kept: CleanupVerdict[] = [...(report?.orphans.filter((o) => o.verdict === 'keep') ?? []), ...(report?.kept ?? [])];

  const confirmOrphans = async (): Promise<void> => {
    setBusy(true);
    try {
      await window.electronAPI.cleanupRemoveOrphans(removable.map((o) => o.path));
      setReport(await window.electronAPI.cleanupLast());
      setUsage(await window.electronAPI.cleanupUsage());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Removal failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="storage-settings">
      <h3>Storage</h3>
      <p>
        Runs leave worktrees, scratch folders, temp files and transcripts behind. A worktree is removed when its pull request
        merges or closes, unless it has uncommitted changes or unpushed commits.
      </p>
      {usage ? (
        <ul aria-label="Storage use">
          <li>Run worktrees: {formatBytes(usage.worktreeBytes)} in {usage.worktreeCount} folders</li>
          <li>Claude temp folders: {formatBytes(usage.tempBytes)} in {usage.tempCount} sessions</li>
          <li>Account transcripts: {formatBytes(usage.transcriptBytes)}</li>
        </ul>
      ) : (
        <p>Measuring…</p>
      )}
      {usage && !usage.bodhiRoot && <p>Set the workspace root under Run Engine to clean up worktrees.</p>}

      <label>
        <span>Keep transcripts for (days)</span>
        <input type="number" min={1} value={transcriptDays} onChange={(e) => setTranscriptDays(e.target.value)} onBlur={() => void save(CLEANUP_PERIOD_PREF, transcriptDays)} />
      </label>
      <label>
        <span>Expire Claude temp folders after (days)</span>
        <input type="number" min={1} value={tempDays} onChange={(e) => setTempDays(e.target.value)} onBlur={() => void save(CLEANUP_TEMP_DAYS_PREF, tempDays)} />
      </label>
      <label>
        <span>Untracked build output that never blocks removal</span>
        <input value={buildOutput} onChange={(e) => setBuildOutput(e.target.value)} onBlur={() => void save(CLEANUP_BUILD_OUTPUT_PREF, buildOutput)} />
      </label>

      <button disabled={busy} onClick={() => void cleanNow()}>{busy ? 'Cleaning…' : 'Clean up now'}</button>
      {error && <p role="alert">{error}</p>}

      {report && (
        <div>
          <p>Last pass: removed {report.removed.length} folders and {report.tempRemoved} temp sessions, freed {formatBytes(report.freedBytes)}.</p>
          {removable.length > 0 && (
            <div>
              <p>{removable.length} worktrees are clean and fully pushed ({formatBytes(removable.reduce((n, o) => n + o.bytes, 0))}):</p>
              <ul>{removable.map((o) => <li key={o.path}>{o.path} — {formatBytes(o.bytes)}</li>)}</ul>
              <button disabled={busy} onClick={() => void confirmOrphans()}>Remove these {removable.length}</button>
            </div>
          )}
          {kept.length > 0 && (
            <div>
              <p>Kept:</p>
              <ul>{kept.map((o) => <li key={o.path}>{o.path} — {o.reason}</li>)}</ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
