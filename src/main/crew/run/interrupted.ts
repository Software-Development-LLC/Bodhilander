import type Database from 'better-sqlite3';
import type { CrewInterruptedRun } from '../../../shared/types';
import { writeAudit } from '../audit';
import { TOOLS_SERVER } from './mcp-config';

/** Tools that only read: a run that called nothing else can simply run again. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  ...['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'WebFetch', 'TodoWrite'],
  ...['web_fetch', 'note_read', 'note_list', 'read_check_log'].map((t) => `mcp__${TOOLS_SERVER}__${t}`),
]);

export type ResumeLead = 'restart' | 'limit';

const LEADS: Record<ResumeLead, string> = {
  restart: 'Crew stopped while you were working on this and has restarted. Check what was already done before repeating any step, then carry on.',
  limit: 'The usage limit has reset. Carry on from where you left off.',
};

export function resumeInput(lead: ResumeLead, original: string): string {
  return `${LEADS[lead]}\n\nThe message you were answering:\n${original}`;
}

export function isResumeLead(value: unknown): value is ResumeLead {
  return value === 'restart' || value === 'limit';
}

/** True when a stream-json event calls a tool that can change something. */
export function wroteIn(event: Record<string, unknown>): boolean {
  if (event.type !== 'assistant') return false;
  const message = event.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return false;
  return message.content.some((b) => {
    const block = b as { type?: unknown; name?: unknown };
    return block?.type === 'tool_use' && typeof block.name === 'string' && !READ_ONLY_TOOLS.has(block.name);
  });
}

/** Chat runs stopped mid-write, which wait for the owner to resume or discard them. */
export function listInterrupted(db: Database.Database): CrewInterruptedRun[] {
  const rows = db
    .prepare(
      `SELECT j.id, j.hire_id, j.text, j.updated_at, h.data FROM crew_job j LEFT JOIN crew_hire_cache h ON h.hire_id = j.hire_id
       WHERE j.state = 'parked' AND j.resume_ask = 1 ORDER BY j.updated_at DESC, j.rowid DESC`,
    )
    .all() as { id: string; hire_id: string; text: string; updated_at: string | null; data: string | null }[];
  return rows.map((r) => ({ jobId: r.id, hireId: r.hire_id, hireName: nameOf(r.data), text: r.text, stoppedAt: r.updated_at ? Date.parse(`${r.updated_at.replace(' ', 'T')}Z`) : 0 }));
}

export const DISCARDED_REPLY = 'This was cancelled before I finished it.';

const WAITING = `id = ? AND state = 'parked' AND resume_ask = 1`;

/** Resume queues the run again with a lead saying it was stopped; discard tells the sender, then drops it. False when it is no longer waiting. */
export function decideInterrupted(db: Database.Database, jobId: string, resume: boolean, reply: (jobId: string, text: string) => boolean): boolean {
  if (resume) {
    const changed = db.prepare(`UPDATE crew_job SET state = 'queued', resume_ask = 0, resume_lead = 'restart', updated_at = CURRENT_TIMESTAMP WHERE ${WAITING}`).run(jobId);
    if (changed.changes === 0) return false;
    writeAudit(db, hireOf(db, jobId), 'interrupted-resumed', { jobId });
    return true;
  }
  if (!db.prepare(`SELECT 1 FROM crew_job WHERE ${WAITING}`).get(jobId)) return false;
  const replied = replySafely(reply, jobId);
  db.prepare(`UPDATE crew_job SET state = 'dropped', resume_ask = 0, updated_at = CURRENT_TIMESTAMP WHERE ${WAITING}`).run(jobId);
  writeAudit(db, hireOf(db, jobId), 'interrupted-discarded', { jobId, replied });
  return true;
}

/** Sent before the job is dropped, since a dropped job's reply is fenced. */
function replySafely(reply: (jobId: string, text: string) => boolean, jobId: string): boolean {
  try {
    return reply(jobId, DISCARDED_REPLY);
  } catch {
    return false;
  }
}

const hireOf = (db: Database.Database, jobId: string): string => (db.prepare(`SELECT hire_id FROM crew_job WHERE id = ?`).get(jobId) as { hire_id: string }).hire_id;

function nameOf(data: string | null): string {
  try {
    const name = data ? (JSON.parse(data) as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}
