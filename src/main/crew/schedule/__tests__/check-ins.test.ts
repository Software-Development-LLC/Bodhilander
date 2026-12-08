import { describe, expect, test } from 'bun:test';
import { HIRE, MACHINE, PERSON, crewDb, uuid, type Db } from '../../__tests__/crew-db';
import { CheckInScheduler, CHECK_IN_PROMPT, checkInInterval, MAX_CHECK_IN_EVERY_MS, WRAP_UP_PROMPT, type CheckInHub } from '../check-ins';
import type { DirectoryHours } from '../working-hours';
import { zonedToUtc } from '../zoned';

const TZ = 'America/Chicago';
const at = (date: string, hhmm: string) => zonedToUtc(date, hhmm, TZ).getTime();
const MON = '2026-12-07';
const HOUR = 60 * 60_000;
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

interface Opts {
  hire?: Record<string, unknown>;
  directory?: DirectoryHours | null;
  noDirectory?: boolean;
  skewed?: boolean;
  lease?: boolean;
}

function setup(o: Opts = {}) {
  const { db } = crewDb();
  const hire = { name: 'Fresh PO', homeMachineId: MACHINE, state: 'active', epoch: 3, ownerId: PERSON, ownerTimezone: TZ, products: ['fresh'], repos: [], ...o.hire };
  db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 3, ?)`).run(HIRE, JSON.stringify(hire));
  const entry = o.directory === undefined ? { workingHours: null, timezone: TZ } : o.directory;
  const hub: CheckInHub = { routinesHeldForSkew: () => o.skewed ?? false, canStart: () => o.lease ?? true, knownEpoch: () => 3 };
  const clock = { now: 0 };
  let queued = 0;
  const scheduler = new CheckInScheduler({
    db,
    hub,
    machineId: () => MACHINE,
    ...(o.noDirectory ? {} : { directory: (id: string) => (id === PERSON && entry !== null ? entry : undefined) }),
    queued: () => (queued += 1),
    now: () => clock.now,
  });
  const tick = (ms: number) => {
    clock.now = ms;
    return scheduler.tick();
  };
  return { db, tick, queuedCount: () => queued };
}

const jobs = (db: Db) =>
  db.prepare(`SELECT id, hire_id, kind, epoch, scope, requested_by, text, state FROM crew_job ORDER BY rowid`).all() as {
    id: string; hire_id: string; kind: string; epoch: number; scope: string; requested_by: string; text: string; state: string;
  }[];
const finish = (db: Db, jobId: string, endedAt: number) => {
  db.prepare(`UPDATE crew_job SET state = 'done' WHERE id = ?`).run(jobId);
  db.prepare(`INSERT INTO crew_run (id, job_id, hire_id, started_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?, 'done')`).run(`run-${jobId}`, jobId, HIRE, sqlTime(endedAt), sqlTime(endedAt));
};
const ownRun = (db: Db, n: number, endedAt: number | null, kind = 'message') => {
  db.prepare(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, ?, 3, 'owner', ?, 'hi', ?)`).run(uuid(n), HIRE, kind, PERSON, endedAt === null ? 'running' : 'done');
  db.prepare(`INSERT INTO crew_run (id, job_id, hire_id, started_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?, ?)`).run(`run-${n}`, uuid(n), HIRE, sqlTime(endedAt ?? 0), endedAt === null ? null : sqlTime(endedAt), endedAt === null ? null : 'done');
};

