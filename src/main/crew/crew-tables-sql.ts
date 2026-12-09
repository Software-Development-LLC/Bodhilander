/**
 * Crew's local tables. The `*_cache` tables mirror what the Hub syncs; the
 * rest exist only on this machine. Kept apart from database.ts so a test can
 * execute the shipped SQL without importing that module.
 */
import type Database from 'better-sqlite3';

/** Runs a job gets, counting one a crash interrupted, before it is given up. */
export const CREW_JOB_MAX_ATTEMPTS = 2;

export const CREW_JOB_STATES = ['queued', 'running', 'parked', 'done', 'dead', 'dropped'] as const;
export type CrewJobState = (typeof CREW_JOB_STATES)[number];

export const CREW_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS crew_hire_cache (
      hire_id TEXT PRIMARY KEY,
      rev INTEGER NOT NULL DEFAULT 0,
      home_machine_id TEXT DEFAULT NULL,
      epoch INTEGER NOT NULL DEFAULT 0,
      state TEXT DEFAULT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS crew_role_cache (
      role_id TEXT PRIMARY KEY,
      rev INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS crew_skill_cache (
      skill_id TEXT PRIMARY KEY,
      rev INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS crew_routine_cache (
      routine_id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      rev INTEGER NOT NULL DEFAULT 0,
      last_fired TEXT DEFAULT NULL,
      data TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS crew_note (
      note_id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('owner', 'shared')),
      path TEXT NOT NULL,
      rev INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- id is the Hub's inbound id for a delivered message, so a re-delivery is ignored.
    CREATE TABLE IF NOT EXISTS crew_job (
      id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'routine', 'card', 'build')),
      epoch INTEGER NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('owner', 'circle')),
      requested_by TEXT NOT NULL,
      sender TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'parked', 'done', 'dead', 'dropped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      quit_clean INTEGER NOT NULL DEFAULT 0,
      reply_owed INTEGER NOT NULL DEFAULT 0,
      from_hire_id TEXT DEFAULT NULL,
      tainted INTEGER NOT NULL DEFAULT 0,
      ask_id TEXT DEFAULT NULL,
      wrote INTEGER NOT NULL DEFAULT 0,
      resume_lead TEXT DEFAULT NULL,
      resume_ask INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_crew_job_hire_state ON crew_job(hire_id, state);

    CREATE TABLE IF NOT EXISTS crew_run (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      hire_id TEXT NOT NULL,
      thread_key TEXT DEFAULT NULL,
      account_id TEXT DEFAULT NULL,
      session_id TEXT DEFAULT NULL,
      started_at TEXT DEFAULT CURRENT_TIMESTAMP,
      ended_at TEXT DEFAULT NULL,
      outcome TEXT DEFAULT NULL,
      reply_text TEXT DEFAULT NULL,
      rate_limit TEXT DEFAULT NULL,
      usage TEXT DEFAULT NULL,
      pid INTEGER DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS crew_thread (
      hire_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      session_id TEXT DEFAULT NULL,
      account_id TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (hire_id, thread_key)
    );

    CREATE TABLE IF NOT EXISTS crew_taint (
      hire_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      source TEXT NOT NULL,
      tainted_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (hire_id, thread_key)
    );

    CREATE TABLE IF NOT EXISTS crew_taint_cutoff (
      hire_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      run_rowid INTEGER NOT NULL,
      PRIMARY KEY (hire_id, thread_key)
    );

    CREATE TABLE IF NOT EXISTS crew_hire_branch (
      hire_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      branch TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (hire_id, repo, branch)
    );

    CREATE TABLE IF NOT EXISTS crew_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hire_id TEXT DEFAULT NULL,
      event TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- seq is the send order. Each row keeps the frame type and protocol version
    -- it was written under, so an upgrade can drop what it no longer speaks.
    CREATE TABLE IF NOT EXISTS crew_outbox_local (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      hire_id TEXT DEFAULT NULL,
      epoch INTEGER DEFAULT NULL,
      job_id TEXT DEFAULT NULL,
      frame_type TEXT NOT NULL,
      protocol_version INTEGER NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'parked', 'unsendable')),
      unanswered INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- The bytes of a send_file item, read through its checked descriptor; they go with the item.
    CREATE TABLE IF NOT EXISTS crew_outbox_file (
      id TEXT PRIMARY KEY,
      data BLOB NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS crew_outbox_file_gone AFTER DELETE ON crew_outbox_local
    BEGIN
      DELETE FROM crew_outbox_file WHERE id = old.id;
    END;

    -- A card this machine raised. A decision after the run parked resumes as decision_job_id.
    CREATE TABLE IF NOT EXISTS crew_card (
      raise_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      hire_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('owner', 'circle')),
      requested_by TEXT NOT NULL,
      kind TEXT NOT NULL,
      tool TEXT DEFAULT NULL,
      input_hash TEXT DEFAULT NULL,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'parked', 'decided', 'used', 'closed')),
      decision TEXT DEFAULT NULL,
      decision_job_id TEXT DEFAULT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- Every card this machine sent, for the desktop inbox. It decides nothing.
    CREATE TABLE IF NOT EXISTS crew_card_log (
      raise_id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      raised_at INTEGER NOT NULL,
      acked INTEGER NOT NULL DEFAULT 0,
      decision TEXT DEFAULT NULL CHECK (decision IN ('approved', 'denied')),
      decided_by TEXT DEFAULT NULL,
      undo_bundle_id TEXT DEFAULT NULL
    );

    -- A build an approved build card started; id is that card's raise id. parent_* is the chat that asked.
    CREATE TABLE IF NOT EXISTS crew_build (
      id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      issue INTEGER NOT NULL,
      why TEXT NOT NULL DEFAULT '',
      job_id TEXT DEFAULT NULL,
      parent_job TEXT DEFAULT NULL,
      parent_thread TEXT DEFAULT NULL,
      parent_inbound TEXT DEFAULT NULL,
      requested_by TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'done', 'failed', 'timed_out', 'stopped')),
      pr_urls TEXT NOT NULL DEFAULT '[]',
      started_at INTEGER DEFAULT NULL,
      ended_at INTEGER DEFAULT NULL,
      report_owed INTEGER NOT NULL DEFAULT 0,
      approved_at INTEGER DEFAULT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_crew_build_hire_state ON crew_build(hire_id, state);

    -- A PR a build opened, followed until it is merged or closed.
    CREATE TABLE IF NOT EXISTS crew_build_pr (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      hire_id TEXT NOT NULL,
      build_id TEXT NOT NULL,
      issue INTEGER NOT NULL,
      followed_at INTEGER NOT NULL,
      closed_at INTEGER DEFAULT NULL,
      PRIMARY KEY (repo, number)
    );
    -- The reviews on a followed PR its hire has been told of.
    CREATE TABLE IF NOT EXISTS crew_build_pr_review (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      review_id INTEGER NOT NULL,
      PRIMARY KEY (repo, number, review_id)
    );

    -- The conversation a turn the machine queued is answered in, when it is not the owner directly.
    CREATE TABLE IF NOT EXISTS crew_turn_inbound (
      job_id TEXT PRIMARY KEY,
      inbound_id TEXT NOT NULL
    );

    -- An issue the automatic builder handed to a hire; it is never handed over again.
    CREATE TABLE IF NOT EXISTS crew_auto_build (
      repo TEXT NOT NULL,
      issue INTEGER NOT NULL,
      hire_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (repo, issue)
    );

    -- A question this machine sent; id is the send's id, which the answer carries as askId.
    CREATE TABLE IF NOT EXISTS crew_ask (
      id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('owner', 'circle')),
      requested_by TEXT NOT NULL,
      person TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- A check-in or end-of-shift wrap-up this machine queued; shift_date is the owner's local date.
    CREATE TABLE IF NOT EXISTS crew_check_in (
      job_id TEXT PRIMARY KEY,
      hire_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('check-in', 'wrap-up')),
      at INTEGER NOT NULL,
      shift_date TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crew_check_in_hire ON crew_check_in(hire_id, kind, at);

    CREATE TABLE IF NOT EXISTS crew_sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Always allow rules the owner chose on permission cards, each held for the run scope it was chosen in. Kept on this machine, never synced.
    CREATE TABLE IF NOT EXISTS crew_allow_rule (
      hire_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'owner',
      rule TEXT NOT NULL,
      raise_id TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (hire_id, scope, rule)
    );

    -- Allow for this chat: a rule held for one thread of one hire.
    CREATE TABLE IF NOT EXISTS crew_chat_rule (
      hire_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      rule TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (hire_id, thread_key, rule)
    );

    -- The role version a hire's role text was seeded from or last accepted against.
    CREATE TABLE IF NOT EXISTS crew_role_seen (
      hire_id TEXT PRIMARY KEY,
      role_version TEXT NOT NULL
    );
