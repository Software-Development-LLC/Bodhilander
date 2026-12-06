/**
 * Where a finished run's text goes. A routine has no conversation on the Hub
 * to reply into, so its text is sent to the owner instead, headed by the routine.
 */
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { writeAudit } from './audit';
import { derivedUuid } from './hub-client';
import type { SendFrame } from './protocol';
import type { Unstamped } from './protocol-parse';
import { isTainted } from './taint';

const HEADING_CHARS = 80;

export interface ReplyHub {
  sendReply(jobId: string, text: string): boolean;
  sendMessage(jobId: string, send: Unstamped<SendFrame>): boolean;
  owner(): { name: string; upn: string } | null;
}

/** "Routine: <the first line of its task>", cut short. */
export function routineHeading(task: string): string {
  const line = task.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  const shown = line.length > HEADING_CHARS ? line.slice(0, HEADING_CHARS) + '…' : line;
  return `Routine: ${shown}`;
}

/** A run that left no thread on record is treated as having read untrusted content. */
function runTainted(db: Database.Database, hireId: string, runJobId: string): boolean {
  const run = db.prepare(`SELECT thread_key FROM crew_run WHERE job_id = ? ORDER BY rowid DESC LIMIT 1`).get(runJobId) as { thread_key: string } | undefined;
  return !run || isTainted(db, hireId, run.thread_key);
}

export function isRoutineJob(db: Database.Database, jobId: string): boolean {
  const job = db.prepare(`SELECT kind FROM crew_job WHERE id = ?`).get(jobId) as { kind: string } | undefined;
  return job?.kind === 'routine';
}

type ReplyIds = { replyId: string; runJobId: string; hireId: string };

/** A reply whose conversation can no longer be sent into goes to the owner, stamped by the run's own job; either way it is audited. */
function replyToOwner(db: Database.Database, hub: ReplyHub, ids: ReplyIds, text: string, tainted: boolean): boolean {
  const upn = hub.owner()?.upn;
  const sent = !!upn && hub.sendMessage(ids.runJobId, { id: derivedUuid(`reply-to-owner:${ids.runJobId}`), text, tainted, recipient: upn });
  if (!sent) log.warn(`[Crew] the reply from job ${ids.runJobId} could not be sent to its conversation or the owner`);
  writeAudit(db, ids.hireId, sent ? 'reply-to-owner' : 'reply-dropped', { jobId: ids.runJobId, replyTo: ids.replyId });
  return sent;
}

/** An answer's reply goes into the asking conversation, or to the owner when that job can no longer be sent under. */
function replyToAsker(db: Database.Database, hub: ReplyHub, ids: ReplyIds, text: string): boolean {
  const tainted = runTainted(db, ids.hireId, ids.runJobId);
  if (hub.sendMessage(ids.replyId, { id: derivedUuid(`answer-reply:${ids.runJobId}`), text, tainted, inboundId: ids.replyId })) return true;
  return replyToOwner(db, hub, ids, text, tainted);
}

/** `replyId` is the job the answer belongs to; `runJobId` the job whose run produced it. */
export function deliverReply(db: Database.Database, hub: ReplyHub, replyId: string, runJobId: string, text: string, answersAsk = false): boolean {
  const job = db.prepare(`SELECT kind, hire_id, text, state FROM crew_job WHERE id = ?`).get(replyId) as { kind: string; hire_id: string; text: string; state: string } | undefined;
  if (answersAsk && job?.kind !== 'routine') {
    const hireId = job?.hire_id ?? (db.prepare(`SELECT hire_id FROM crew_job WHERE id = ?`).get(runJobId) as { hire_id: string } | undefined)?.hire_id;
    if (hireId !== undefined) return replyToAsker(db, hub, { replyId, runJobId, hireId }, text);
  }
  if (job?.state === 'dropped' && replyId !== runJobId) {
    return replyToOwner(db, hub, { replyId, runJobId, hireId: job.hire_id }, text, runTainted(db, job.hire_id, runJobId));
  }
  if (!job) return hub.sendReply(replyId, text);
  const ids = { replyId, runJobId, hireId: job.hire_id };
  if (job.kind !== 'routine') return hub.sendReply(replyId, text) || replyToOwner(db, hub, ids, text, runTainted(db, job.hire_id, runJobId));
  const upn = hub.owner()?.upn;
  if (!upn) {
    log.warn(`[Crew] routine job ${replyId} finished, but the owner's UPN is not known yet; its text is not sent`);
    writeAudit(db, job.hire_id, 'routine-reply-dropped', { jobId: replyId });
    return false;
  }
  const send: Unstamped<SendFrame> = {
    id: derivedUuid(`routine-reply:${runJobId}`),
    text: `${routineHeading(job.text)}\n\n${text}`,
    tainted: runTainted(db, job.hire_id, runJobId),
    recipient: upn,
  };
  return hub.sendMessage(replyId, send) || replyToOwner(db, hub, ids, send.text, send.tainted);
}
