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

/** `replyId` is the job the answer belongs to; `runJobId` the job whose run produced it. */
export function deliverReply(db: Database.Database, hub: ReplyHub, replyId: string, runJobId: string, text: string, answersAsk = false): boolean {
  const job = db.prepare(`SELECT kind, hire_id, text FROM crew_job WHERE id = ?`).get(replyId) as { kind: string; hire_id: string; text: string } | undefined;
  if (job && job.kind !== 'routine' && answersAsk) {
    return hub.sendMessage(replyId, { id: derivedUuid(`answer-reply:${runJobId}`), text, tainted: runTainted(db, job.hire_id, runJobId), inboundId: replyId });
  }
  if (job?.kind !== 'routine') return hub.sendReply(replyId, text);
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
  return hub.sendMessage(replyId, send);
}
