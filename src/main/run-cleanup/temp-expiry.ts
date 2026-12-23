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
  /** Why the pass did nothing, when the root could not be trusted. */
  skipped?: string;
}

/**
 * Null when `root` is safe to scan and delete under, else why not.
 *
 * The temp folder is not ours: on Linux it is `/tmp/claude`, a world-writable place where another user
 * can create that name first, as a link to somebody's home folder. `readdir` follows a link at the root,
 * so everything below would be judged and deleted there. The root must itself be a real directory (not
 * a link), and on POSIX owned by this user with no group or world write bit. A root that does not exist
 * is fine: there is nothing to expire.
 */
export async function untrustedRootReason(root: string): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(root);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : `cannot read ${root}`;
  }
  if (stat.isSymbolicLink()) return `${root} is a link`;
  if (!stat.isDirectory()) return `${root} is not a directory`;
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) return `${root} is owned by another user`;
    if ((stat.mode & 0o022) !== 0) return `${root} is writable by its group or everyone`;
  }
  return null;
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
  const untrusted = await untrustedRootReason(opts.root);
  if (untrusted) return { ...result, skipped: untrusted };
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
  if (await untrustedRootReason(root)) return { bytes: 0, count: 0 };
  let count = 0;
  for (const project of await subdirs(root)) count += (await subdirs(path.join(root, project))).length;
  return { bytes: await sizeTreeSafe(root), count };
}