`;

export function initializeCrewTables(database: Database.Database): void {
  database.exec(CREW_TABLES_SQL);
  // Hires cached before role versions were tracked are seeded from what they hold now.
  database.exec(`INSERT OR IGNORE INTO crew_role_seen (hire_id, role_version)
    SELECT hire_id, json_extract(data, '$.roleVersion') FROM crew_hire_cache
    WHERE CASE WHEN json_valid(data) THEN json_type(data, '$.roleText') = 'text' AND json_type(data, '$.roleVersion') = 'text' AND json_extract(data, '$.roleVersion') <> '' ELSE 0 END`);

  const addColumn = (table: string, column: string, ddl: string): void => {
    const cols = database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((col) => col.name === column)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  };

  // The Crew token lives on the account row; NULL reads as "no token".
  addColumn('claude_accounts', 'crew_token_enc', 'crew_token_enc TEXT DEFAULT NULL');
  addColumn('claude_accounts', 'crew_token_created_at', 'crew_token_created_at TEXT DEFAULT NULL');
  addColumn('claude_accounts', 'crew_token_expires_at', 'crew_token_expires_at TEXT DEFAULT NULL');
  addColumn('claude_accounts', 'crew_signed_in_at', 'crew_signed_in_at TEXT DEFAULT NULL');
  addColumn('claude_accounts', 'crew_auth_failed_at', 'crew_auth_failed_at TEXT DEFAULT NULL');
  addColumn('claude_accounts', 'crew_reminded', 'crew_reminded TEXT DEFAULT NULL');
  addColumn('crew_run', 'pid', 'pid INTEGER DEFAULT NULL');
  addColumn('crew_job', 'reply_owed', 'reply_owed INTEGER NOT NULL DEFAULT 0');
  addColumn('crew_job', 'quit_clean', 'quit_clean INTEGER NOT NULL DEFAULT 0');
  addColumn('crew_job', 'from_hire_id', 'from_hire_id TEXT DEFAULT NULL');
  addColumn('crew_job', 'tainted', 'tainted INTEGER NOT NULL DEFAULT 0');
  addColumn('crew_job', 'ask_id', 'ask_id TEXT DEFAULT NULL');
  addColumn('crew_ask', 'person', "person TEXT NOT NULL DEFAULT ''");
  addColumn('crew_ask', 'question', "question TEXT NOT NULL DEFAULT ''");
  addColumn('crew_build', 'report_owed', 'report_owed INTEGER NOT NULL DEFAULT 0');
  addColumn('crew_build', 'approved_at', 'approved_at INTEGER DEFAULT NULL');
  addColumn('crew_card', 'rule', 'rule TEXT DEFAULT NULL');
  addColumn('crew_card', 'chat_rule', 'chat_rule TEXT DEFAULT NULL');
  addColumn('crew_card_log', 'undo_bundle_id', 'undo_bundle_id TEXT DEFAULT NULL');
  addColumn('crew_job', 'wrote', 'wrote INTEGER NOT NULL DEFAULT 0');
  addColumn('crew_job', 'resume_lead', 'resume_lead TEXT DEFAULT NULL');
  addColumn('crew_job', 'resume_ask', 'resume_ask INTEGER NOT NULL DEFAULT 0');
  rebuildJobKinds(database);
  rebuildAllowRuleScope(database);

  // A job left running by a quit or crash was interrupted: one waiting on a card parks, so the decision resumes it.
  // The rest run again. A crash's attempt counts, so a job that crashes the app stops at the limit and owes
  // its requester the error reply, sent once the runtime is up; a clean quit already gave its attempt back.
  database.transaction(() => {
    database
      .prepare(
        `UPDATE crew_build SET state = 'failed', ended_at = ?,
           report_owed = CASE WHEN job_id IN (SELECT id FROM crew_job WHERE state = 'parked') OR job_id IN (SELECT job_id FROM crew_card WHERE state IN ('waiting', 'parked')) THEN 2 ELSE 1 END
         WHERE state = 'running' OR (state = 'queued' AND job_id IN (SELECT id FROM crew_job WHERE state = 'running' AND kind = 'build'))`,
      )
      .run(Date.now());
    database.prepare(`UPDATE crew_job SET state = 'dead', updated_at = CURRENT_TIMESTAMP WHERE kind = 'build' AND (state IN ('running', 'parked') OR (state = 'queued' AND id IN (SELECT job_id FROM crew_build WHERE state = 'failed' AND report_owed > 0)))`).run();
    database.prepare(`UPDATE crew_card SET state = 'closed' WHERE state IN ('waiting', 'parked') AND job_id IN (SELECT id FROM crew_job WHERE kind = 'build' AND state = 'dead')`).run();
    database
      .prepare(
        `UPDATE crew_job SET state = 'parked', updated_at = CURRENT_TIMESTAMP
         WHERE state = 'running' AND id IN (SELECT job_id FROM crew_card WHERE state = 'waiting')`,
      )
      .run();
    database.prepare(`UPDATE crew_card SET state = 'parked' WHERE state = 'waiting'`).run();
    const spent = database.prepare(`SELECT id, hire_id, attempts FROM crew_job WHERE state = 'running' AND quit_clean = 0 AND attempts >= ?`).all(CREW_JOB_MAX_ATTEMPTS) as { id: string; hire_id: string; attempts: number }[];
    for (const job of spent) {
      database.prepare(`UPDATE crew_job SET state = 'dead', reply_owed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(job.id);
      database.prepare(`INSERT INTO crew_audit (hire_id, event, detail) VALUES (?, 'job-crash-limit', ?)`).run(job.hire_id, JSON.stringify({ jobId: job.id, attempts: job.attempts }));
    }
    // A chat run that changed something waits for the owner to resume or discard it; one that only read runs again, told why.
    database.prepare(`UPDATE crew_job SET state = 'parked', resume_ask = 1, updated_at = CURRENT_TIMESTAMP WHERE state = 'running' AND kind = 'message' AND wrote = 1`).run();
    database.prepare(`UPDATE crew_job SET resume_lead = 'restart' WHERE state = 'running' AND kind = 'message'`).run();
    database.prepare(`UPDATE crew_job SET state = 'queued', updated_at = CURRENT_TIMESTAMP WHERE state = 'running'`).run();
    database.prepare(`UPDATE crew_job SET quit_clean = 0 WHERE quit_clean = 1`).run();
  })();
}

