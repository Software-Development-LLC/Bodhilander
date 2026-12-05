/**
 * A build's lifecycle on this machine: running when its run starts, its PRs and end state
 * recorded when it ends, and the report sent to whoever asked for it.
 */
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { CREW_ORG } from '../gateway/argv';
import { derivedUuid } from '../hub-client';
import { MAX_TEXT, type SendFrame, type Unstamped } from '../protocol';
import { isTainted } from '../taint';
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

/** Records the end and reports it once: to the conversation that asked, else to the owner. */
export function buildEnded(db: Database.Database, hub: BuildHub, job: CrewJob, state: BuildEnd, text: string, now: number): boolean {
  const build = buildOf(db, job);
  if (!build || (build.state !== 'running' && build.state !== 'queued')) return false;
  const prs = prUrlsIn(text);
  const tainted = buildTainted(db, build);
  db.prepare(`UPDATE crew_build SET state = ?, pr_urls = ?, ended_at = ? WHERE id = ?`).run(state, JSON.stringify(prs), now, build.id);
  hub.sendAudit('build.end', { build: build.id, repo: build.repo, issue: build.issue, prs, state, tainted }, build.hire_id);
  const send: Unstamped<SendFrame> = { id: derivedUuid(`build-report:${build.id}`), text: buildReport(build.repo, build.issue, state, prs, text), tainted };
  if (build.parent_inbound) send.inboundId = build.parent_inbound;
  else {
    const upn = hub.owner()?.upn;
    if (!upn) {
      log.warn(`[Crew] build ${build.id} ended, but the owner's UPN is not known yet; its report is not sent`);
      return false;
    }
    send.recipient = upn;
  }
  return hub.sendMessage(build.id, send);
}
