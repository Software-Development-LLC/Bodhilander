import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { BUILD_CARD_MAX_AGE_MS, EXPIRED_TEXT, HELD_TOO_LONG_TEXT, RESTARTED_ON_CARD_TEXT, RESTARTED_TEXT, buildEnded, buildReport, buildStarted, expireHeldBuilds, expireParkedBuilds, expireStaleBuilds, PARKED_TOO_LONG_TEXT, prUrlsIn, reportCutOffBuilds } = await import('../build');
const { BUILD_TOKEN_WINDOW_MS } = await import('../../protocol');
const { EpochFence } = await import('../../epoch');
const { undeliveredHeading } = await import('../../routine-reply');
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { markTainted } from '../../taint';
import type { CrewJob } from '../loop';

const BUILD = uuid(7);
const ORG_REPO = 'software-development-llc/app';

function setup(o: { inbound?: string | null; owner?: string | null } = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'build', 1, 'owner', ?, 'Build')`).run(BUILD, HIRE, PERSON);
  raw
    .query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, job_id, parent_inbound, requested_by) VALUES (?, ?, ?, 12, 'w', ?, ?, ?)`)
    .run(BUILD, HIRE, ORG_REPO, BUILD, o.inbound === undefined ? uuid(3) : o.inbound, PERSON);
  const audits: { event: string; detail: Record<string, unknown> }[] = [];
  const sends: { jobId: string; send: Record<string, unknown> }[] = [];
  const hub = {
    sendAudit: (event: string, detail: Record<string, unknown>) => (audits.push({ event, detail }), uuid(90)),
    sendMessage: (jobId: string, send: object) => (sends.push({ jobId, send: send as Record<string, unknown> }), true),
    owner: () => (o.owner === null ? null : { name: 'Owner', upn: o.owner ?? 'owner@bodhi.test' }),
  };
  const job: CrewJob = { id: BUILD, hireId: HIRE, kind: 'build', epoch: 1, scope: 'owner', requestedBy: PERSON, sender: PERSON, text: 'Build', attempts: 1 };
  const row = () => raw.query(`SELECT state, pr_urls, started_at, ended_at FROM crew_build WHERE id = ?`).get(BUILD) as { state: string; pr_urls: string; started_at: number | null; ended_at: number | null };
  return { raw, db, hub, job, audits, sends, row };
}

describe('prUrlsIn', () => {
  test('finds each org PR once, in order, whatever the org case', () => {
    const text = 'Opened https://github.com/Software-Development-LLC/app/pull/4 and https://github.com/software-development-llc/lib/pull/9, see https://github.com/Software-Development-LLC/app/pull/4 again. Not https://github.com/other/app/pull/1';
    expect(prUrlsIn(text)).toEqual(['https://github.com/software-development-llc/app/pull/4', 'https://github.com/software-development-llc/lib/pull/9']);
  });
});

