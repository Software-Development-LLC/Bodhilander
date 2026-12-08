/**
 * A hire out of work tells its owner so in the owner's working hours: when they start, hourly, and after
 * a build of its own ends. Each check-in the owner leaves unanswered doubles the wait for the next, up to
 * eight hours. In the shift's last minutes it wraps up and proposes one overnight build.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { derivedUuid } from '../hub-client';
import type { HireState } from '../protocol';
import { inWorkingHours, ownerHours, shiftDate, type DirectoryLookup, type WorkingHours } from './working-hours';

export const IDLE_CHECK_IN_EVERY_MS = 60 * 60_000;
export const MAX_CHECK_IN_EVERY_MS = 8 * 60 * 60_000;
export const WRAP_UP_WINDOW_MS = 15 * 60_000;

const BUILD_BY = 'Build By: Bot';
const ACTIVE: HireState = 'active';

const VOICE =
  'Write it like a teammate messaging in chat: casual, first person, a sentence or two, no headings, no bullet lists, no bold. Suggest one thing, never a list of options. ' +
  'If the owner says to hold off on it, suggest the next one, and never suggest again one they held off on today. Change nothing on GitHub for this.';

export const CHECK_IN_PROMPT =
  `You have run out of work: nothing is queued for you and none of your builds is running. Look at your board first. If one of your build pull requests is still waiting on review, say that instead. ` +
  `Open issues set ${BUILD_BY} but not Approved for Development yet are waiting on the owner, so mention them. ` +
  `Let the owner know you are free and suggest the single highest-priority issue on your board to hand over next, with why. ${VOICE}`;

export const WRAP_UP_PROMPT =
  `End of the owner's shift. Tell them how today went and pick the one open issue on your board that most deserves building overnight: clear enough to build unattended, with no product choice, credential, spending or outward-facing step left open. ` +
  `Ask whether to approve it and set ${BUILD_BY} so it builds overnight. If nothing qualifies, just say goodnight and that you will pick up tomorrow. ${VOICE}`;

export interface CheckInHub {
  routinesHeldForSkew(): boolean;
  canStart(hireId: string, epoch: number): boolean;
  knownEpoch(hireId: string): number | null;
}

export interface CheckInDeps {
  db: Database.Database;
  hub: CheckInHub;
  machineId(): string | null;
  /** Without a directory no hire checks in. */
  directory?: DirectoryLookup;
  /** A job was queued. */
  queued?(): void;
  now?(): number;
}

export type CheckInReason = 'first' | 'build-ended' | 'hourly';
export type CheckIn = { hireId: string; jobId: string; kind: 'check-in'; reason: CheckInReason } | { hireId: string; jobId: string; kind: 'wrap-up' };

type Hire = { hireId: string; owner: string; epoch: number; hours: WorkingHours };

