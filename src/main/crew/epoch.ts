/**
 * The epoch fence on the machine side. Every job keeps the epoch it was
 * delivered under, and every frame sent for it carries that epoch. Learning a
 * newer epoch for a hire drops its older jobs and stops its older outbox items.
 */
import type Database from 'better-sqlite3';
import type { DeliverFrame } from './protocol';
import { answerTurn, askFor } from './asks';

export type DeliveryOutcome = 'stored' | 'duplicate' | 'stale';

export class EpochFence {
  constructor(private readonly db: Database.Database) {}

  /** The newest epoch this machine knows for the hire, from sync or from any job. */
  known(hireId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MAX(e) AS e FROM (
           SELECT epoch AS e FROM crew_hire_cache WHERE hire_id = ?
           UNION ALL SELECT MAX(epoch) FROM crew_job WHERE hire_id = ?
         )`,
      )
      .get(hireId, hireId) as { e: number | null } | undefined;
    return row?.e ?? null;
  }

  /** Record a newer epoch for the hire; returns true when it was newer. */
  observe(hireId: string, epoch: number): boolean {
    const current = this.known(hireId);
    if (current !== null && epoch <= current) return false;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO crew_hire_cache (hire_id, epoch) VALUES (?, ?)
           ON CONFLICT(hire_id) DO UPDATE SET epoch = excluded.epoch, updated_at = CURRENT_TIMESTAMP`,
        )
        .run(hireId, epoch);
      this.fenceBelow(hireId, epoch);
    })();
    return true;
  }

  private fenceBelow(hireId: string, epoch: number): void {
    this.db
      .prepare(
        `UPDATE crew_job SET state = 'dropped', updated_at = CURRENT_TIMESTAMP
         WHERE hire_id = ? AND epoch < ? AND state IN ('queued', 'running', 'parked')`,
      )
      .run(hireId, epoch);
    this.db
      .prepare(`UPDATE crew_outbox_local SET state = 'unsendable' WHERE hire_id = ? AND epoch < ? AND state != 'unsendable'`)
      .run(hireId, epoch);
  }

  /** A drop revoke or an unlink: every job for the hire, at any epoch, and nothing more is sent. */
  dropHire(hireId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE crew_job SET state = 'dropped', updated_at = CURRENT_TIMESTAMP
           WHERE hire_id = ? AND state IN ('queued', 'running', 'parked')`,
        )
        .run(hireId);
      this.db.prepare(`UPDATE crew_outbox_local SET state = 'unsendable' WHERE hire_id = ?`).run(hireId);
    })();
  }

  /** An interrupted run's job waits for the next renewal. */
  requeueRunning(hireId: string): void {
    this.db
      .prepare(`UPDATE crew_job SET state = 'queued', updated_at = CURRENT_TIMESTAMP WHERE hire_id = ? AND state = 'running'`)
      .run(hireId);
  }

  /** The epoch to stamp on a lease_revoked: the newest known, never a late stale delivery's. */
  revokeEpoch(hireId: string): number {
    return this.known(hireId) ?? 0;
  }

  /** Store a delivery under its epoch. Older than known is kept as dropped; newer fences the rest. */
  recordDelivery(frame: DeliverFrame): DeliveryOutcome {
    return this.db.transaction((): DeliveryOutcome => {
      const current = this.known(frame.hireId);
      if (current !== null && frame.epoch > current) this.observe(frame.hireId, frame.epoch);
      const stale = current !== null && frame.epoch < current;
      const ask = frame.askId === undefined ? null : askFor(this.db, frame.hireId, frame.askId);
      const turn = ask ? { scope: ask.scope, requestedBy: ask.requestedBy, text: answerTurn(ask, frame.from, frame.text) } : frame;
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text, state, from_hire_id, tainted, ask_id)
           VALUES (?, ?, 'message', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          frame.id, frame.hireId, frame.epoch, turn.scope, turn.requestedBy, frame.from, turn.text, stale ? 'dropped' : 'queued', frame.fromHireId ?? null,
          frame.tainted === true || (frame.askId !== undefined && frame.tainted !== false) ? 1 : 0, frame.askId ?? null,
        );
      if (result.changes === 0) return 'duplicate';
      return stale ? 'stale' : 'stored';
    })();
  }

  /** The epoch a frame about this job is stamped with, or null when the job is gone or fenced. */
  stampFor(jobId: string): { hireId: string; epoch: number } | null {
    const job = this.db.prepare(`SELECT hire_id, epoch, state FROM crew_job WHERE id = ?`).get(jobId) as
      | { hire_id: string; epoch: number; state: string }
      | undefined;
    if (!job || job.state === 'dropped') return null;
    const current = this.known(job.hire_id);
    if (current !== null && job.epoch < current) return null;
    return { hireId: job.hire_id, epoch: job.epoch };
  }
}
