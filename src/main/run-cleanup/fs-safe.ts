/**
 * Link-safe filesystem helpers for cleanup.
 *
 * A scratchpad holds junctions (Windows) or symlinks into a live worktree's
 * `node_modules`. Anything that FOLLOWS one while deleting wipes a live
 * worktree's dependencies. Every function here uses `lstat`: a link is a leaf,
 * removed as a link, and its target is never read or touched.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Remove `target` and everything under it, deleting links as links. */
export async function removeTreeSafe(target: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await unlinkLeaf(target, stat);
    return;
  }
  for (const name of await fs.promises.readdir(target)) {
    await removeTreeSafe(path.join(target, name));
  }
  await fs.promises.rmdir(target);
}

/** A file or link. A Windows directory junction answers `unlink` with EPERM; `rmdir` removes the link itself. */
async function unlinkLeaf(target: string, stat: fs.Stats): Promise<void> {
  try {
    await fs.promises.unlink(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === 'EPERM' || code === 'EISDIR') && (stat.isSymbolicLink() || stat.isDirectory())) {
      await fs.promises.rmdir(target);
      return;
    }
    throw err;
  }
}

/** Bytes under `target`, links counted as their own tiny entry and never followed. */
export async function sizeTreeSafe(target: string): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return stat.size;
  let total = 0;
  let names: string[];
  try {
    names = await fs.promises.readdir(target);
  } catch {
    return 0;
  }
  for (const name of names) total += await sizeTreeSafe(path.join(target, name));
  return total;
}

/** Newest mtime (ms) under `target`, links not followed. 0 when unreadable. */
export async function newestMtimeSafe(target: string): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch {
    return 0;
  }
  // A link says nothing about activity (it was made once, and its target is not ours to read).
  if (stat.isSymbolicLink()) return 0;
  let newest = stat.mtimeMs;
  if (!stat.isDirectory()) return newest;
  let names: string[];
  try {
    names = await fs.promises.readdir(target);
  } catch {
    return newest;
  }
  for (const name of names) newest = Math.max(newest, await newestMtimeSafe(path.join(target, name)));
  return newest;
}

/** True when `child` is strictly inside `parent` (after resolving `..`). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}