// An older crew_allow_rule has no scope in its key; its rules were chosen before scopes were kept and hold for owner runs only.
function rebuildAllowRuleScope(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(crew_allow_rule)`).all() as { name: string }[];
  if (cols.some((c) => c.name === 'scope')) return;
  const create = /CREATE TABLE IF NOT EXISTS crew_allow_rule \(([\s\S]*?)\n {4}\);/.exec(CREW_TABLES_SQL)?.[1];
  if (!create) throw new Error('crew_allow_rule is missing from CREW_TABLES_SQL');
  database.transaction(() => {
    database.exec(`CREATE TABLE crew_allow_rule_next (${create})`);
    database.exec(`INSERT INTO crew_allow_rule_next (hire_id, scope, rule, raise_id, created_at) SELECT hire_id, 'owner', rule, raise_id, created_at FROM crew_allow_rule`);
    database.exec(`DROP TABLE crew_allow_rule`);
    database.exec(`ALTER TABLE crew_allow_rule_next RENAME TO crew_allow_rule`);
  })();
}

// CREATE TABLE IF NOT EXISTS keeps an older crew_job's kind CHECK, so a table without 'build' is copied into the current shape.
function rebuildJobKinds(database: Database.Database): void {
  const row = database.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'crew_job'`).get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'build'")) return;
  const create = /CREATE TABLE IF NOT EXISTS crew_job \(([\s\S]*?)\n {4}\);/.exec(CREW_TABLES_SQL)?.[1];
  if (!create) throw new Error('crew_job is missing from CREW_TABLES_SQL');
  const columnsOf = (table: string) => (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  database.transaction(() => {
    database.exec(`CREATE TABLE crew_job_next (${create})`);
    const next = new Set(columnsOf('crew_job_next'));
    const shared = columnsOf('crew_job').filter((c) => next.has(c)).join(', ');
    database.exec(`INSERT INTO crew_job_next (${shared}) SELECT ${shared} FROM crew_job`);
    database.exec(`DROP TABLE crew_job`);
    database.exec(`ALTER TABLE crew_job_next RENAME TO crew_job`);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_crew_job_hire_state ON crew_job(hire_id, state)`);
  })();
}