describe('idle check-ins', () => {
  test("an idle hire checks in once the owner's hours start, as an owner job its owner asked for", () => {
    const t = setup();
    expect(t.tick(at(MON, '08:59'))).toEqual([]);
    const [one, ...more] = t.tick(at(MON, '09:00'));
    expect(more).toEqual([]);
    expect(one).toMatchObject({ hireId: HIRE, kind: 'check-in', reason: 'first' });
    expect(jobs(t.db)).toEqual([{ id: one.jobId, hire_id: HIRE, kind: 'routine', epoch: 3, scope: 'owner', requested_by: PERSON, text: CHECK_IN_PROMPT, state: 'queued' }]);
    expect(t.queuedCount()).toBe(1);
    expect(CHECK_IN_PROMPT).toContain('out of work');
    expect(CHECK_IN_PROMPT).toContain('Build By: Bot');
  });

  test('then hourly while it stays idle, and its own check-in runs do not count as having spoken', () => {
    const t = setup();
    const [first] = t.tick(at(MON, '09:00'));
    finish(t.db, first.jobId, at(MON, '09:02'));
    expect(t.tick(at(MON, '09:59'))).toEqual([]);
    expect(t.tick(at(MON, '10:00'))).toEqual([expect.objectContaining({ kind: 'check-in', reason: 'hourly' })]);
    expect(jobs(t.db)).toHaveLength(2);
  });

  test('each unanswered check-in doubles the wait, up to eight hours, and an owner message resets it', () => {
    const t = setup({ directory: { workingHours: { days: [1, 2, 3, 4, 5], start: '00:00', end: '23:59' }, timezone: TZ } });
    const checkInAt = (hhmm: string) => {
      const [one] = t.tick(at(MON, hhmm));
      expect(one).toMatchObject({ kind: 'check-in' });
      finish(t.db, one.jobId, at(MON, hhmm));
    };
    checkInAt('00:00');
    checkInAt('01:00');
    expect(t.tick(at(MON, '02:59'))).toEqual([]);
    checkInAt('03:00');
    expect(t.tick(at(MON, '06:59'))).toEqual([]);
    checkInAt('07:00');
    expect(t.tick(at(MON, '14:59'))).toEqual([]);
    checkInAt('15:00');
    expect(t.tick(at(MON, '22:59'))).toEqual([]);
    expect(checkInInterval(9)).toBe(MAX_CHECK_IN_EVERY_MS);
    t.db.prepare(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state, created_at) VALUES (?, ?, 'message', 3, 'owner', ?, 'hi', 'done', ?)`).run(uuid(90), HIRE, PERSON, sqlTime(at(MON, '15:30')));
    expect(t.tick(at(MON, '16:00'))).toEqual([expect.objectContaining({ kind: 'check-in', reason: 'hourly' })]);
  });

  test("an ask answer stored under the owner's name while check-ins go unanswered does not reset the wait", () => {
    const t = setup({ directory: { workingHours: { days: [1, 2, 3, 4, 5], start: '00:00', end: '23:59' }, timezone: TZ } });
    for (const hhmm of ['00:00', '01:00', '03:00', '07:00', '15:00']) {
      const [one] = t.tick(at(MON, hhmm));
      expect(one).toMatchObject({ kind: 'check-in' });
      finish(t.db, one.jobId, at(MON, hhmm));
    }
    t.db
      .prepare(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text, state, ask_id, created_at) VALUES (?, ?, 'message', 3, 'owner', ?, 'peer@example.com', 'hi', 'done', 'ask-1', ?)`)
      .run(uuid(91), HIRE, PERSON, sqlTime(at(MON, '15:30')));
    expect(t.tick(at(MON, '16:00'))).toEqual([]);
    expect(t.tick(at(MON, '22:59'))).toEqual([]);
    expect(t.tick(at(MON, '23:00'))).toEqual([expect.objectContaining({ kind: 'check-in', reason: 'hourly' })]);
  });

  test('nothing outside the owner hours, which come from the directory', () => {
    const sat = { workingHours: { days: [6], start: '10:00', end: '12:00' }, timezone: TZ };
    const t = setup({ directory: sat });
    expect(t.tick(at(MON, '10:30'))).toEqual([]);
    expect(t.tick(at('2026-12-12', '10:30'))).toEqual([expect.objectContaining({ kind: 'check-in' })]);
    expect(setup().tick(at('2026-12-12', '10:30'))).toEqual([]);
  });

  test('no check-in without a directory, or for an owner it does not list', () => {
    expect(setup({ noDirectory: true }).tick(at(MON, '10:00'))).toEqual([]);
    expect(setup({ directory: null }).tick(at(MON, '10:00'))).toEqual([]);
  });

  test('a hire with a job in hand or a build going is not out of work', () => {
    for (const state of ['queued', 'running', 'parked']) {
      const t = setup();
      t.db.prepare(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, 'message', 3, 'owner', ?, 'hi', ?)`).run(uuid(1), HIRE, PERSON, state);
      expect(t.tick(at(MON, '10:00'))).toEqual([]);
    }
    for (const state of ['queued', 'running']) {
      const t = setup();
      t.db.prepare(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state) VALUES ('b1', ?, 'bodhi-fresh', 7, ?, ?)`).run(HIRE, PERSON, state);
      expect(t.tick(at(MON, '10:00'))).toEqual([]);
    }
  });

  test('a run of its own within the hour holds the check-in until the hour is up', () => {
    const t = setup();
    ownRun(t.db, 1, at(MON, '09:30'));
    expect(t.tick(at(MON, '10:29'))).toEqual([]);
    expect(t.tick(at(MON, '10:30'))).toEqual([expect.objectContaining({ reason: 'first' })]);
  });

  test('after a build ends it checks in again, an hour after the build last ran', () => {
    const t = setup();
    const [first] = t.tick(at(MON, '09:00'));
    finish(t.db, first.jobId, at(MON, '09:01'));
    t.db.prepare(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, ended_at) VALUES ('b0', ?, 'bodhi-fresh', 6, ?, 'stopped', ?)`).run(HIRE, PERSON, at(MON, '09:30'));
    expect(t.tick(at(MON, '09:31'))).toEqual([]);
    t.db.prepare(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, started_at, ended_at) VALUES ('b1', ?, 'bodhi-fresh', 7, ?, 'done', ?, ?)`).run(HIRE, PERSON, at(MON, '09:10'), at(MON, '09:40'));
    ownRun(t.db, 2, at(MON, '09:40'), 'build');
    expect(t.tick(at(MON, '10:39'))).toEqual([]);
    expect(t.tick(at(MON, '10:40'))).toEqual([expect.objectContaining({ reason: 'build-ended' })]);
  });

  test('a paused, let-go, elsewhere-homed, fenced or scope-less hire, or a skewed clock, never checks in', () => {
    const cases: Opts[] = [
      { hire: { state: 'paused:owner' } },
      { hire: { state: 'let_go' } },
      { hire: { homeMachineId: 'elsewhere' } },
      { hire: { products: [], repos: [] } },
      { hire: { ownerId: undefined } },
      { lease: false },
      { skewed: true },
    ];
    for (const c of cases) expect(setup(c).tick(at(MON, '10:00'))).toEqual([]);
    expect(setup({ hire: { products: [], repos: ['bodhi-fresh'] } }).tick(at(MON, '10:00'))).toHaveLength(1);
  });

  test("the owner's zone from the hire stands in when the directory names none", () => {
    const t = setup({ directory: { workingHours: null, timezone: null }, hire: { ownerTimezone: 'Europe/London' } });
    expect(t.tick(zonedToUtc(MON, '08:30', 'Europe/London').getTime())).toEqual([]);
    expect(t.tick(zonedToUtc(MON, '09:00', 'Europe/London').getTime())).toHaveLength(1);
  });
});

