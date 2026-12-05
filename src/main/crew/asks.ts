/**
 * Questions a run sent with ask_person. The answer arrives as a deliver carrying askId,
 * and resumes the thread that asked; an unknown askId is an ordinary new message.
 */
import type Database from 'better-sqlite3';
import type { RunScope } from './protocol';

export interface AskRecord {
  id: string;
  hireId: string;
  jobId: string;
  threadKey: string;
  scope: RunScope;
  requestedBy: string;
}

export function recordAsk(db: Database.Database, ask: AskRecord): void {
  db.prepare(`INSERT OR IGNORE INTO crew_ask (id, hire_id, job_id, thread_key, scope, requested_by) VALUES (?, ?, ?, ?, ?, ?)`).run(
    ask.id, ask.hireId, ask.jobId, ask.threadKey, ask.scope, ask.requestedBy,
  );
}

/** The ask a delivered job answers, when its askId is one this machine sent for the same hire. */
export function askAnswered(db: Database.Database, jobId: string): { threadKey: string; jobId: string } | null {
  const row = db
    .prepare(`SELECT a.thread_key, a.job_id FROM crew_job j JOIN crew_ask a ON a.id = j.ask_id AND a.hire_id = j.hire_id AND a.scope = j.scope WHERE j.id = ?`)
    .get(jobId) as { thread_key: string; job_id: string } | undefined;
  return row ? { threadKey: row.thread_key, jobId: row.job_id } : null;
}
