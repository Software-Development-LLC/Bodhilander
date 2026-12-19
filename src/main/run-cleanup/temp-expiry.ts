/**
 * Expiring Claude's temp folders (#483).
 *
 * `<tmp>/claude/<project folder>/<session id>/…` holds scratchpads, task output
 * and edit diffs, none of it cleaned up by Claude Code. A session folder goes
 * when nothing under it changed for `maxAgeDays` and no live session owns it.
 * Scratchpads hold junctions into real worktrees' `node_modules`, so every
 * delete here goes through `removeTreeSafe`, which removes a link as a link.
 */
import * as fs from 'fs';
import * as path from 'path';
import { newestMtimeSafe, removeTreeSafe, sizeTreeSafe } from './fs-safe';

export interface TempExpiryOptions {
  /** `<tmp>/claude`. */
  root: string;
  maxAgeDays: number;
  now: number;
  /** Session ids that belong to a running session; their folders are never touched. */
  liveSessionIds: ReadonlySet<string>;
  /** Stop between folders when the app is quitting. */
  isCancelled?: () => boolean;
}

export interface TempExpiryResult {
  removed: number;
  freedBytes: number;
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    // A link is never descended into: it is neither a project nor a session folder.
    return entries.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function expireTemp(opts: TempExpiryOptions): Promise<TempExpiryResult> {
  const result: TempExpiryResult = { removed: 0, freedBytes: 0 };
  const cutoff = opts.now - opts.maxAgeDays * 86_400_000;
  for (const project of await subdirs(opts.root)) {
    const projectDir = path.join(opts.root, project);
    for (const session of await subdirs(projectDir)) {
      if (opts.isCancelled?.()) return result;
      if (opts.liveSessionIds.has(session)) continue;
      const dir = path.join(projectDir, session);
      if ((await newestMtimeSafe(dir)) > cutoff) continue;
      result.freedBytes += await sizeTreeSafe(dir);
      await removeTreeSafe(dir);
      result.removed += 1;
    }
    // Drop a project folder that is now empty (rmdir fails, harmlessly, when it is not).
    await fs.promises.rmdir(projectDir).catch(() => undefined);
  }
  return result;
}

/** Bytes and session-folder count under the temp root, for the Storage view. */
export async function measureTemp(root: string): Promise<{ bytes: number; count: number }> {
  let count = 0;
  for (const project of await subdirs(root)) count += (await subdirs(path.join(root, project))).length;
  return { bytes: await sizeTreeSafe(root), count };
}
