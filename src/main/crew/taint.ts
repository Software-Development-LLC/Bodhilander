/**
 * Taint: a thread that read untrusted content is marked at once and durably,
 * so a run killed right after still counts. While tainted, a send or a shared
 * note write becomes a card; the thread's next run starts a fresh session.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from './audit';

export const UNTRUSTED_OPEN = '<untrusted-content';
export const UNTRUSTED_CLOSE = '</untrusted-content>';

export function markTainted(db: Database.Database, hireId: string, threadKey: string, source: string): void {
  db.prepare(
    `INSERT INTO crew_taint (hire_id, thread_key, source) VALUES (?, ?, ?)
     ON CONFLICT(hire_id, thread_key) DO UPDATE SET source = excluded.source, tainted_at = CURRENT_TIMESTAMP`,
  ).run(hireId, threadKey, source);
  writeAudit(db, hireId, 'tainted', { threadKey, source });
}

/** Tainted by any source: the thread's next run starts a fresh session. */
export const sessionTainted = (db: Database.Database, hireId: string, threadKey: string): boolean => isTainted(db, hireId, threadKey);

/** A GitHub write is refused while the thread is tainted. */
export const writeTainted = (db: Database.Database, hireId: string, threadKey: string): boolean => isTainted(db, hireId, threadKey);

const CLONES_KEY = '#clones';
const remadeKey = (repo: string): string => `#remade:${repo.toLowerCase()}`;
const stampOf = (db: Database.Database, hireId: string, key: string): string | null =>
  (db.prepare(`SELECT tainted_at FROM crew_taint WHERE hire_id = ? AND thread_key = ?`).get(hireId, key) as { tainted_at: string } | undefined)?.tainted_at ?? null;

/** A stamp in ms. Older rows hold SQLite's CURRENT_TIMESTAMP, `YYYY-MM-DD HH:MM:SS` in UTC; newer ones ISO. NaN when unreadable. */
export function stampMs(stamp: string): number {
  return Date.parse(stamp.includes('T') ? stamp : `${stamp.trim().replace(' ', 'T')}Z`);
}
const stamp = (db: Database.Database, hireId: string, key: string, source: string, at: number): void => {
  db.prepare(
    `INSERT INTO crew_taint (hire_id, thread_key, source, tainted_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(hire_id, thread_key) DO UPDATE SET source = excluded.source, tainted_at = excluded.tainted_at`,
  ).run(hireId, key, source, new Date(at).toISOString());
};

/** A tainted thread wrote into the hire's shared clones: every clone there is suspect until it is re-made. */
export function markClonesWritten(db: Database.Database, hireId: string, threadKey: string, at = Date.now()): void {
  const first = stampOf(db, hireId, CLONES_KEY) === null;
  stamp(db, hireId, CLONES_KEY, threadKey, at);
  if (first) writeAudit(db, hireId, 'clones-tainted', { threadKey });
}

/** A clean thread cloned `repo` afresh into the shared clones folder. */
export function markCloneRemade(db: Database.Database, hireId: string, repo: string, at = Date.now()): void {
  stamp(db, hireId, remadeKey(repo), 'remade', at);
}

/** A push from the shared clone of `repo` is refused while a tainted write there is newer than the clone. Only pushes: gh writes are not. */
export function clonePushTainted(db: Database.Database, hireId: string, repo: string): boolean {
  const written = stampOf(db, hireId, CLONES_KEY);
  if (written === null) return false;
  const remade = stampOf(db, hireId, remadeKey(repo));
  if (remade === null) return true;
  const [w, r] = [stampMs(written), stampMs(remade)];
  return Number.isNaN(w) || Number.isNaN(r) || r <= w;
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
