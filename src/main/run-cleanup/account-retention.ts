/**
 * Bound transcripts per managed account (#483).
 *
 * Claude Code prunes its own `projects` transcripts when `cleanupPeriodDays`
 * is set in the config dir's `settings.json`. This writes that one key into
 * every `<accountsRoot>/<id>/.claude/settings.json` (only where unset unless
 * told to overwrite), leaving the rest of the file alone.
 *
 * It uses `loadClaudeSettings` / `writeClaudeSettings`, the same helpers the
 * statusline and MCP setup use: an empty file reads as `{}`, a file that is
 * not a JSON object is skipped and never overwritten, and the read and the
 * write are both synchronous with nothing awaited between them, so a pass
 * cannot interleave with another writer of the same file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadClaudeSettings, writeClaudeSettings } from '../claude-settings';

export interface RetentionResult {
  updated: string[];
  /** Files left alone, with why. */
  skipped: { file: string; reason: string }[];
}

/**
 * `overwrite` false (the background pass) only fills an account that has no
 * `cleanupPeriodDays`; a value already there was chosen by someone and stays.
 * True is for the person changing the setting in Settings → Storage.
 */
export async function applyCleanupPeriod(accountsRoot: string, days: number, overwrite = false): Promise<RetentionResult> {
  const result: RetentionResult = { updated: [], skipped: [] };
  if (!Number.isInteger(days) || days < 1) return result;
  let ids: string[];
  try {
    ids = (await fs.promises.readdir(accountsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return result;
  }
  for (const id of ids) {
    const dir = path.join(accountsRoot, id, '.claude');
    const file = path.join(dir, 'settings.json');
    if (!fs.existsSync(dir)) continue; // an account folder with no config dir yet
    const settings = loadClaudeSettings(dir, false);
    if (settings === null) {
      result.skipped.push({ file, reason: 'not a valid JSON object' });
      continue;
    }
    if (settings.cleanupPeriodDays === days) continue;
    if (!overwrite && settings.cleanupPeriodDays !== undefined) continue;
    if (writeClaudeSettings({ ...settings, cleanupPeriodDays: days }, dir)) result.updated.push(file);
    else result.skipped.push({ file, reason: 'could not write it' });
  }
  return result;
}
