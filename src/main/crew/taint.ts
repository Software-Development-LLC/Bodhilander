/**
 * Taint: a thread that read untrusted content is marked at once and durably,
 * so a run killed right after still counts. While tainted, a send or a shared
 * note write becomes a card; the thread's next run starts a fresh session.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from './audit';
import { BODHI_API_TAINT } from './run/bodhi-api';

export const UNTRUSTED_OPEN = '<untrusted-content';
export const UNTRUSTED_CLOSE = '</untrusted-content>';

export function markTainted(db: Database.Database, hireId: string, threadKey: string, source: string): void {
  db.prepare(
    `INSERT INTO crew_taint (hire_id, thread_key, source) VALUES (?, ?, ?)
     ON CONFLICT(hire_id, thread_key) DO UPDATE SET source = excluded.source, tainted_at = CURRENT_TIMESTAMP`,
  ).run(hireId, threadKey, source);
  markClonesTainted(db, hireId, threadKey);
  writeAudit(db, hireId, 'tainted', { threadKey, source });
}

/** A thread whose run can reach the Bodhi API: its writes are gated, but its session and the clones are kept, and an earlier source stands. */
export function markApiTainted(db: Database.Database, hireId: string, threadKey: string): void {
  const added = db.prepare(`INSERT OR IGNORE INTO crew_taint (hire_id, thread_key, source) VALUES (?, ?, ?)`).run(hireId, threadKey, BODHI_API_TAINT).changes > 0;
  if (added) writeAudit(db, hireId, 'tainted', { threadKey, source: BODHI_API_TAINT });
}

/** The hire's threads whose runs could reach the Bodhi API: the clones they shared may hold what they read. */
export function apiTaintedThreads(db: Database.Database, hireId: string): string[] {
  return (db.prepare(`SELECT thread_key FROM crew_taint WHERE hire_id = ? AND source = ? ORDER BY thread_key`).all(hireId, BODHI_API_TAINT) as { thread_key: string }[]).map((r) => r.thread_key);
}

/** Tainted by a source that costs the thread its session. */
export function sessionTainted(db: Database.Database, hireId: string, threadKey: string): boolean {
  return !!db.prepare(`SELECT 1 FROM crew_taint WHERE hire_id = ? AND thread_key = ? AND source <> ?`).get(hireId, threadKey, BODHI_API_TAINT);
}

/** Marks the hire's clones as holding what `threadKey` read, keeping any earlier mark and writing no audit row. */
export function markClonesTainted(db: Database.Database, hireId: string, threadKey: string): void {
  db.prepare(`INSERT OR IGNORE INTO crew_taint (hire_id, thread_key, source) VALUES (?, ?, ?)`).run(hireId, CLONES_KEY, threadKey);
}

/** The hire's clones outlive a session, so a taint marks them too, until they are re-made. */
export const CLONES_KEY = '#clones';

export function clonesTainted(db: Database.Database, hireId: string): boolean {
  return isTainted(db, hireId, CLONES_KEY);
}

/** A write counts as clean only when neither the thread nor the hire's clones hold untrusted content: another thread can plant files in the clones. */
export function writeTainted(db: Database.Database, hireId: string, threadKey: string): boolean {
  return isTainted(db, hireId, threadKey) || clonesTainted(db, hireId);
}

/** A run that resumes a tainted session re-marks the clones; otherwise the clones are due a re-make when marked. */
export function cloneRemakeDue(db: Database.Database, hireId: string, threadKey: string, resumesSession: boolean): boolean {
  if (resumesSession && sessionTainted(db, hireId, threadKey)) {
    markClonesTainted(db, hireId, threadKey);
    return false;
  }
  return clonesTainted(db, hireId);
}

/** Clears the clone mark and leaves a notice for the hire's next session, so a run that holds after the wipe cannot lose it. */
export function clearCloneTaint(db: Database.Database, hireId: string): void {
  db.transaction(() => {
    consumeTaint(db, hireId, CLONES_KEY);
    db.prepare(`INSERT OR IGNORE INTO crew_taint (hire_id, thread_key, source) VALUES (?, ?, 'clones-remade')`).run(hireId, REMADE_KEY);
  })();
}

export const REMADE_KEY = '#remade';

/** True once after the clones were re-made: the notice is used up by the session that carries it. */
export function takeRemadeNotice(db: Database.Database, hireId: string): boolean {
  return consumeTaint(db, hireId, REMADE_KEY);
}

export function isTainted(db: Database.Database, hireId: string, threadKey: string): boolean {
  return !!db.prepare(`SELECT 1 FROM crew_taint WHERE hire_id = ? AND thread_key = ?`).get(hireId, threadKey);
}

/** Called as the fresh session starts: true when the thread was tainted, and the mark is cleared. */
export function consumeTaint(db: Database.Database, hireId: string, threadKey: string): boolean {
  return db.prepare(`DELETE FROM crew_taint WHERE hire_id = ? AND thread_key = ?`).run(hireId, threadKey).changes > 0;
}

export type GatedAction = 'send' | 'shared-note-write';

/** What a tainted run may still do directly; everything gated goes to a card. */
export function gateFor(db: Database.Database, hireId: string, threadKey: string, _action: GatedAction): 'direct' | 'card' {
  return isTainted(db, hireId, threadKey) ? 'card' : 'direct';
}

/** Untrusted text in its wrapper. A closing marker inside it is defanged so the text cannot end its own wrapper. */
export function wrapUntrusted(source: string, text: string): string {
  const safeSource = source.replace(/[^\w.:/-]/g, '_');
  const body = text.replace(/<\/?untrusted-content/gi, (m) => m.replace('<', '&lt;'));
  return `${UNTRUSTED_OPEN} source="${safeSource}">\n${body}\n${UNTRUSTED_CLOSE}`;
}
