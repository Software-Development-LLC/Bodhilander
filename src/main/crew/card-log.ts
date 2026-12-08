/**
 * The desktop inbox's record of the cards this machine raised. Cards are decided in Teams at the
 * Hub; this only mirrors what was sent, whether the Hub took it, and the decision that came back.
 */
import type Database from 'better-sqlite3';
import type { CrewCard, CrewCardKind } from '../../shared/types';
import { writeAudit } from './audit';
import type { CardRaiseFrame } from './protocol';

type LogRow = {
  raise_id: string;
  hire_id: string;
  kind: CrewCardKind;
  summary: string;
  raised_at: number;
  acked: number;
  decision: 'approved' | 'denied' | null;
  decided_by: string | null;
  hire_data: string | null;
  card_state: string | null;
  undo_bundle_id: string | null;
  latest_skill: number;
};

function summaryOf(frame: CardRaiseFrame): string {
  const p = frame.payload;
  if ('tool' in p) return p.summary || p.tool;
  if ('files' in p) return `${p.files.length} file${p.files.length === 1 ? '' : 's'}`;
  if ('path' in p) return p.path;
  if ('repos' in p) return `Access to ${p.repos.join(', ')}`;
  if ('title' in p) return p.title;
  if ('issue' in p) return `Build ${p.repo}#${p.issue}`;
  if ('workflow' in p) return `Deploy ${p.repo} ${p.workflow} on ${p.ref}`;
  return p.accountLabel;
}

export function recordCardRaise(db: Database.Database, frame: CardRaiseFrame, now: number): void {
  db.prepare(`INSERT OR IGNORE INTO crew_card_log (raise_id, hire_id, kind, summary, raised_at) VALUES (?, ?, ?, ?, ?)`).run(
    frame.id,
    frame.hireId,
    frame.kind,
    summaryOf(frame),
    now,
  );
}

/** The bundle a skill change was made against, which an undo pins again. */
export function recordSkillBase(db: Database.Database, raiseId: string, bundleId: string | null): void {
  db.prepare(`UPDATE crew_card_log SET undo_bundle_id = ? WHERE raise_id = ? AND kind = 'skill_change'`).run(bundleId, raiseId);
}

export function markCardAcked(db: Database.Database, id: string): void {
  db.prepare(`UPDATE crew_card_log SET acked = 1 WHERE raise_id = ?`).run(id);
}

export function recordCardDecision(db: Database.Database, raiseId: string, decision: 'approved' | 'denied', decidedBy: string): void {
  db.prepare(`UPDATE crew_card_log SET acked = 1, decision = ?, decided_by = ? WHERE raise_id = ?`).run(decision, decidedBy, raiseId);
}

export function dropRefusedCard(db: Database.Database, raiseId: string, reason: string): void {
  const row = db.prepare(`SELECT hire_id FROM crew_card_log WHERE raise_id = ?`).get(raiseId) as { hire_id: string } | undefined;
  if (!row) return;
  db.prepare(`DELETE FROM crew_card_log WHERE raise_id = ?`).run(raiseId);
  writeAudit(db, row.hire_id, 'card-raise-refused', { raiseId, reason });
}

function hireName(data: string | null): string {
  try {
    const name = data ? (JSON.parse(data) as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? name : 'Unknown hire';
  } catch {
    return 'Unknown hire';
  }
}

function pinnedBundle(data: string | null): string | null {
  try {
    const id = data ? (JSON.parse(data) as { skillBundleId?: unknown }).skillBundleId : undefined;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/** Only the hire's latest applied skill change is undone, and only while the hire is not already back on its base. */
function undoOf(row: LogRow): string | undefined {
  if (row.kind !== 'skill_change' || row.decision !== 'approved' || !row.undo_bundle_id || row.latest_skill !== 1) return undefined;
  return pinnedBundle(row.hire_data) === row.undo_bundle_id ? undefined : row.undo_bundle_id;
}

function stateOf(row: LogRow): NonNullable<CrewCard['state']> {
  if (row.decision !== null) return 'decided';
  if (!row.acked) return 'sending';
  if (row.card_state === 'parked' || row.card_state === 'closed') return row.card_state;
  return 'waiting';
}

export function listCards(db: Database.Database): CrewCard[] {
  const rows = db
    .prepare(
      `SELECT l.*, h.data AS hire_data, c.state AS card_state,
         l.raise_id = (SELECT s.raise_id FROM crew_card_log s WHERE s.hire_id = l.hire_id AND s.kind = 'skill_change' AND s.decision = 'approved' ORDER BY s.raised_at DESC, s.rowid DESC LIMIT 1) AS latest_skill
       FROM crew_card_log l
       LEFT JOIN crew_hire_cache h ON h.hire_id = l.hire_id
       LEFT JOIN crew_card c ON c.raise_id = l.raise_id
       ORDER BY l.raised_at DESC LIMIT 200`,
    )
    .all() as LogRow[];
  return rows.map((row) => {
    const undoBundleId = undoOf(row);
    return {
      raiseId: row.raise_id,
      hireId: row.hire_id,
      hireName: hireName(row.hire_data),
      kind: row.kind,
      summary: row.summary,
      raisedAt: row.raised_at,
      decision: row.decision,
      decidedBy: row.decided_by,
      state: stateOf(row),
      ...(undoBundleId ? { undoBundleId } : {}),
    };
  });
}