describe('a check-in or wrap-up that waited too long', () => {
  test('is dropped before it runs: a check-in after an hour, a wrap-up after its window', () => {
    const t = setup();
    const [check] = t.tick(at(MON, '09:00'));
    const state = (id: string) => (t.db.prepare(`SELECT state FROM crew_job WHERE id = ?`).get(id) as { state: string }).state;
    expect(t.tick(at(MON, '09:59'))).toEqual([]);
    expect(state(check.jobId)).toBe('queued');
    t.tick(at(MON, '10:00'));
    expect(state(check.jobId)).toBe('dropped');
    const w = setup();
    const [wrap] = w.tick(at(MON, '16:45'));
    w.db.prepare(`UPDATE crew_job SET state = 'running' WHERE id = ?`).run(wrap.jobId);
    w.tick(at(MON, '17:30'));
    expect((w.db.prepare(`SELECT state FROM crew_job WHERE id = ?`).get(wrap.jobId) as { state: string }).state).toBe('running');
    const v = setup();
    const [late] = v.tick(at(MON, '16:45'));
    v.tick(at(MON, '16:59'));
    expect((v.db.prepare(`SELECT state FROM crew_job WHERE id = ?`).get(late.jobId) as { state: string }).state).toBe('queued');
    v.tick(at(MON, '17:00'));
    expect((v.db.prepare(`SELECT state FROM crew_job WHERE id = ?`).get(late.jobId) as { state: string }).state).toBe('dropped');
  });
});

describe('the end-of-shift wrap-up', () => {
  test('once in the last 15 minutes of the shift, busy or not, and no check-in after it', () => {
    const t = setup();
    ownRun(t.db, 1, null);
    expect(t.tick(at(MON, '16:44'))).toEqual([]);
    const [wrap, ...more] = t.tick(at(MON, '16:45'));
    expect(more).toEqual([]);
    expect(wrap).toMatchObject({ hireId: HIRE, kind: 'wrap-up' });
    expect(jobs(t.db).find((j) => j.id === wrap.jobId)).toMatchObject({ kind: 'routine', scope: 'owner', requested_by: PERSON, text: WRAP_UP_PROMPT });
    t.db.prepare(`UPDATE crew_job SET state = 'done'`).run();
    t.db.prepare(`UPDATE crew_run SET ended_at = ?`).run(sqlTime(at(MON, '12:00')));
    expect(t.tick(at(MON, '16:50'))).toEqual([]);
    expect(t.tick(at(MON, '17:05'))).toEqual([]);
    expect(t.tick(at('2026-12-08', '16:50'))).toEqual([expect.objectContaining({ kind: 'wrap-up' })]);
    expect(WRAP_UP_PROMPT).toContain('overnight');
  });

  test('of an overnight shift falls after midnight and belongs to the night it started', () => {
    const t = setup({ directory: { workingHours: { days: [1], start: '22:00', end: '06:00' }, timezone: TZ } });
    expect(t.tick(at('2026-12-08', '05:50'))).toEqual([expect.objectContaining({ kind: 'wrap-up' })]);
    expect(t.db.prepare(`SELECT shift_date FROM crew_check_in`).all()).toEqual([{ shift_date: MON }]);
  });

  test('is recorded per shift date, so it is not repeated even once its job is gone', () => {
    const t = setup();
    expect(t.tick(at(MON, '16:46'))).toHaveLength(1);
    t.db.prepare(`DELETE FROM crew_job`).run();
    expect(t.tick(at(MON, '16:52'))).toEqual([]);
    expect(jobs(t.db)).toEqual([]);
  });
});
