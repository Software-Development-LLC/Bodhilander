import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CREW_JOB_MAX_ATTEMPTS as MAX_ATTEMPTS, CREW_TABLES_SQL, initializeCrewTables } from '../crew-tables-sql';
import { crewDb, type Db } from './crew-db';

const TABLES = [
  'crew_hire_cache',
  'crew_role_cache',
  'crew_skill_cache',
  'crew_routine_cache',
  'crew_note',
  'crew_job',
  'crew_run',
  'crew_thread',
  'crew_taint',
  'crew_audit',
  'crew_outbox_local',
  'crew_check_in',
  'crew_sync_state',
];

const columns = (raw: Database, table: string) =>
  (raw.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe('crew tables', () => {
  test('creates every table the plan names', () => {
    const { raw } = crewDb();
    const names = (raw.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name);
    for (const table of TABLES) expect(names).toContain(table);
  });

  test('a job carries its epoch and run scope, and scope is never defaulted', () => {
    const { raw } = crewDb();
    expect(columns(raw, 'crew_job')).toEqual(expect.arrayContaining(['epoch', 'scope', 'requested_by', 'state']));
    expect(() =>
      raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, requested_by) VALUES ('j', 'h', 1, 'p')`),
    ).toThrow();
    expect(() =>
      raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by) VALUES ('j', 'h', 1, 'everyone', 'p')`),
    ).toThrow();
  });

  test('an outbox row records its frame type and protocol version', () => {
    const { raw } = crewDb();
    expect(columns(raw, 'crew_outbox_local')).toEqual(expect.arrayContaining(['frame_type', 'protocol_version', 'epoch', 'hire_id']));
  });

  test('an existing account table gains the Crew token columns, and a second start changes nothing', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`INSERT INTO claude_accounts (id, label, config_dir) VALUES ('a1', 'Work', '/x')`);
    initializeCrewTables(raw as unknown as Db);
    initializeCrewTables(raw as unknown as Db);
    expect(columns(raw, 'claude_accounts')).toEqual(
      expect.arrayContaining(['crew_token_enc', 'crew_token_created_at', 'crew_token_expires_at']),
    );
    const row = raw.query(`SELECT crew_token_enc FROM claude_accounts WHERE id = 'a1'`).get() as { crew_token_enc: string | null };
    expect(row.crew_token_enc).toBeNull();
  });

  test('an existing crew_run table gains the pid column', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_run (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, hire_id TEXT NOT NULL, ended_at TEXT DEFAULT NULL)`);
    initializeCrewTables(raw as unknown as Db);
    expect(columns(raw, 'crew_run')).toContain('pid');
  });

  test('a job left running by a quit or crash is queued again at start, and that attempt counts', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', 1)`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state) VALUES ('j2', 'h', 1, 'owner', 'p', 'done')`);
    initializeCrewTables(db);
    expect(raw.query(`SELECT id, state, attempts FROM crew_job ORDER BY id`).all()).toEqual([
      { id: 'j1', state: 'queued', attempts: 1 },
      { id: 'j2', state: 'done', attempts: 0 },
    ]);
  });

  test('a job that keeps crashing the app stops at the retry limit, and says so in the audit', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', 1)`);
    for (let restart = 0; restart < 4; restart += 1) {
      initializeCrewTables(db);
      raw.exec(`UPDATE crew_job SET state = 'running', attempts = attempts + 1 WHERE id = 'j1' AND state = 'queued'`);
    }
    expect(raw.query(`SELECT state, attempts FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'dead', attempts: MAX_ATTEMPTS });
    const audits = raw.query(`SELECT hire_id, event, detail FROM crew_audit WHERE event = 'job-crash-limit'`).all() as { hire_id: string; detail: string }[];
    expect(audits).toHaveLength(1);
    expect(audits[0].hire_id).toBe('h');
    expect(JSON.parse(audits[0].detail)).toEqual({ jobId: 'j1', attempts: MAX_ATTEMPTS });
    expect(raw.query(`SELECT reply_owed FROM crew_job WHERE id = 'j1'`).get()).toEqual({ reply_owed: 1 });
  });

  test('a job requeued under the limit owes no reply, and an existing crew_job gains reply_owed', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_job (id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, epoch INTEGER NOT NULL, scope TEXT NOT NULL, requested_by TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', 1)`);
    initializeCrewTables(raw as unknown as Db);
    expect(raw.query(`SELECT state, reply_owed FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'queued', reply_owed: 0 });
  });

  test('an older crew_allow_rule gains scope in its key, and its rules hold for owner runs', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_allow_rule (hire_id TEXT NOT NULL, rule TEXT NOT NULL, raise_id TEXT DEFAULT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (hire_id, rule))`);
    raw.exec(`INSERT INTO crew_allow_rule (hire_id, rule, raise_id, created_at) VALUES ('h', 'Bash(gh pr view:*)', 'r', 5)`);
    initializeCrewTables(raw as unknown as Db);
    expect(raw.query(`SELECT hire_id, scope, rule, raise_id, created_at FROM crew_allow_rule`).all()).toEqual([{ hire_id: 'h', scope: 'owner', rule: 'Bash(gh pr view:*)', raise_id: 'r', created_at: 5 }]);
    raw.exec(`INSERT INTO crew_allow_rule (hire_id, scope, rule, created_at) VALUES ('h', 'circle', 'Bash(gh pr view:*)', 6)`);
    initializeCrewTables(raw as unknown as Db);
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_allow_rule`).get()).toEqual({ n: 2 });
  });

  test('a job a clean quit left running is queued again at start, never capped', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts, quit_clean) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', ${MAX_ATTEMPTS}, 1)`);
    initializeCrewTables(db);
    expect(raw.query(`SELECT state, attempts, reply_owed, quit_clean FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'queued', attempts: MAX_ATTEMPTS, reply_owed: 0, quit_clean: 0 });
    expect(raw.query(`SELECT 1 FROM crew_audit WHERE event = 'job-crash-limit'`).all()).toEqual([]);
  });

  test('a chat run that wrote waits for the owner at start; one that only read runs again, told it was stopped', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state, attempts, wrote) VALUES
      ('wrote', 'h', 'message', 1, 'owner', 'p', 'running', 1, 1),
      ('read', 'h', 'message', 1, 'owner', 'p', 'running', 1, 0),
      ('routine', 'h', 'routine', 1, 'owner', 'p', 'running', 1, 1)`);
    initializeCrewTables(db);
    const rows = raw.query(`SELECT id, state, resume_ask, resume_lead FROM crew_job ORDER BY id`).all();
    expect(rows).toEqual([
      { id: 'read', state: 'queued', resume_ask: 0, resume_lead: 'restart' },
      { id: 'routine', state: 'queued', resume_ask: 0, resume_lead: null },
      { id: 'wrote', state: 'parked', resume_ask: 1, resume_lead: null },
    ]);
  });

  test('a chat run that wrote and hit the crash limit is dead, not waiting for a resume', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts, wrote) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', ${MAX_ATTEMPTS}, 1)`);
    initializeCrewTables(db);
    expect(raw.query(`SELECT state, resume_ask FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'dead', resume_ask: 0 });
  });

  test('an existing crew_job and card log gain the resume and undo columns', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_job (id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, epoch INTEGER NOT NULL, scope TEXT NOT NULL, requested_by TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`);
    raw.exec(`CREATE TABLE crew_card_log (raise_id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, raised_at INTEGER NOT NULL)`);
    initializeCrewTables(raw as unknown as Db);
    expect(columns(raw, 'crew_job')).toEqual(expect.arrayContaining(['wrote', 'resume_lead', 'resume_ask']));
    expect(columns(raw, 'crew_card_log')).toContain('undo_bundle_id');
  });

  test('an existing crew_job gains quit_clean', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_job (id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, epoch INTEGER NOT NULL, scope TEXT NOT NULL, requested_by TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`);
    initializeCrewTables(raw as unknown as Db);
    expect(columns(raw, 'crew_job')).toContain('quit_clean');
  });

  test('an existing crew_job gains from_hire_id and tainted, defaulting to none and untainted', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_job (id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, epoch INTEGER NOT NULL, scope TEXT NOT NULL, requested_by TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state) VALUES ('j1', 'h', 1, 'owner', 'p', 'done')`);
    initializeCrewTables(raw as unknown as Db);
    expect(raw.query(`SELECT from_hire_id, tainted FROM crew_job WHERE id = 'j1'`).get()).toEqual({ from_hire_id: null, tainted: 0 });
  });

  test('a job left running while it waits on a card still parks, whatever its attempts', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts) VALUES ('j1', 'h', 1, 'owner', 'p', 'running', ${MAX_ATTEMPTS})`);
    raw.exec(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, state) VALUES ('c1', 'j1', 'h', 'chat:owner', 'owner', 'p', 'permission', 'waiting')`);
    initializeCrewTables(db);
    expect(raw.query(`SELECT state FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'parked' });
  });

  test('a fresh database takes build jobs, records builds and asks, and a job carries its askId', () => {
    const { raw } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by) VALUES ('j1', 'h', 'build', 1, 'owner', 'p')`);
    expect(() => raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by) VALUES ('j2', 'h', 'deploy', 1, 'owner', 'p')`)).toThrow();
    expect(columns(raw, 'crew_job')).toContain('ask_id');
    expect(columns(raw, 'crew_build')).toEqual(expect.arrayContaining(['id', 'hire_id', 'repo', 'issue', 'parent_thread', 'parent_inbound', 'requested_by', 'state', 'pr_urls', 'job_id']));
    expect(columns(raw, 'crew_ask')).toEqual(expect.arrayContaining(['id', 'hire_id', 'thread_key', 'scope', 'requested_by']));
    expect(() => raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state) VALUES ('b', 'h', 'o/r', 1, 'p', 'paused')`)).toThrow();
  });

  test('an existing crew_job without the build kind is rebuilt, keeping every row, column and index', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_job (
      id TEXT PRIMARY KEY, hire_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'routine', 'card')),
      epoch INTEGER NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('owner', 'circle')), requested_by TEXT NOT NULL,
      sender TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'parked', 'done', 'dead', 'dropped')),
      attempts INTEGER NOT NULL DEFAULT 0, quit_clean INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reply_owed INTEGER NOT NULL DEFAULT 0, from_hire_id TEXT DEFAULT NULL, tainted INTEGER NOT NULL DEFAULT 0)`);
    raw.exec(`CREATE INDEX idx_crew_job_hire_state ON crew_job(hire_id, state)`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text, state, from_hire_id, tainted) VALUES ('j1', 'h', 'routine', 3, 'circle', 'p', 'Ann', 'hi', 'done', 'f', 1)`);
    initializeCrewTables(raw as unknown as Db);
    initializeCrewTables(raw as unknown as Db);
    expect(raw.query(`SELECT kind, epoch, scope, sender, text, state, from_hire_id, tainted, ask_id FROM crew_job WHERE id = 'j1'`).get()).toEqual({
      kind: 'routine', epoch: 3, scope: 'circle', sender: 'Ann', text: 'hi', state: 'done', from_hire_id: 'f', tainted: 1, ask_id: null,
    });
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by) VALUES ('j2', 'h', 'build', 1, 'owner', 'p')`);
    expect(() => raw.exec(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by) VALUES ('j3', 'h', 1, 'everyone', 'p')`)).toThrow();
    const indexes = (raw.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'crew_job'`).all() as { name: string }[]).map((r) => r.name);
    expect(indexes).toContain('idx_crew_job_hire_state');
    const tables = (raw.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'crew_job%'`).all() as { name: string }[]).map((r) => r.name);
    expect(tables).toEqual(['crew_job']);
  });

  test('a build left running at restart has failed, and its job does not run again', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j1', 'h', 'build', 1, 'owner', 'p', 'running')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES ('b1', 'h', 'o/r', 7, 'p', 'running', 'j1')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state) VALUES ('b2', 'h', 'o/r', 8, 'p', 'done')`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j3', 'h', 'build', 1, 'owner', 'p', 'running')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES ('b3', 'h', 'o/r', 9, 'p', 'queued', 'j3')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state) VALUES ('b4', 'h', 'o/r', 10, 'p', 'queued')`);
    initializeCrewTables(db);
    const builds = raw.query(`SELECT id, state, report_owed FROM crew_build ORDER BY id`).all();
    expect(builds).toEqual([
      { id: 'b1', state: 'failed', report_owed: 1 },
      { id: 'b2', state: 'done', report_owed: 0 },
      { id: 'b3', state: 'failed', report_owed: 1 },
      { id: 'b4', state: 'queued', report_owed: 0 },
    ]);
    expect(raw.query(`SELECT state FROM crew_job WHERE id = 'j1'`).get()).toEqual({ state: 'dead' });
  });

  test('a resumed build queued again at restart has failed, and its job does not run; an approved build waiting for a slot still runs', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j1', 'h', 'build', 1, 'owner', 'p', 'queued')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES ('j1', 'h', 'o/r', 7, 'p', 'running', 'j1')`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j2', 'h', 'build', 1, 'owner', 'p', 'queued')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES ('j2', 'h', 'o/r', 8, 'p', 'queued', 'j2')`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j3', 'h', 'message', 1, 'owner', 'p', 'queued')`);
    initializeCrewTables(db);
    expect(raw.query(`SELECT id, state, report_owed FROM crew_build ORDER BY id`).all()).toEqual([
      { id: 'j1', state: 'failed', report_owed: 1 },
      { id: 'j2', state: 'queued', report_owed: 0 },
    ]);
    expect(raw.query(`SELECT id, state FROM crew_job ORDER BY id`).all()).toEqual([{ id: 'j1', state: 'dead' }, { id: 'j2', state: 'queued' }, { id: 'j3', state: 'queued' }]);
  });

  test('a build parked on a card at restart has failed, and neither its job nor its card can resume it', () => {
    const { raw, db } = crewDb();
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j1', 'h', 'build', 1, 'owner', 'p', 'parked')`);
    raw.exec(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES ('j1', 'h', 'o/r', 7, 'p', 'running', 'j1')`);
    raw.exec(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state) VALUES ('j2', 'h', 'message', 1, 'owner', 'p', 'parked')`);
    for (const [raise, job, state] of [['r1', 'j1', 'parked'], ['r2', 'j1', 'waiting'], ['r3', 'j2', 'parked'], ['r4', 'j1', 'decided']]) {
      raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, tool, state) VALUES (?, ?, 'h', 't', 'owner', 'p', 'permission', 'Bash', ?)`).run(raise, job, state);
    }
    initializeCrewTables(db);
    expect(raw.query(`SELECT state, report_owed FROM crew_build WHERE id = 'j1'`).get()).toEqual({ state: 'failed', report_owed: 2 });
    expect(raw.query(`SELECT id, state FROM crew_job ORDER BY id`).all()).toEqual([{ id: 'j1', state: 'dead' }, { id: 'j2', state: 'parked' }]);
    expect(raw.query(`SELECT raise_id, state FROM crew_card ORDER BY raise_id`).all()).toEqual([
      { raise_id: 'r1', state: 'closed' },
      { raise_id: 'r2', state: 'closed' },
      { raise_id: 'r3', state: 'parked' },
      { raise_id: 'r4', state: 'decided' },
    ]);
  });

  test('an existing crew_build gains report_owed', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE claude_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL UNIQUE, email TEXT)`);
    raw.exec(`CREATE TABLE crew_build (id TEXT PRIMARY KEY, hire_id TEXT NOT NULL, repo TEXT NOT NULL, issue INTEGER NOT NULL, job_id TEXT DEFAULT NULL, requested_by TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', ended_at INTEGER DEFAULT NULL)`);
    initializeCrewTables(raw as unknown as Db);
    expect(columns(raw, 'crew_build')).toContain('report_owed');
  });

  test('database.ts calls the crew initializer', async () => {
    const source = await Bun.file(new URL('../../database.ts', import.meta.url)).text();
    expect(source).toContain('initializeCrewTables(db)');
    expect(CREW_TABLES_SQL).toContain('crew_outbox_local');
  });
});
