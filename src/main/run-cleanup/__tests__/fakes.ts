import * as path from 'path';
import type { CommandResult } from '../../run-engine/reconcile';
import type { CleanupDeps, PrLookup, RunOwnership } from '../worktree-cleanup';

export const ROOT = path.resolve('/work');
export const WT = path.join(ROOT, '_wt-x-api');
export const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
export const fail = (): CommandResult => ({ code: 1, stdout: '', stderr: 'x' });

export interface World {
  status?: string;
  ahead?: string;
  pr?: PrLookup;
  inPr?: boolean;
  touched?: number;
  existing?: string[];
  /** What the run tables say about a path (default: no run holds it). */
  ownership?: Record<string, RunOwnership>;
  /** Folders that cannot be renamed (in use). */
  renameFails?: string[];
  /** File contents readText returns, by absolute path. */
  files?: Record<string, string>;
  /** Branch checked out in the worktree. */
  branch?: string;
  /** Extra answers for git calls, by joined argv. */
  git?: Record<string, CommandResult>;
}

export function make(w: World): { deps: CleanupDeps; removed: string[]; gitCalls: string[][]; renamed: { from: string; to: string }[]; trashed: string[] } {
  const removed: string[] = [];
  const renamed: { from: string; to: string }[] = [];
  const trashed: string[] = [];
  const origin = new Map<string, string>();
  const gitCalls: string[][] = [];
  const existing = new Set((w.existing ?? [WT]).map((p) => path.resolve(p)));
  const deps: CleanupDeps = {
    async git(_cwd, argv) {
      gitCalls.push([...argv]);
      const k = argv.join(' ');
      if (k === 'status --porcelain') return ok(w.status ?? '');
      if (k.startsWith('rev-list')) return ok(w.ahead ?? '0');
      if (w.git?.[k]) return w.git[k];
      if (k === 'branch --show-current') return ok(w.branch ?? 'feat/x');
      if (k.startsWith('remote get-url')) return ok('https://github.com/acme/api.git');
      if (k.includes('--git-common-dir')) return ok(path.join(ROOT, 'api', '.git'));
      if (k.startsWith('cat-file')) return ok();
      if (k.startsWith('merge-base')) return w.inPr ? ok() : fail();
      return ok();
    },
    exists: (p) => existing.has(path.resolve(p)),
    // Deletion works on the `.trash-` copy; report the folder it came from so a test reads naturally.
    removeTree: async (p) => {
      trashed.push(p);
      removed.push(origin.get(p) ?? p);
    },
    rename: async (from, to) => {
      if (w.renameFails?.includes(from)) throw new Error('EBUSY');
      renamed.push({ from, to });
      origin.set(to, from);
      existing.delete(path.resolve(from));
      existing.add(path.resolve(to));
    },
    readText: (p) => w.files?.[path.resolve(p)] ?? null,
    runOwnership: (p) => w.ownership?.[path.resolve(p)] ?? 'none',
    sizeOf: async () => 100,
    lastTouched: async () => w.touched ?? 0,
    lookupPr: async () => w.pr ?? { state: 'merged', headSha: 'abc' },
    now: () => 10 * 86_400_000,
    bodhiRoot: ROOT,
    buildOutput: ['.scannerwork'],
    recentMs: 2 * 86_400_000,
    log: () => undefined,
  };
  return { deps, removed, gitCalls, renamed, trashed };
}

