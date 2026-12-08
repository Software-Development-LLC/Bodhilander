/**
 * Where a finished run's text goes. A routine has no conversation on the Hub
 * to reply into, so its text is sent to the owner instead, headed by the routine.
 */
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { writeAudit } from './audit';
import { EpochFence } from './epoch';
import { derivedUuid } from './hub-client';
import { MAX_TEXT, type SendFrame } from './protocol';
import { cutText, type Unstamped } from './protocol-parse';
import type { HoldNoticeResult } from './run/loop';
import { isCheckInJob } from './schedule/check-ins';
import { isTainted } from './taint';
import { turnInbound } from './run/owner-turn';

const HEADING_CHARS = 80;

export interface ReplyHub {
  sendReply(jobId: string, text: string, tainted: boolean): boolean;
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

/** The heading, then the text cut so the two together still fit in one message. */
export const withHeading = (heading: string, text: string): string => `${heading}\n\n${cutText(text, MAX_TEXT - heading.length - 2)}`;

export const undeliveredHeading = (meantFor: string): string => `Reply meant for ${meantFor}, which couldn't be delivered:`;

function meantFor(db: Database.Database, replyId: string): string {
  const job = db.prepare(`SELECT kind, scope, requested_by, text FROM crew_job WHERE id = ?`).get(replyId) as { kind: string; scope: string; requested_by: string; text: string } | undefined;
  if (!job) return 'a conversation this machine no longer has';
  if (job.kind === 'routine') {
    if (isCheckInJob(db, replyId)) return 'you, from a check-in';
    return turnInbound(db, replyId).inboundId ? 'the conversation that asked for the build' : `you, from ${routineHeading(job.text)}`;
  }
  return job.requested_by ? `the ${job.scope} conversation with ${job.requested_by}` : `the ${job.scope} conversation`;
}

/** False from a send whose job the fence still stamps means the frame was already queued, not that the job was fenced. */
const alreadyQueued = (db: Database.Database, jobId: string): boolean => new EpochFence(db).stampFor(jobId) !== null;

/** A reply whose conversation can no longer be sent into goes to the owner, stamped by the run's own job; either way it is audited. */
function replyToOwner(db: Database.Database, hub: ReplyHub, ids: ReplyIds, text: string, tainted: boolean): boolean {
  const upn = hub.owner()?.upn;
  const headed = withHeading(undeliveredHeading(meantFor(db, ids.replyId)), text);
  const sent = !!upn && hub.sendMessage(ids.runJobId, { id: derivedUuid(`reply-to-owner:${ids.runJobId}`), text: headed, tainted, recipient: upn });
  if (!sent) log.warn(`[Crew] the reply from job ${ids.runJobId} could not be sent to its conversation or the owner`);
  writeAudit(db, ids.hireId, sent ? 'reply-to-owner' : 'reply-dropped', { jobId: ids.runJobId, replyTo: ids.replyId });
  return sent;
}

/** An answer's reply goes into the asking conversation, or to the owner when that job can no longer be sent under. */
function replyToAsker(db: Database.Database, hub: ReplyHub, ids: ReplyIds, text: string): boolean {
  const tainted = runTainted(db, ids.hireId, ids.runJobId);
  if (hub.sendMessage(ids.replyId, { id: derivedUuid(`answer-reply:${ids.runJobId}`), text, tainted, inboundId: ids.replyId })) return true;
  if (alreadyQueued(db, ids.replyId)) return false;
  return replyToOwner(db, hub, ids, text, tainted);
}

/** `replyId` is the job the answer belongs to; `runJobId` the job whose run produced it. */
export function deliverReply(db: Database.Database, hub: ReplyHub, replyId: string, runJobId: string, text: string, answersAsk = false): boolean {
  const job = db.prepare(`SELECT kind, hire_id, text, state FROM crew_job WHERE id = ?`).get(replyId) as { kind: string; hire_id: string; text: string; state: string } | undefined;
  const runHire = () => (db.prepare(`SELECT hire_id FROM crew_job WHERE id = ?`).get(runJobId) as { hire_id: string } | undefined)?.hire_id;
  if (answersAsk && job?.kind !== 'routine') {
    const hireId = job?.hire_id ?? runHire();
    if (hireId !== undefined) return replyToAsker(db, hub, { replyId, runJobId, hireId }, text);
  }
  if (job?.state === 'dropped' && replyId !== runJobId) {
    return replyToOwner(db, hub, { replyId, runJobId, hireId: job.hire_id }, text, runTainted(db, job.hire_id, runJobId));
  }
  if (!job) {
    const hireId = runHire();
    if (hub.sendReply(replyId, text, hireId === undefined || runTainted(db, hireId, runJobId))) return true;
    log.warn(`[Crew] the reply from job ${runJobId} was meant for job ${replyId}, which this machine no longer has; it is not sent`);
    writeAudit(db, hireId ?? null, 'reply-dropped', { jobId: runJobId, replyTo: replyId });
    return false;
  }
  const ids = { replyId, runJobId, hireId: job.hire_id };
  if (job.kind !== 'routine') {
    const tainted = runTainted(db, job.hire_id, runJobId);
    if (hub.sendReply(replyId, text, tainted)) return true;
    if (alreadyQueued(db, replyId)) return false;
    return replyToOwner(db, hub, ids, text, tainted);
  }
  return replyFromRoutine(db, hub, ids, job.text, text);
}

/** A routine's text goes to the owner, headed by it; a turn given a conversation answers into that instead. */
function replyFromRoutine(db: Database.Database, hub: ReplyHub, ids: ReplyIds, task: string, text: string): boolean {
  const { replyId, runJobId, hireId } = ids;
  const tainted = runTainted(db, hireId, runJobId);
  const asked = turnInbound(db, replyId).inboundId;
  if (asked) {
    if (hub.sendMessage(replyId, { id: derivedUuid(`turn-reply:${runJobId}`), text, tainted, inboundId: asked })) return true;
    if (alreadyQueued(db, replyId)) return false;
    return replyToOwner(db, hub, ids, text, tainted);
  }
  const upn = hub.owner()?.upn;
  if (!upn) {
    log.warn(`[Crew] routine job ${replyId} finished, but the owner's UPN is not known yet; its text is not sent`);
    writeAudit(db, hireId, 'routine-reply-dropped', { jobId: replyId });
    return false;
  }
  const send: Unstamped<SendFrame> = {
    id: derivedUuid(`routine-reply:${runJobId}`),
    text: isCheckInJob(db, replyId) ? cutText(text, MAX_TEXT) : withHeading(routineHeading(task), text),
    tainted,
    recipient: upn,
  };
  if (hub.sendMessage(replyId, send)) return true;
  if (alreadyQueued(db, replyId)) return false;
  return replyToOwner(db, hub, ids, send.text, tainted);
}

type HeldJob = { kind: string; text: string; scope: string; from_hire_id: string | null; ask_id: string | null };

/** The Hub posts a send straight into a conversation only when the owner wrote it; another hire's message or an answer to an ask is not one. */
const ownersOwnMessage = (job: HeldJob): boolean => job.kind === 'message' && job.scope === 'owner' && !job.from_hire_id && !job.ask_id;

/**
 * `targetId` is the job the held job's reply goes to. An owner's message is told in its own conversation
 * and a routine's owner directly, headed by the routine; nothing else is told. A frame already queued
 * under the same id counts as sent.
 */
export function deliverHoldNotice(db: Database.Database, hub: ReplyHub, targetId: string, text: string): HoldNoticeResult {
  const job = db.prepare(`SELECT kind, text, scope, from_hire_id, ask_id FROM crew_job WHERE id = ?`).get(targetId) as HeldJob | undefined;
  const id = derivedUuid(`held-notice:${targetId}:${text}`);
  let send: Unstamped<SendFrame>;
  if (job && ownersOwnMessage(job)) send = { id, text, tainted: false, inboundId: targetId };
  else if (job?.kind === 'routine') {
    if (isCheckInJob(db, targetId)) return 'not-applicable';
    const upn = hub.owner()?.upn;
    if (!upn) return 'retry';
    send = { id, text: withHeading(routineHeading(job.text), text), tainted: false, recipient: upn };
  } else return 'not-applicable';
  if (hub.sendMessage(targetId, send)) return 'sent';
  // The frame id is derived from the target and text, so a stampable target means this exact notice is queued.
  if (!alreadyQueued(db, targetId)) return 'not-applicable';
  log.info(`[Crew] the hold notice for job ${targetId} was already queued`);
  return 'sent';
}
