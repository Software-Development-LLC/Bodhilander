/**
 * Whether a file tool's write lands inside the run's own writable roots, so the owner's card
 * would add nothing. Anything not provably inside is false, and the caller raises the card.
 */
import * as fs from 'fs';
import * as path from 'path';

/** The run's sandbox filesystem.allowWrite and denyWrite, exactly as written to its settings. */
export interface WriteRoots {
  allow: readonly string[];
  deny: readonly string[];
}

const PATH_KEY: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

/** The realpath; undefined when nothing is there yet, null when it cannot be read. */
function realOrMissing(p: string): string | null | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

/** The realpath of the deepest existing ancestor with the rest joined on, or null. */
function resolved(p: string): string | null {
  const rest: string[] = [];
  let head = p;
  for (;;) {
    const real = realOrMissing(head);
    if (real === null) return null;
    if (real !== undefined) return path.join(real, ...rest);
    const up = path.dirname(head);
    if (up === head) return null;
    rest.unshift(path.basename(head));
    head = up;
  }
}

/** Every existing component below `root` down to `p` is a plain directory, or the target a single-linked file. */
function plainBelow(root: string, p: string): boolean {
  let at = root;
  for (const part of path.relative(root, p).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(at);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (st.isSymbolicLink()) return false;
    if (at === p) return st.isDirectory() || st.nlink === 1;
    if (!st.isDirectory()) return false;
  }
  return true;
}

/** The roots as checked: each deny entry resolved once, kept with its given spelling, case-folded. */
export interface ResolvedRoots {
  allow: readonly string[];
  denyFolded: readonly string[];
}

const fold = (s: string) => s.toLowerCase();

export function resolveWriteRoots(roots: WriteRoots): ResolvedRoots {
  const denyFolded = roots.deny.flatMap((d) => [resolved(d), d].filter((r): r is string => r !== null).map(fold));
  return { allow: roots.allow, denyFolded: [...new Set(denyFolded)] };
}

const denied = (target: string, given: string, deny: readonly string[]): boolean => deny.some((r) => under(fold(target), r) || under(fold(given), r));

/** The path a file tool writes, as given; undefined for any other tool. */
export function writeTarget(tool: string, input: Record<string, unknown>): unknown {
  const key = PATH_KEY[tool];
  return key ? input[key] : undefined;
}

export function insideWriteRoots(tool: string, input: Record<string, unknown>, roots: ResolvedRoots | null): boolean {
  const given = writeTarget(tool, input);
  if (!roots || typeof given !== 'string' || given.includes('\0') || !path.isAbsolute(given) || path.normalize(given) !== given) return false;
  const target = resolved(given);
  if (target === null || denied(target, given, roots.denyFolded)) return false;
  return roots.allow.some((root) => {
    const real = realOrMissing(root);
    if (real === null || real === undefined || !under(target, real)) return false;
    const lexical = [root, real].find((r) => under(given, r));
    return lexical !== undefined && plainBelow(lexical, given);
  });
}
