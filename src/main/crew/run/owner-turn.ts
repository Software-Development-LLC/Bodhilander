/**
 * A turn this machine gives a hire on its own: queued like a routine, in the owner's scope. Its answer
 * goes into the conversation it was given, else to the owner. Only on the hire's home machine, while it
 * may run and holds a lease.
 */
import type Database from 'better-sqlite3';
import { derivedUuid } from '../hub-client';
import { ownerPersonId, RUNS_ROUTINES } from '../schedule/scheduler';

export interface TurnHub {
  canStart(hireId: string, epoch: number): boolean;
  knownEpoch(hireId: string): number | null;
}

function hireData(db: Database.Database, hireId: string): Record<string, unknown> {
  const row = db.prepare(`SELECT data, home_machine_id FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string; home_machine_id: string | null } | undefined;
  try {
    const data = JSON.parse(row?.data ?? '{}') as unknown;
    const body = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    return { ...body, homeMachineId: typeof body.homeMachineId === 'string' ? body.homeMachineId : (row?.home_machine_id ?? null) };
  } catch {
    return {};
  }
}

/** The epoch to run the hire under here, or null when it is not this machine's to run now. */
export function hireRunsHere(db: Database.Database, hub: TurnHub, machineId: string | null, hireId: string): number | null {
  if (!machineId) return null;
  const hire = hireData(db, hireId);
  if (hire.homeMachineId !== machineId || !RUNS_ROUTINES.has(hire.state)) return null;
  const epoch = hub.knownEpoch(hireId) ?? (typeof hire.epoch === 'number' ? hire.epoch : null);
  return epoch !== null && hub.canStart(hireId, epoch) ? epoch : null;
}

/** Queues the turn once per key: its job id, whether queued now or before; null when the hire cannot run here. */
export function queueOwnerTurn(db: Database.Database, hub: TurnHub, machineId: string | null, hireId: string, key: string, text: string, inboundId: string | null = null): string | null {
  const epoch = hireRunsHere(db, hub, machineId, hireId);
  const requestedBy = ownerPersonId(db, hireId);
  if (epoch === null || !requestedBy) return null;
  const id = derivedUuid(`owner-turn:${hireId}:${key}`);
  db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state)
       VALUES (?, ?, 'routine', ?, 'owner', ?, ?, 'queued')`,
    ).run(id, hireId, epoch, requestedBy, text);
    if (inboundId) db.prepare(`INSERT OR IGNORE INTO crew_turn_inbound (job_id, inbound_id) VALUES (?, ?)`).run(id, inboundId);
  })();
  return id;
}

/** The conversation a job answers into: a message its own, a turn the one it was given; none for the rest. */
export function turnInbound(db: Database.Database, jobId: string): { inboundId?: string } {
  const row = db.prepare(`SELECT j.kind, t.inbound_id FROM crew_job j LEFT JOIN crew_turn_inbound t ON t.job_id = j.id WHERE j.id = ?`).get(jobId) as { kind: string; inbound_id: string | null } | undefined;
  if (row?.kind === 'message') return { inboundId: jobId };
  return row?.inbound_id ? { inboundId: row.inbound_id } : {};
}
