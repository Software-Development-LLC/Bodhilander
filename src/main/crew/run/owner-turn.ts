/**
 * A turn this machine gives a hire on its own: queued like a routine, in the owner's scope, so the
 * hire's answer goes to the owner. Only on the hire's home machine, while it may run and holds a lease.
 */
import type Database from 'better-sqlite3';
import { EpochFence } from '../epoch';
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

/** The newest job of the hire the fence still stamps, so a frame for the hire can be sent outside any run. */
export function stampingJob(db: Database.Database, hireId: string): string | null {
  const fence = new EpochFence(db);
  const jobs = db.prepare(`SELECT id FROM crew_job WHERE hire_id = ? AND state != 'dropped' ORDER BY epoch DESC, rowid DESC LIMIT 20`).all(hireId) as { id: string }[];
  return jobs.find((job) => fence.stampFor(job.id) !== null)?.id ?? null;
}

/** Queues the turn once per key: its job id, whether queued now or before; null when the hire cannot run here. */
export function queueOwnerTurn(db: Database.Database, hub: TurnHub, machineId: string | null, hireId: string, key: string, text: string): string | null {
  const epoch = hireRunsHere(db, hub, machineId, hireId);
  const requestedBy = ownerPersonId(db, hireId);
  if (epoch === null || !requestedBy) return null;
  const id = derivedUuid(`owner-turn:${hireId}:${key}`);
  db.prepare(
    `INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state)
     VALUES (?, ?, 'routine', ?, 'owner', ?, ?, 'queued')`,
  ).run(id, hireId, epoch, requestedBy, text);
  return id;
}
