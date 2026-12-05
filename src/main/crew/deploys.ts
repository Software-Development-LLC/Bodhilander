/**
 * Deploy cards this machine raised. An approved one allows exactly one dispatch of its workflow
 * on its ref, within DEPLOY_WINDOW_MS of the decision; taking it uses it up, whatever GitHub answers.
 */
import type Database from 'better-sqlite3';
import { DEPLOY_WINDOW_MS } from './protocol';

export interface DeployAsk {
  id: string;
  hireId: string;
  repo: string;
  workflow: string;
  ref: string;
}

export const NO_DEPLOY = 'A workflow is started only after the owner approves a deploy card for that exact workflow and ref. Ask with request_deploy.';
export const DEPLOY_USED = 'That deploy was already used. Raise a new one with request_deploy.';
export const DEPLOY_EXPIRED = 'The owner approved that deploy more than 30 minutes ago. Raise a new one with request_deploy.';

type DeployRow = { id: string; state: string; decided_at: number | null };

export function recordDeployAsk(db: Database.Database, ask: DeployAsk): void {
  db.prepare(`INSERT OR IGNORE INTO crew_deploy (id, hire_id, repo, workflow, ref) VALUES (?, ?, ?, ?, ?)`).run(ask.id, ask.hireId, ask.repo, ask.workflow, ask.ref);
}

/** The card's answer, once: a deploy already decided keeps its first decision. */
export function decideDeploy(db: Database.Database, id: string, decision: 'approved' | 'denied', now: number): DeployAsk | null {
  const changed = db.prepare(`UPDATE crew_deploy SET state = ?, decided_at = ? WHERE id = ? AND state = 'asked'`).run(decision, now, id).changes;
  if (changed === 0) return null;
  const row = db.prepare(`SELECT id, hire_id, repo, workflow, ref FROM crew_deploy WHERE id = ?`).get(id) as { id: string; hire_id: string; repo: string; workflow: string; ref: string };
  return { id: row.id, hireId: row.hire_id, repo: row.repo, workflow: row.workflow, ref: row.ref };
}

export function dropDeploy(db: Database.Database, id: string): void {
  db.prepare(`DELETE FROM crew_deploy WHERE id = ? AND state = 'asked'`).run(id);
}

/** Uses up the approved deploy for exactly this dispatch and returns its id, or why there is none. */
export function takeDeploy(db: Database.Database, want: Omit<DeployAsk, 'id'>, now: number): { id: string } | { why: string } {
  return db.transaction((): { id: string } | { why: string } => {
    const rows = db
      .prepare(`SELECT id, state, decided_at FROM crew_deploy WHERE hire_id = ? AND repo = ? AND workflow = ? AND ref = ? AND state IN ('approved', 'used') ORDER BY decided_at DESC`)
      .all(want.hireId, want.repo.toLowerCase(), want.workflow, want.ref) as DeployRow[];
    const live = rows.find((r) => r.state === 'approved' && r.decided_at !== null && now - r.decided_at <= DEPLOY_WINDOW_MS);
    if (live) {
      db.prepare(`UPDATE crew_deploy SET state = 'used', used_at = ? WHERE id = ?`).run(now, live.id);
      return { id: live.id };
    }
    if (rows.some((r) => r.state === 'approved')) return { why: DEPLOY_EXPIRED };
    return { why: rows.length > 0 ? DEPLOY_USED : NO_DEPLOY };
  })();
}