function parse(data: string): Record<string, unknown> {
  try {
    const v = JSON.parse(data) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const listed = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
const sqlTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** The wait before the next check-in, doubled for each one since the owner last wrote. */
export function checkInInterval(unanswered: number): number {
  return Math.min(IDLE_CHECK_IN_EVERY_MS * 2 ** Math.max(unanswered - 1, 0), MAX_CHECK_IN_EVERY_MS);
}

export class CheckInScheduler {
  private readonly now: () => number;

  constructor(private readonly deps: CheckInDeps) {
    this.now = deps.now ?? Date.now;
  }

  tick(): CheckIn[] {
    const { db, hub } = this.deps;
    const mine = this.deps.machineId();
    if (!mine) return [];
    const now = this.now();
    this.expire(now);
    if (!this.deps.directory || hub.routinesHeldForSkew()) return [];
    const rows = db.prepare(`SELECT hire_id, home_machine_id, data FROM crew_hire_cache ORDER BY hire_id`).all() as { hire_id: string; home_machine_id: string | null; data: string }[];
    const out: CheckIn[] = [];
    for (const row of rows) {
      const hire = this.eligible(row, mine);
      const one = hire && (this.wrapUp(hire, now) ?? this.checkIn(hire, now));
      if (one) out.push(one);
    }
    if (out.length > 0) this.deps.queued?.();
    return out;
  }

  private eligible(row: { hire_id: string; home_machine_id: string | null; data: string }, mine: string): Hire | null {
    const body = parse(row.data);
    const home = typeof body.homeMachineId === 'string' ? body.homeMachineId : row.home_machine_id;
    if (home !== mine || body.state !== ACTIVE) return null;
    if (!listed(body.products) && !listed(body.repos)) return null;
    const owner = typeof body.ownerId === 'string' ? body.ownerId : '';
    const entry = owner ? this.deps.directory?.(owner) : undefined;
    if (!entry) return null;
    const hours = ownerHours(entry, typeof body.ownerTimezone === 'string' && body.ownerTimezone ? body.ownerTimezone : null);
    if (!hours) return null;
    const epoch = this.deps.hub.knownEpoch(row.hire_id) ?? (typeof body.epoch === 'number' ? body.epoch : 0);
    if (!this.deps.hub.canStart(row.hire_id, epoch)) return null;
    return { hireId: row.hire_id, owner, epoch, hours };
  }

  /** Inside the shift's last minutes: the wrap-up, once per shift, and it stands in for any check-in then. */
  private wrapUp(h: Hire, now: number): CheckIn | false | null {
    if (!inWorkingHours(new Date(now), h.hours) || inWorkingHours(new Date(now + WRAP_UP_WINDOW_MS), h.hours)) return null;
    const date = shiftDate(new Date(now), h.hours);
    const done = this.deps.db.prepare(`SELECT 1 FROM crew_check_in WHERE hire_id = ? AND kind = 'wrap-up' AND shift_date = ?`).get(h.hireId, date);
    if (done) return false;
    const jobId = derivedUuid(`wrap-up:${h.hireId}:${date}`);
    if (!this.queue(h, jobId, 'wrap-up', WRAP_UP_PROMPT, now, date)) return false;
    writeAudit(this.deps.db, h.hireId, 'wrap-up', { jobId });
    return { hireId: h.hireId, jobId, kind: 'wrap-up' };
  }

  private checkIn(h: Hire, now: number): CheckIn | null {
    if (!inWorkingHours(new Date(now), h.hours) || this.busy(h.hireId) || this.spokeWithinTheHour(h.hireId, now)) return null;
    const reason = this.reason(h, now);
    if (!reason) return null;
    const jobId = derivedUuid(`check-in:${h.hireId}:${now}`);
    if (!this.queue(h, jobId, 'check-in', CHECK_IN_PROMPT, now, shiftDate(new Date(now), h.hours))) return null;
    writeAudit(this.deps.db, h.hireId, 'check-in', { jobId, reason });
    return { hireId: h.hireId, jobId, kind: 'check-in', reason };
  }

  /** A queued one whose moment has passed would reach the owner at the wrong time, so it is dropped. */
  private expire(now: number): void {
    const { db } = this.deps;
    const stale = db
      .prepare(
        `SELECT c.job_id, c.hire_id FROM crew_check_in c JOIN crew_job j ON j.id = c.job_id
          WHERE j.state = 'queued' AND c.at <= ? - CASE c.kind WHEN 'wrap-up' THEN ? ELSE ? END`,
      )
      .all(now, WRAP_UP_WINDOW_MS, IDLE_CHECK_IN_EVERY_MS) as { job_id: string; hire_id: string }[];
    for (const row of stale) {
      db.prepare(`UPDATE crew_job SET state = 'dropped', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'queued'`).run(row.job_id);
      writeAudit(db, row.hire_id, 'check-in-expired', { jobId: row.job_id });
    }
  }

  private busy(hireId: string): boolean {
    const { db } = this.deps;
    return (
      !!db.prepare(`SELECT 1 FROM crew_job WHERE hire_id = ? AND state IN ('queued', 'running', 'parked') LIMIT 1`).get(hireId) ||
      !!db.prepare(`SELECT 1 FROM crew_build WHERE hire_id = ? AND state IN ('queued', 'running') LIMIT 1`).get(hireId)
    );
  }

  /** A run of the hire's own, other than a check-in or wrap-up, that ended within the hour or has not ended. */
  private spokeWithinTheHour(hireId: string, now: number): boolean {
    const row = this.deps.db
      .prepare(
        `SELECT 1 FROM crew_run r WHERE r.hire_id = ? AND (r.ended_at IS NULL OR r.ended_at > ?)
           AND NOT EXISTS (SELECT 1 FROM crew_check_in c WHERE c.job_id = r.job_id) LIMIT 1`,
      )
      .get(hireId, sqlTime(now - IDLE_CHECK_IN_EVERY_MS));
    return !!row;
  }

  private reason(h: Hire, now: number): CheckInReason | null {
    const { db } = this.deps;
    const last = (db.prepare(`SELECT MAX(at) AS at FROM crew_check_in WHERE hire_id = ? AND kind = 'check-in'`).get(h.hireId) as { at: number | null }).at;
    if (last === null) return 'first';
    const ended = (db.prepare(`SELECT MAX(ended_at) AS at FROM crew_build WHERE hire_id = ? AND started_at IS NOT NULL`).get(h.hireId) as { at: number | null }).at;
    if (ended !== null && ended > last) return 'build-ended';
    return now - last >= checkInInterval(this.unanswered(h)) ? 'hourly' : null;
  }

  /** Check-ins since the owner's last message to the hire. */
  private unanswered(h: Hire): number {
    const { db } = this.deps;
    const wrote = (db.prepare(`SELECT MAX(created_at) AS at FROM crew_job WHERE hire_id = ? AND kind = 'message' AND requested_by = ? AND ask_id IS NULL`).get(h.hireId, h.owner) as { at: string | null }).at;
    const since = wrote === null ? 0 : Date.parse(`${wrote.replace(' ', 'T')}Z`);
    return (db.prepare(`SELECT COUNT(*) AS n FROM crew_check_in WHERE hire_id = ? AND kind = 'check-in' AND at > ?`).get(h.hireId, Number.isNaN(since) ? 0 : since) as { n: number }).n;
  }

  private queue(h: Hire, jobId: string, kind: 'check-in' | 'wrap-up', text: string, now: number, shiftDate: string): boolean {
    const { db } = this.deps;
    return db.transaction(() => {
      const made = db
        .prepare(
          `INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state)
           VALUES (?, ?, 'routine', ?, 'owner', ?, ?, 'queued')`,
        )
        .run(jobId, h.hireId, h.epoch, h.owner, text);
      if (made.changes === 0) return false;
      db.prepare(`INSERT INTO crew_check_in (job_id, hire_id, kind, at, shift_date) VALUES (?, ?, ?, ?, ?)`).run(jobId, h.hireId, kind, now, shiftDate);
      return true;
    })();
  }
}

/** Whether a job is one of these, so its answer goes to the owner without a routine heading. */
export function isCheckInJob(db: Database.Database, jobId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM crew_check_in WHERE job_id = ?`).get(jobId);
}
