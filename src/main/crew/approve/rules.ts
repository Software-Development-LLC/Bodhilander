/** The allow rules kept on this machine: a hire's Always rules and a thread's chat rules. */
import type Database from 'better-sqlite3';
import { chatRule, isAllowableRule, MAX_ALLOW_RULES } from './always-allow';

export type AddRuleResult = 'added' | 'held' | 'full';

/** The hire's Always rules, oldest first, as stored. */
export function allowRules(db: Database.Database, hireId: string): string[] {
  const rows = db.prepare(`SELECT rule FROM crew_allow_rule WHERE hire_id = ? ORDER BY created_at, rule`).all(hireId) as { rule: string }[];
  return rows.map((r) => r.rule);
}

export function addAllowRule(db: Database.Database, hireId: string, rule: string, raiseId: string, now = Date.now()): AddRuleResult {
  return db.transaction((): AddRuleResult => {
    if (db.prepare(`SELECT 1 FROM crew_allow_rule WHERE hire_id = ? AND rule = ?`).get(hireId, rule)) return 'held';
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM crew_allow_rule WHERE hire_id = ?`).get(hireId) as { n: number };
    if (n >= MAX_ALLOW_RULES) return 'full';
    db.prepare(`INSERT INTO crew_allow_rule (hire_id, rule, raise_id, created_at) VALUES (?, ?, ?, ?)`).run(hireId, rule, raiseId, now);
    return 'added';
  })();
}

export function removeAllowRule(db: Database.Database, hireId: string, rule: string): boolean {
  return db.prepare(`DELETE FROM crew_allow_rule WHERE hire_id = ? AND rule = ?`).run(hireId, rule).changes > 0;
}

export function addChatRule(db: Database.Database, hireId: string, threadKey: string, rule: string, now = Date.now()): void {
  db.prepare(`INSERT OR IGNORE INTO crew_chat_rule (hire_id, thread_key, rule, created_at) VALUES (?, ?, ?, ?)`).run(hireId, threadKey, rule, now);
}

/** Allow for this chat lasts as long as the thread's session. */
export function clearChatRules(db: Database.Database, hireId: string, threadKey: string): void {
  db.prepare(`DELETE FROM crew_chat_rule WHERE hire_id = ? AND thread_key = ?`).run(hireId, threadKey);
}

function isChatRule(rule: string): boolean {
  const spec = /^Bash\((.+?)(?::\*)?\)$/s.exec(rule)?.[1];
  if (spec === undefined) return false;
  const written = chatRule(spec);
  return written.ok && written.rule === rule;
}

/** The rules a call on this thread may be matched against: only those the writers themselves would produce. */
export function rulesInForce(db: Database.Database, hireId: string, threadKey: string): string[] {
  const chat = db.prepare(`SELECT rule FROM crew_chat_rule WHERE hire_id = ? AND thread_key = ?`).all(hireId, threadKey) as { rule: string }[];
  return [...allowRules(db, hireId).filter((r) => isAllowableRule(r)), ...chat.map((r) => r.rule).filter(isChatRule)];
}