describe('build lifecycle', () => {
  test('a held build with no approval time is timed from its job, and stopped once the token window passes', () => {
    const s = setup();
    s.raw.query(`UPDATE crew_job SET created_at = '2026-11-27 12:00:00' WHERE id = ?`).run(BUILD);
    const created = Date.parse('2026-11-27T12:00:00Z');
    expect(s.raw.query(`SELECT approved_at FROM crew_build WHERE id = ?`).get(BUILD)).toEqual({ approved_at: null });
    expect(expireHeldBuilds(s.db, s.hub, created + BUILD_TOKEN_WINDOW_MS - 1)).toBe(0);
    expect(s.row().state).toBe('queued');
    expect(expireHeldBuilds(s.db, s.hub, created + BUILD_TOKEN_WINDOW_MS)).toBe(1);
    expect(s.row().state).toBe('stopped');
    expect(s.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(BUILD)).toEqual({ state: 'dead' });
    expect(s.sends).toEqual([{ jobId: BUILD, send: expect.objectContaining({ text: expect.stringContaining(HELD_TOO_LONG_TEXT) }) }]);
  });

  test('a started build is running and audits build.start', () => {
    const s = setup();
    expect(buildStarted(s.db, s.hub, s.job, 1000)).toBe(true);
    expect(s.row()).toMatchObject({ state: 'running', started_at: 1000 });
    expect(s.audits).toEqual([{ event: 'build.start', detail: { build: BUILD, repo: ORG_REPO, issue: 12, prs: [], state: 'running', tainted: false } }]);
    expect(buildStarted(s.db, s.hub, s.job, 2000)).toBe(false);
  });

  test('a chat job is not a build', () => {
    const s = setup();
    expect(buildStarted(s.db, s.hub, { ...s.job, kind: 'message' }, 1000)).toBe(false);
    expect(s.audits).toEqual([]);
  });

  test('an ended build records its PRs, audits build.end and replies to the asking conversation', () => {
    const s = setup();
    buildStarted(s.db, s.hub, s.job, 1000);
    const text = 'Done: https://github.com/Software-Development-LLC/app/pull/40';
    expect(buildEnded(s.db, s.hub, s.job, 'done', text, 5000)).toBe(true);
    const prs = ['https://github.com/software-development-llc/app/pull/40'];
    expect(s.row()).toMatchObject({ state: 'done', pr_urls: JSON.stringify(prs), ended_at: 5000 });
    expect(s.audits[1]).toEqual({ event: 'build.end', detail: { build: BUILD, repo: ORG_REPO, issue: 12, prs, state: 'done', tainted: false } });
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].jobId).toBe(BUILD);
    expect(s.sends[0].send).toMatchObject({ inboundId: uuid(3), tainted: false, text: buildReport(ORG_REPO, 12, 'done', prs, text) });
    expect(s.sends[0].send.recipient).toBeUndefined();
    expect(buildEnded(s.db, s.hub, s.job, 'done', text, 6000)).toBe(false);
    expect(s.sends).toHaveLength(1);
  });

  test("an ended build's PRs are followed for reviews and merges", () => {
    const s = setup();
    buildStarted(s.db, s.hub, s.job, 1000);
    buildEnded(s.db, s.hub, s.job, 'done', 'Done: https://github.com/Software-Development-LLC/app/pull/40', 5000);
    expect(s.raw.query(`SELECT repo, number, hire_id, build_id, issue, followed_at, closed_at FROM crew_build_pr`).all()).toEqual([
      { repo: ORG_REPO, number: 40, hire_id: HIRE, build_id: BUILD, issue: 12, followed_at: 5000, closed_at: null },
    ]);
  });

  test('with no asking conversation the report goes to the owner, carrying the build thread taint', () => {
    const s = setup({ inbound: null });
    buildStarted(s.db, s.hub, s.job, 1000);
    markTainted(s.db, HIRE, `build:${BUILD}`, 'web');
    buildEnded(s.db, s.hub, s.job, 'timed_out', '', 5000);
    expect(s.row().state).toBe('timed_out');
    expect(s.sends[0].send).toMatchObject({ recipient: 'owner@bodhi.test', tainted: true });
    expect(s.sends[0].send.inboundId).toBeUndefined();
    expect(String(s.sends[0].send.text)).toContain('ran out of time');
    expect(String(s.sends[0].send.text)).toContain('It opened no PR.');
  });

  test('a build that failed before it ran still ends and reports', () => {
    const s = setup();
    expect(buildEnded(s.db, s.hub, s.job, 'failed', '', 5000)).toBe(true);
    expect(s.row().state).toBe('failed');
  });

  test('no owner UPN yet: recorded, not sent', () => {
    const s = setup({ inbound: null, owner: null });
    expect(buildEnded(s.db, s.hub, s.job, 'done', '', 5000)).toBe(false);
    expect(s.row().state).toBe('done');
    expect(s.sends).toEqual([]);
  });
});

