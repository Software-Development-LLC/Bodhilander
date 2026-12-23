/**
 * Does a run hold this folder? (#483)
 *
 * `_wt-<initiative>-<repo>` and its `-scratch` sibling are reused across runs of an initiative, so the
 * answer comes from two places, both read fresh on every call:
 *  - owner rows: any row naming the path; `live` when its run is not terminal or has a gate open;
 *  - live initiatives: a run that can still work has cut or resumed `_wt-<slug of its key>-*` BEFORE its
 *    owner rows are written, so a folder under that prefix is held even with no row yet.
 * A prefix can match a neighbour (`_wt-ab-` and `_wt-ab-c-api`); that errs towards keeping.
 */
import * as path from 'path';
import type { CleanupOwnerRow } from '../repositories/runs';
import type { RunOwnership } from './worktree-cleanup';

export interface OwnershipSources {
  owners(): CleanupOwnerRow[];
  /** Initiative keys of runs that are not terminal or have a gate open. */
  liveInitiativeKeys(): string[];
  /** `CO-130` → the slug the worktree folder uses. */
  slugify(key: string): string;
  /** Windows paths compare without case. */
  caseInsensitive: boolean;
}

export function createRunOwnership(src: OwnershipSources): (p: string) => RunOwnership {
  const norm = (p: string): string => (src.caseInsensitive ? path.resolve(p).toLowerCase() : path.resolve(p));
  return (p) => {
    const want = norm(p);
    let held: RunOwnership = 'none';
    for (const o of src.owners()) {
      if (norm(o.worktree) !== want && (!o.scratch || norm(o.scratch) !== want)) continue;
      if (o.live) return 'live';
      held = 'finished';
    }
    const name = path.basename(want);
    for (const key of src.liveInitiativeKeys()) {
      const prefix = `_wt-${src.slugify(key)}-`;
      if (name.startsWith(src.caseInsensitive ? prefix.toLowerCase() : prefix)) return 'live';
    }
    return held;
  };
}
