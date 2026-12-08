/**
 * A build's lifecycle on this machine: running when its run starts, its PRs and end state
 * recorded when it ends, and the report sent to whoever asked for it.
 */
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { writeAudit } from '../audit';
import { EpochFence } from '../epoch';
import { CREW_ORG } from '../gateway/argv';
import { derivedUuid } from '../hub-client';
import { BUILD_TOKEN_WINDOW_MS, MAX_TEXT, type SendFrame } from '../protocol';
import type { Unstamped } from '../protocol-parse';
import { undeliveredHeading, withHeading } from '../routine-reply';
import { isTainted } from '../taint';
import { followBuildPrs } from './build-prs';
import type { BuildEnd, CrewJob } from './loop';

const PR_URL = new RegExp(`https://github\\.com/${CREW_ORG}/([A-Za-z0-9._-]+)/pull/(\\d+)`, 'gi');

/** Every org PR a build report links to, once each, in order. */
export function prUrlsIn(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(PR_URL)) {
    const url = `https://github.com/${CREW_ORG}/${m[1]}/pull/${m[2]}`;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

export interface BuildHub {
  sendAudit(event: string, detail: Record<string, unknown>, hireId?: string): string;
  sendMessage(jobId: string, send: Unstamped<SendFrame>): boolean;
  owner(): { name: string; upn: string } | null;
}

interface BuildRow {
  id: string;
  hire_id: string;
  repo: string;
  issue: number;
  parent_inbound: string | null;
  state: string;
}

const buildOf = (db: Database.Database, job: Pick<CrewJob, 'id' | 'kind'>): BuildRow | null =>
  job.kind === 'build' ? ((db.prepare(`SELECT id, hire_id, repo, issue, parent_inbound, state FROM crew_build WHERE id = ?`).get(job.id) as BuildRow | undefined) ?? null) : null;

const buildTainted = (db: Database.Database, build: BuildRow): boolean => isTainted(db, build.hire_id, `build:${build.id}`);

export const buildLive = (db: Database.Database, buildId: string): boolean =>
  !!db.prepare(`SELECT 1 FROM crew_build WHERE id = ? AND state IN ('queued', 'running')`).get(buildId);

export function buildStarted(db: Database.Database, hub: BuildHub, job: CrewJob, now: number): boolean {
  const build = buildOf(db, job);
  if (!build || build.state !== 'queued') return false;
  db.prepare(`UPDATE crew_build SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'`).run(now, build.id);
  hub.sendAudit('build.start', { build: build.id, repo: build.repo, issue: build.issue, prs: [], state: 'running', tainted: buildTainted(db, build) }, build.hire_id);
  return true;
}

const HEADLINE: Record<BuildEnd, string> = {
  done: 'finished',
  failed: 'failed',
  timed_out: 'ran out of time and was stopped',
  stopped: 'was stopped',
};

export function buildReport(repo: string, issue: number, state: BuildEnd, prs: string[], text: string): string {
  const head = `The build of ${repo}#${issue} ${HEADLINE[state]}.`;
  const pr = prs.length > 0 ? `\nPR: ${prs.join(', ')}` : '\nIt opened no PR.';
  const said = text.trim() ? `\n\n${text.trim()}` : '';
  const whole = `${head}${pr}${said}`;
  return whole.length > MAX_TEXT ? `${whole.slice(0, MAX_TEXT - 1)}…` : whole;
}

/** Matches the Hub's age cap on an undecided build card. */
export const BUILD_CARD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const EXPIRED_TEXT = 'No one decided on the build card within a day, so it was dropped. Ask again if it is still wanted.';
export const RESTARTED_TEXT = 'This machine restarted while it ran, so it was cut off.';
export const RESTARTED_ON_CARD_TEXT = 'The app restarted while the build waited on a card, so it was cut off.';

type Recipient = Pick<SendFrame, 'inboundId' | 'recipient'>;

const recipientOf = (hub: BuildHub, build: BuildRow): Recipient | null => {
  if (build.parent_inbound) return { inboundId: build.parent_inbound };
  const upn = hub.owner()?.upn;
  return upn ? { recipient: upn } : null;
};

/** The build.end audit and the report, stamped by `stampJob` since an undecided build has no job of its own. */
function reportEnd(db: Database.Database, hub: BuildHub, build: BuildRow, state: BuildEnd, prs: string[], text: string, stampJob: string): boolean {
  const tainted = buildTainted(db, build);
  hub.sendAudit('build.end', { build: build.id, repo: build.repo, issue: build.issue, prs, state, tainted }, build.hire_id);
  return sendReport(hub, build, state, prs, text, stampJob, tainted);
}

function sendReport(hub: BuildHub, build: BuildRow, state: BuildEnd, prs: string[], text: string, stampJob: string, tainted: boolean): boolean {
  const to = recipientOf(hub, build);
  if (!to) {
    log.warn(`[Crew] build ${build.id} ended, but the owner's UPN is not known yet; its report is not sent`);
    return false;
  }
  return hub.sendMessage(stampJob, { id: derivedUuid(`build-report:${build.id}`), text: buildReport(build.repo, build.issue, state, prs, text), tainted, ...to });
}

/** Records the end and reports it once: to the conversation that asked, else to the owner. */
export function buildEnded(db: Database.Database, hub: BuildHub, job: CrewJob, state: BuildEnd, text: string, now: number): boolean {
  const build = buildOf(db, job);
  if (!build || (build.state !== 'running' && build.state !== 'queued')) return false;
  const prs = prUrlsIn(text);
  db.prepare(`UPDATE crew_build SET state = ?, pr_urls = ?, ended_at = ? WHERE id = ?`).run(state, JSON.stringify(prs), now, build.id);
  followBuildPrs(db, build, prs, now);
  return reportEnd(db, hub, build, state, prs, text, build.id);
}

/** A report its conversation would not take goes to the owner, stamped by any job of the hire the fence still stamps. */
function reportToOwner(db: Database.Database, hub: BuildHub, build: BuildRow, text: string): boolean {
  const upn = hub.owner()?.upn;
  if (!upn) return false;
  const fence = new EpochFence(db);
  const jobs = db.prepare(`SELECT id FROM crew_job WHERE hire_id = ? AND state != 'dropped' ORDER BY epoch DESC, rowid DESC`).all(build.hire_id) as { id: string }[];
  const live = jobs.find((job) => fence.stampFor(job.id) !== null);
  if (!live) return false;
  const report = buildReport(build.repo, build.issue, 'stopped', [], text);
  const heading = undeliveredHeading(`the conversation that asked for ${build.repo}#${build.issue}`);
  const send = { id: derivedUuid(`build-report-owner:${build.id}`), text: withHeading(heading, report) };
  return hub.sendMessage(live.id, { ...send, tainted: buildTainted(db, build), recipient: upn });
}

const sqlTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** A build card nobody decided or refused within the Hub's age cap is stopped here, so it no longer holds the hire's build. */
export function expireStaleBuilds(db: Database.Database, hub: BuildHub, now: number): number {
  const stale = db
    .prepare(`SELECT id, hire_id, repo, issue, parent_job, parent_inbound, state FROM crew_build WHERE state = 'queued' AND job_id IS NULL AND created_at <= ?`)
    .all(sqlTime(now - BUILD_CARD_MAX_AGE_MS)) as (BuildRow & { parent_job: string | null })[];
  let expired = 0;
  for (const build of stale) {
    const stopped = db.prepare(`UPDATE crew_build SET state = 'stopped', ended_at = ? WHERE id = ? AND state = 'queued' AND job_id IS NULL`).run(now, build.id);
    if (stopped.changes === 0) continue;
    expired += 1;
    const tainted = buildTainted(db, build);
    hub.sendAudit('build.end', { build: build.id, repo: build.repo, issue: build.issue, prs: [], state: 'stopped', tainted }, build.hire_id);
    const asker = build.parent_job ?? build.id;
    if (sendReport(hub, build, 'stopped', [], EXPIRED_TEXT, asker, tainted) || reportToOwner(db, hub, build, EXPIRED_TEXT)) continue;
    log.warn(`[Crew] build ${build.id} expired, but its report could not be sent`);
    writeAudit(db, build.hire_id, 'report-dropped', { build: build.id });
  }
  return expired;
}

export const PARKED_TOO_LONG_TEXT = 'The build waited on an approval past its time limit, so it was stopped.';

/** A build parked on a card has no run, so no run deadline: past `deadlineMs` from its start it is timed out here. */
export function expireParkedBuilds(db: Database.Database, hub: BuildHub, now: number, deadlineMs: number): number {
  const stale = db
    .prepare(
      `SELECT b.id, b.hire_id, b.repo, b.issue, b.parent_inbound, b.state FROM crew_build b JOIN crew_job j ON j.id = b.job_id
       WHERE b.state = 'running' AND j.state = 'parked' AND b.started_at <= ?`,
    )
    .all(now - deadlineMs) as BuildRow[];
  let expired = 0;
  for (const build of stale) {
    const ended = db.transaction(() => {
      if (db.prepare(`UPDATE crew_build SET state = 'timed_out', ended_at = ? WHERE id = ? AND state = 'running'`).run(now, build.id).changes === 0) return false;
      db.prepare(`UPDATE crew_job SET state = 'dead', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'parked'`).run(build.id);
      db.prepare(`UPDATE crew_card SET state = 'closed' WHERE job_id = ? AND state IN ('waiting', 'parked')`).run(build.id);
      return true;
    })();
    if (!ended) continue;
    expired += 1;
    reportEnd(db, hub, build, 'timed_out', [], PARKED_TOO_LONG_TEXT, build.id);
  }
  return expired;
}

export const HELD_TOO_LONG_TEXT =
  'The build was approved, but this machine could not start it within a day (signed out, at a usage limit, or not set up), so the approval lapsed and it was stopped. Ask again if it is still wanted.';

/** An approved build no run picked up within the token window would get no write token, so it is stopped and reported here. */
export function expireHeldBuilds(db: Database.Database, hub: BuildHub, now: number): number {
  const stale = db
    .prepare(
      `SELECT b.id, b.hire_id, b.repo, b.issue, b.parent_inbound, b.state FROM crew_build b JOIN crew_job j ON j.id = b.job_id
       WHERE b.state = 'queued' AND j.state = 'queued' AND COALESCE(b.approved_at, CAST(strftime('%s', j.created_at) AS INTEGER) * 1000) <= ?`,
    )
    .all(now - BUILD_TOKEN_WINDOW_MS) as BuildRow[];
  let expired = 0;
  for (const build of stale) {
    const ended = db.transaction(() => {
      if (db.prepare(`UPDATE crew_build SET state = 'stopped', ended_at = ? WHERE id = ? AND state = 'queued'`).run(now, build.id).changes === 0) return false;
      db.prepare(`UPDATE crew_job SET state = 'dead', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'queued'`).run(build.id);
      return true;
    })();
    if (!ended) continue;
    expired += 1;
    reportEnd(db, hub, build, 'stopped', [], HELD_TOO_LONG_TEXT, build.id);
  }
  return expired;
}

/** A build a restart cut off was marked failed before the Hub was reachable; its audit and report go once the owner is known. */
export function reportCutOffBuilds(db: Database.Database, hub: BuildHub): number {
  const owed = db.prepare(`SELECT id, hire_id, repo, issue, parent_inbound, state, report_owed FROM crew_build WHERE report_owed > 0`).all() as (BuildRow & { report_owed: number })[];
  let sent = 0;
  for (const build of owed) {
    if (!recipientOf(hub, build)) continue;
    db.prepare(`UPDATE crew_build SET report_owed = 0 WHERE id = ?`).run(build.id);
    reportEnd(db, hub, build, 'failed', [], build.report_owed === 2 ? RESTARTED_ON_CARD_TEXT : RESTARTED_TEXT, build.id);
    sent += 1;
  }
  return sent;
}