describe('builds that never reach the end of a run', () => {
  const NOW = Date.parse('2026-06-02T12:00:00Z');
  const undecided = (s: ReturnType<typeof setup>, id: string, createdAt: string, inbound: string | null = uuid(4)) =>
    s.raw
      .query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, parent_job, parent_inbound, requested_by, created_at) VALUES (?, ?, ?, 30, 'w', ?, ?, ?, ?)`)
      .run(id, HIRE, ORG_REPO, uuid(1), inbound, PERSON, createdAt);

  test('a build card undecided for a day is stopped, audited, and the asking thread is told; a younger one waits', () => {
    const s = setup();
    s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'message', 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    undecided(s, uuid(20), '2026-06-01 11:59:59');
    undecided(s, uuid(21), '2026-06-01 12:00:01');
    expect(BUILD_CARD_MAX_AGE_MS).toBe(24 * 3_600_000);
    expect(expireStaleBuilds(s.db, s.hub, NOW)).toBe(1);
    const states = s.raw.query(`SELECT id, state, ended_at FROM crew_build WHERE id IN (?, ?) ORDER BY id`).all(uuid(20), uuid(21));
    expect(states).toEqual([{ id: uuid(20), state: 'stopped', ended_at: NOW }, { id: uuid(21), state: 'queued', ended_at: null }]);
    expect(s.audits).toEqual([{ event: 'build.end', detail: { build: uuid(20), repo: ORG_REPO, issue: 30, prs: [], state: 'stopped', tainted: false } }]);
    expect(s.sends).toEqual([{ jobId: uuid(1), send: expect.objectContaining({ inboundId: uuid(4), text: buildReport(ORG_REPO, 30, 'stopped', [], EXPIRED_TEXT) }) }]);
    expect(expireStaleBuilds(s.db, s.hub, NOW)).toBe(0);
  });

  test("an expired card's report whose asking job is fenced goes to the owner under a live job of the hire, else is audited as dropped", () => {
    for (const live of [true, false]) {
      const s = setup();
      s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'message', 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
      s.raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 2, '{}')`).run(HIRE);
      s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, 'message', 2, 'owner', ?, 'hi', ?)`).run(uuid(31), HIRE, PERSON, 'dropped');
      if (live) s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'message', 2, 'owner', ?, 'hi')`).run(uuid(30), HIRE, PERSON);
      undecided(s, uuid(20), '2026-06-01 11:59:59');
      const fence = new EpochFence(s.db);
      const tried: [string, Record<string, unknown>][] = [];
      const hub = { ...s.hub, sendMessage: (jobId: string, send: object) => (tried.push([jobId, send as Record<string, unknown>]), fence.stampFor(jobId) !== null) };
      expect(expireStaleBuilds(s.db, hub, NOW)).toBe(1);
      const report = buildReport(ORG_REPO, 30, 'stopped', [], EXPIRED_TEXT);
      expect(tried).toEqual([
        [uuid(1), expect.objectContaining({ inboundId: uuid(4) })],
        ...(live ? [[uuid(30), expect.objectContaining({ recipient: 'owner@bodhi.test', text: `${undeliveredHeading(`the conversation that asked for ${ORG_REPO}#30`)}\n\n${report}` })]] : []),
      ]);
      const dropped = s.raw.query(`SELECT detail FROM crew_audit WHERE event = 'report-dropped'`).all();
      expect(dropped).toEqual(live ? [] : [{ detail: JSON.stringify({ build: uuid(20) }) }]);
      expect(s.audits.filter((a) => a.event === 'build.end')).toEqual([{ event: 'build.end', detail: { build: uuid(20), repo: ORG_REPO, issue: 30, prs: [], state: 'stopped', tainted: false } }]);
    }
  });

  const fencedExpiry = (o: { inbound?: string | null; owner?: string | null }) => {
    const s = setup(o);
    s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'message', 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    s.raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 2, '{}')`).run(HIRE);
    s.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'message', 2, 'owner', ?, 'hi')`).run(uuid(30), HIRE, PERSON);
    undecided(s, uuid(20), '2026-06-01 11:59:59', o.inbound === undefined ? uuid(4) : o.inbound);
    const fence = new EpochFence(s.db);
    const tried: [string, Record<string, unknown>][] = [];
    const hub = { ...s.hub, sendMessage: (jobId: string, send: object) => (tried.push([jobId, send as Record<string, unknown>]), fence.stampFor(jobId) !== null) };
    expect(expireStaleBuilds(s.db, hub, NOW)).toBe(1);
    const dropped = s.raw.query(`SELECT detail FROM crew_audit WHERE event = 'report-dropped'`).all();
    return { tried, dropped };
  };

  test("an expired card with no asking thread is reported to the owner, and again under a live job when the first is fenced", () => {
    const { tried, dropped } = fencedExpiry({ inbound: null });
    expect(tried.map(([id, send]) => [id, send.recipient, send.inboundId, String(send.text).startsWith('Reply meant for')])).toEqual([
      [uuid(1), 'owner@bodhi.test', undefined, false],
      [uuid(30), 'owner@bodhi.test', undefined, true],
    ]);
    expect(dropped).toEqual([]);
  });

  test("an expired card whose asking job is fenced, with the owner's UPN unknown, is audited as dropped and not sent", () => {
    const { tried, dropped } = fencedExpiry({ owner: null });
    expect(tried.map(([id]) => id)).toEqual([uuid(1)]);
    expect(dropped).toEqual([{ detail: JSON.stringify({ build: uuid(20) }) }]);
  });

  test('a build parked on a card past its deadline times out, is reported, and its card can no longer resume it', () => {
    const s = setup();
    const DEADLINE = 1000;
    s.raw.query(`UPDATE crew_build SET state = 'running', started_at = ?`).run(NOW - DEADLINE);
    s.raw.query(`UPDATE crew_job SET state = 'parked'`).run();
    s.raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, tool, state) VALUES (?, ?, ?, 't', 'owner', ?, 'permission', 'Bash', 'parked')`).run(uuid(50), BUILD, HIRE, PERSON);
    expect(expireParkedBuilds(s.db, s.hub, NOW - 1, DEADLINE)).toBe(0);
    expect(expireParkedBuilds(s.db, s.hub, NOW, DEADLINE)).toBe(1);
    expect(s.row()).toMatchObject({ state: 'timed_out', ended_at: NOW });
    expect(s.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(BUILD)).toEqual({ state: 'dead' });
    expect(s.raw.query(`SELECT state FROM crew_card WHERE raise_id = ?`).get(uuid(50))).toEqual({ state: 'closed' });
    expect(s.audits).toEqual([{ event: 'build.end', detail: { build: BUILD, repo: ORG_REPO, issue: 12, prs: [], state: 'timed_out', tainted: false } }]);
    expect(s.sends).toEqual([{ jobId: BUILD, send: expect.objectContaining({ inboundId: uuid(3), text: buildReport(ORG_REPO, 12, 'timed_out', [], PARKED_TOO_LONG_TEXT) }) }]);
    expect(expireParkedBuilds(s.db, s.hub, NOW, DEADLINE)).toBe(0);
  });

  test('a running build that is not parked, or a parked one inside its deadline, is left alone', () => {
    const s = setup();
    s.raw.query(`UPDATE crew_build SET state = 'running', started_at = ?`).run(NOW - 5000);
    s.raw.query(`UPDATE crew_job SET state = 'running'`).run();
    expect(expireParkedBuilds(s.db, s.hub, NOW, 1000)).toBe(0);
    s.raw.query(`UPDATE crew_job SET state = 'parked'`).run();
    expect(expireParkedBuilds(s.db, s.hub, NOW, 6000)).toBe(0);
    expect(s.row().state).toBe('running');
    expect(s.sends).toEqual([]);
  });

  test('an approved build waiting for its slot is not expired', () => {
    const s = setup();
    s.raw.query(`UPDATE crew_build SET created_at = '2020-01-01 00:00:00'`).run();
    expect(expireStaleBuilds(s.db, s.hub, NOW)).toBe(0);
    expect(s.row().state).toBe('queued');
  });

  test('a build a restart cut off is audited and reported once, to the asking conversation', () => {
    const s = setup();
    s.raw.query(`UPDATE crew_build SET state = 'failed', report_owed = 1`).run();
    expect(reportCutOffBuilds(s.db, s.hub)).toBe(1);
    expect(s.audits).toEqual([{ event: 'build.end', detail: { build: BUILD, repo: ORG_REPO, issue: 12, prs: [], state: 'failed', tainted: false } }]);
    expect(s.sends).toEqual([{ jobId: BUILD, send: expect.objectContaining({ inboundId: uuid(3), text: buildReport(ORG_REPO, 12, 'failed', [], RESTARTED_TEXT) }) }]);
    expect(reportCutOffBuilds(s.db, s.hub)).toBe(0);
    expect(s.sends).toHaveLength(1);
  });

  test('a build a restart cut off while it waited on a card is reported as such', () => {
    const s = setup();
    s.raw.query(`UPDATE crew_build SET state = 'failed', report_owed = 2`).run();
    expect(reportCutOffBuilds(s.db, s.hub)).toBe(1);
    expect(s.sends).toEqual([{ jobId: BUILD, send: expect.objectContaining({ text: buildReport(ORG_REPO, 12, 'failed', [], RESTARTED_ON_CARD_TEXT) }) }]);
    expect(s.raw.query(`SELECT report_owed FROM crew_build WHERE id = ?`).get(BUILD)).toEqual({ report_owed: 0 });
  });

  test('a cut-off report the Hub will not take is still audited and not retried', () => {
    const s = setup();
    const tries: string[] = [];
    const hub = { ...s.hub, sendMessage: (jobId: string) => (tries.push(jobId), false) };
    s.raw.query(`UPDATE crew_build SET state = 'failed', report_owed = 1`).run();
    expect(reportCutOffBuilds(s.db, hub)).toBe(1);
    expect(s.audits).toEqual([{ event: 'build.end', detail: { build: BUILD, repo: ORG_REPO, issue: 12, prs: [], state: 'failed', tainted: false } }]);
    expect(reportCutOffBuilds(s.db, hub)).toBe(0);
    expect(tries).toEqual([BUILD]);
    expect(s.raw.query(`SELECT report_owed FROM crew_build WHERE id = ?`).get(BUILD)).toEqual({ report_owed: 0 });
  });

  test("with no asking conversation the cut-off report waits for the owner's UPN, then goes to the owner", () => {
    const owner: { upn: string | null } = { upn: null };
    const s = setup({ inbound: null });
    const hub = { ...s.hub, owner: () => (owner.upn ? { name: 'Owner', upn: owner.upn } : null) };
    s.raw.query(`UPDATE crew_build SET state = 'failed', report_owed = 1`).run();
    expect(reportCutOffBuilds(s.db, hub)).toBe(0);
    expect(s.audits).toEqual([]);
    owner.upn = 'owner@bodhi.test';
    expect(reportCutOffBuilds(s.db, hub)).toBe(1);
    expect(s.sends[0].send).toMatchObject({ recipient: 'owner@bodhi.test' });
  });
});
