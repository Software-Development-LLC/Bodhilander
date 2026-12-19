/**
 * Bound transcripts per managed account (#483).
 *
 * Claude Code prunes its own `projects` transcripts when `cleanupPeriodDays`
 * is set in the config dir's `settings.json`. This writes that one key into
 * every `<accountsRoot>/<id>/.claude/settings.json` (only where unset unless told to overwrite), leaving the rest of the
 * file alone. A file that is not valid JSON is skipped, never overwritten.
 */
import * as fs from 'fs';
import * as path from 'path';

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
    let settings: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        result.skipped.push({ file, reason: 'not a JSON object' });
        continue;
      }
      settings = parsed as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        result.skipped.push({ file, reason: 'not valid JSON' });
        continue;
      }
      try {
        await fs.promises.access(dir);
      } catch {
        continue; // an account folder with no config dir yet
      }
    }
    if (settings.cleanupPeriodDays === days) continue;
    if (!overwrite && settings.cleanupPeriodDays !== undefined) continue;
    settings.cleanupPeriodDays = days;
    const tmp = `${file}.tmp-${process.pid}`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    await fs.promises.rename(tmp, file);
    result.updated.push(file);
  }
  return result;
}
