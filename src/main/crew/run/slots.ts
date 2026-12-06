/**
 * Run slots: one chat or routine run per hire and `crew.maxRuns` per machine.
 * A queued chat beats a queued routine for the next free slot. Builds have their
 * own pool, outside maxRuns, so a hire can chat while its build runs.
 */
export type SlotKind = 'chat' | 'routine' | 'build';

export interface Slot {
  readonly hireId: string;
  readonly kind: SlotKind;
  release(): void;
}

export interface QueuedJob {
  id: string;
  hireId: string;
  kind: SlotKind;
}

export const DEFAULT_MAX_RUNS = 2;
export const MAX_BUILD_RUNS = 1;

const isBuild = (kind: SlotKind) => kind === 'build';

export class RunSlots {
  private readonly held = new Set<Slot>();

  constructor(
    private readonly maxRuns: () => number = () => DEFAULT_MAX_RUNS,
    private readonly maxBuildRuns = MAX_BUILD_RUNS,
  ) {}

  private max(): number {
    const n = Math.floor(this.maxRuns());
    return Number.isFinite(n) && n >= 1 ? n : DEFAULT_MAX_RUNS;
  }

  private pool(build: boolean): Slot[] {
    return [...this.held].filter((s) => isBuild(s.kind) === build);
  }

  /** Whether the hire holds a slot in the pool `kind` draws from: chats and routines share one, builds have their own. */
  busy(hireId: string, kind: SlotKind = 'chat'): boolean {
    return this.pool(isBuild(kind)).some((s) => s.hireId === hireId);
  }

  inUse(): number {
    return this.pool(false).length;
  }

  buildsInUse(): number {
    return this.pool(true).length;
  }

  private free(build: boolean): number {
    return (build ? this.maxBuildRuns : this.max()) - this.pool(build).length;
  }

  tryAcquire(hireId: string, kind: SlotKind): Slot | null {
    if (this.free(isBuild(kind)) <= 0 || this.busy(hireId, kind)) return null;
    const slot: Slot = {
      hireId,
      kind,
      release: () => {
        this.held.delete(slot);
      },
    };
    this.held.add(slot);
    return slot;
  }

  /** The jobs to start now, from the queue in its order: chats first, one per free hire, then builds in their own pool. */
  pick(queue: readonly QueuedJob[]): QueuedJob[] {
    const out: QueuedJob[] = [];
    for (const build of [false, true]) {
      const free = this.free(build);
      const taken = new Set(this.pool(build).map((s) => s.hireId));
      let picked = 0;
      for (const kind of build ? (['build'] as const) : (['chat', 'routine'] as const)) {
        for (const job of queue) {
          if (picked >= free) break;
          if (job.kind !== kind || taken.has(job.hireId)) continue;
          taken.add(job.hireId);
          out.push(job);
          picked += 1;
        }
      }
    }
    return out;
  }
}
