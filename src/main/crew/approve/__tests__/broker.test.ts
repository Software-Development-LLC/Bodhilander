import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { ApproveBroker, buildInput, CARD_HOLD_MS, decisionText, deployDecisionText, DENIED_MESSAGE, PARKED_MESSAGE, UNRAISED_MESSAGE, inputHash, permissionSummary, repliedMessage, REQUEST_NEEDS_WORDS, REQUEST_NOTED, MAX_REQUESTED } = await import('../broker');
const { TAINTED_WORDS } = await import('../card');
const { allowRules, addAllowRule } = await import('../rules');
const { MAX_ALLOW_RULES } = await import('../always-allow');
import type { CardRaise } from '../broker';
import type { CardDecisionFrame } from '../../protocol';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { clearCloneTaint, markTainted } from '../../taint';
import { initializeCrewTables } from '../../crew-tables-sql';
import { resolveWriteRoots } from '../write-roots';

const RUN = { jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner' as const, requestedBy: PERSON };

function setup(raises = true, choices = false) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 3, 'owner', ?, 'hi', 'running')`).run(RUN.jobId, HIRE, PERSON);
  const raised: [string, string, CardRaise][] = [];
  const parked: string[] = [];
  const timers: (() => void)[] = [];
  let ids = 0;
  const broker = new ApproveBroker({
    db,
    raiseCard: (jobId, raiseId, raise) => (raises && raised.push([jobId, raiseId, raise]), raises),
    park: (jobId) => parked.push(jobId),
    choices: () => choices,
    newId: () => uuid(100 + ++ids),
    setTimer: (fn) => (timers.push(fn), timers.length),
    clearTimer: () => {},
  });
  const decision = (raiseId: string, d: 'approved' | 'denied', id = uuid(200)): CardDecisionFrame => ({
    type: 'card_decision', id, hireId: HIRE, epoch: 3, raiseId, decision: d, decidedBy: PERSON,
  });
  return { raw, db, broker, raised, parked, timers, decision };
}

const ASK = { tool_name: 'WebFetch', input: { url: 'https://example.com' }, tool_use_id: 'tu-1' };

describe('approve broker', () => {
  test("a card job's reply answers the message that parked first, through a card raised by a card run", () => {
    const t = setup();
    const card = t.raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, state, decision_job_id) VALUES (?, ?, ?, 'chat:owner', 'owner', ?, 'permission', 'decided', ?)`);
    card.run(uuid(10), uuid(1), HIRE, PERSON, uuid(2));
    card.run(uuid(11), uuid(2), HIRE, PERSON, uuid(3));
    expect(t.broker.replyIdOf(uuid(3))).toBe(uuid(1));
    expect(t.broker.replyIdOf(uuid(2))).toBe(uuid(1));
    expect(t.broker.replyIdOf(uuid(1))).toBe(uuid(1));
    card.run(uuid(12), uuid(3), HIRE, PERSON, uuid(1));
    expect([uuid(1), uuid(2), uuid(3)]).toContain(t.broker.replyIdOf(uuid(1)));
  });

  test('a request raises a permission card with the tool and its input, tainted as the thread is', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    void t.broker.ask(RUN, ASK);
    expect(t.raised).toHaveLength(1);
    const [jobId, , raise] = t.raised[0];
    expect(jobId).toBe(RUN.jobId);
    expect(raise).toEqual({
      kind: 'permission',
      payload: { tool: 'WebFetch', summary: 'Use WebFetch\nThe hire didn\'t say why. Reply in words to ask.\nCommand: WebFetch {"url":"https://example.com"}' },
      tainted: true,
    });
  });

  test('a Bash call is allowed without a card, because the sandbox binds it whatever the owner says', async () => {
    const t = setup();
    const bash = { tool_name: 'Bash', input: { command: 'for r in a b; do gh issue list -R o/$r; done' }, tool_use_id: 'tu-2' };
    expect(await t.broker.ask(RUN, bash)).toEqual({ behavior: 'allow', updatedInput: bash.input });
    expect(t.raised).toEqual([]);
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
    expect(t.raw.query(`SELECT event, detail FROM crew_audit WHERE hire_id = ?`).all(HIRE)).toEqual([{ event: 'permission-auto', detail: JSON.stringify({ jobId: RUN.jobId, tool: 'Bash' }) }]);
  });

  test("a file write inside a clean run's writable roots is allowed without a card; outside raises one", async () => {
    const t = setup();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      const inside = { tool_name: 'Write', input: { file_path: path.join(root, 'triage', 'a.md'), content: 'x' } };
      expect(await t.broker.ask(run, inside)).toEqual({ behavior: 'allow', updatedInput: inside.input });
      expect(t.raised).toEqual([]);
      expect(t.raw.query(`SELECT event, detail FROM crew_audit WHERE hire_id = ? AND event LIKE 'permission%'`).all(HIRE)).toEqual([
        { event: 'permission-auto', detail: JSON.stringify({ jobId: RUN.jobId, tool: 'Write', path: inside.input.file_path }) },
      ]);
      void t.broker.ask(run, { tool_name: 'Write', input: { file_path: path.join(os.tmpdir(), 'elsewhere.md'), content: 'x' } });
      void t.broker.ask(RUN, inside);
      expect(t.raised).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a tainted run keeps the card for a file write inside its writable roots', () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      for (const tool_name of ['Write', 'Edit']) void t.broker.ask(run, { tool_name, input: { file_path: path.join(root, 'a.md'), content: 'x', old_string: 'a', new_string: 'b' } });
      expect(t.raised.map(([, , r]) => [r.payload.tool, r.tainted])).toEqual([['Write', true], ['Edit', true]]);
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'permission-auto'`).get()).toEqual({ n: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a write allowed by the roots audits the path it names, cut like the other audit fields", async () => {
    const t = setup();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      const notebook = path.join(root, `${'n'.repeat(240)}.ipynb`);
      expect((await t.broker.ask(run, { tool_name: 'NotebookEdit', input: { notebook_path: notebook, new_source: 'x' } })).behavior).toBe('allow');
      const rows = t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'permission-auto'`).all() as { detail: string }[];
      expect(rows.map((r) => JSON.parse(r.detail))).toEqual([{ jobId: RUN.jobId, tool: 'NotebookEdit', path: notebook.slice(0, 200) }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("another thread's taint marks the hire's clones, so a write inside the roots still raises the card", () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:other', 'issue-body');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      void t.broker.ask(run, { tool_name: 'Write', input: { file_path: path.join(root, 'x', 'file'), content: 'x' } });
      expect(t.raised.map(([, , r]) => r.payload.tool)).toEqual(['Write']);
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'permission-auto'`).get()).toEqual({ n: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a tainted thread keeps the card after its clones were re-made', () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    clearCloneTaint(t.db, HIRE);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      void t.broker.ask(run, { tool_name: 'Write', input: { file_path: path.join(root, 'a.md'), content: 'x' } });
      expect(t.raised.map(([, , r]) => [r.payload.tool, r.tainted])).toEqual([['Write', true]]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('the roots are checked when asked: a path made a symlink out after the answer was allowed then, and only the next ask sees it', async () => {
    const t = setup();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-'));
    const away = fs.mkdtempSync(path.join(os.tmpdir(), 'brk-away-'));
    try {
      const run = { ...RUN, writable: () => resolveWriteRoots({ allow: [root], deny: [] }) };
      const ask = { tool_name: 'Write', input: { file_path: path.join(root, 'x', 'evil.plist'), content: 'x' } };
      expect(await t.broker.ask(run, ask)).toEqual({ behavior: 'allow', updatedInput: ask.input });
      fs.symlinkSync(away, path.join(root, 'x'));
      void t.broker.ask(run, ask);
      expect(t.raised).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(away, { recursive: true, force: true });
    }
  });

  test('a Bash call asking to leave the sandbox still raises a card', () => {
    const t = setup();
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'gh auth status', dangerouslyDisableSandbox: true } });
    expect(t.raised).toHaveLength(1);
  });

  test('any sandbox flag but absent or false raises a card', () => {
    for (const flag of ['true', 1, {}, null]) {
      const t = setup();
      void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'gh auth status', dangerouslyDisableSandbox: flag } });
      expect(t.raised).toHaveLength(1);
    }
    const t = setup();
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'gh auth status', dangerouslyDisableSandbox: false } });
    expect(t.raised).toHaveLength(0);
  });

  test('a decision inside the hold answers the call: approved allows the same input, denied refuses', async () => {
    const t = setup();
    const allowed = t.broker.ask(RUN, ASK);
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe('answered');
    expect(await allowed).toEqual({ behavior: 'allow', updatedInput: { url: 'https://example.com' } });
    const denied = t.broker.ask(RUN, ASK);
    t.broker.decide(t.decision(uuid(102), 'denied', uuid(201)));
    expect(await denied).toEqual({ behavior: 'deny', message: DENIED_MESSAGE });
    expect(t.parked).toEqual([]);
  });

  test('120 s without a decision parks the run and tells the model to stop', async () => {
    const t = setup();
    expect(CARD_HOLD_MS).toBe(120_000);
    const answer = t.broker.ask(RUN, ASK);
    t.timers[0]();
    expect(await answer).toEqual({ behavior: 'deny', message: PARKED_MESSAGE });
    expect(t.parked).toEqual([RUN.jobId]);
    const card = t.raw.query(`SELECT state FROM crew_card`).get() as { state: string };
    expect(card.state).toBe('parked');
  });

  test('a later decision resumes the parked job as a card job on its thread and scope, once', async () => {
    const t = setup();
    const answer = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await answer;
    t.raw.query(`UPDATE crew_job SET state = 'parked' WHERE id = ?`).run(RUN.jobId);
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe('job');
    const job = t.raw.query(`SELECT kind, scope, epoch, requested_by, state, text FROM crew_job WHERE id = ?`).get(uuid(200)) as Record<string, unknown>;
    expect(job).toMatchObject({ kind: 'card', scope: 'owner', epoch: 3, requested_by: PERSON, state: 'queued' });
    expect(String(job.text)).toContain('approved');
    expect((t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(RUN.jobId) as { state: string }).state).toBe('done');
    expect(t.broker.threadOf(uuid(200))).toBe('chat:owner');
    expect(t.broker.decide(t.decision(uuid(101), 'approved', uuid(202)))).toBeNull();
  });

  test('a decision that arrives before the parked run exits still closes its job, so nothing is left parked', async () => {
    const t = setup();
    const answer = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await answer;
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe('job');
    expect((t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(RUN.jobId) as { state: string }).state).toBe('done');
    t.raw.query(`UPDATE crew_job SET state = 'parked' WHERE id = ? AND state IN ('running', 'queued')`).run(RUN.jobId);
    expect((t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(RUN.jobId) as { state: string }).state).toBe('done');
  });

  test('a restart while a run waits on a card parks the job, so the decision resumes it once and nothing re-runs it', () => {
    const t = setup();
    void t.broker.ask(RUN, ASK);
    initializeCrewTables(t.db);
    expect(t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(RUN.jobId)).toEqual({ state: 'parked' });
    expect(t.raw.query(`SELECT state FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'parked' });
    const fresh = new ApproveBroker({ db: t.db, raiseCard: () => true, park: () => {} });
    expect(fresh.decide(t.decision(uuid(101), 'approved'))).toBe('job');
    const states = t.raw.query(`SELECT id, state FROM crew_job ORDER BY id`).all();
    expect(states).toEqual([{ id: RUN.jobId, state: 'done' }, { id: uuid(200), state: 'queued' }]);
  });

  test('the resumed run repeating the approved call is allowed without a second card, and only once', async () => {
    const t = setup();
    const first = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await first;
    t.broker.decide(t.decision(uuid(101), 'approved'));
    const resumed = { ...RUN, jobId: uuid(200) };
    expect(await t.broker.ask(resumed, ASK)).toEqual({ behavior: 'allow', updatedInput: { url: 'https://example.com' } });
    expect(t.raised).toHaveLength(1);
    void t.broker.ask(resumed, ASK);
    expect(t.raised).toHaveLength(2);
  });

  test('an approval after a park is spent only by the run it resumes, never by a later job on the thread', async () => {
    const t = setup();
    const first = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await first;
    t.broker.decide(t.decision(uuid(101), 'approved'));
    void t.broker.ask({ ...RUN, jobId: uuid(300) }, ASK);
    expect(t.raised).toHaveLength(2);
  });

  test('a denied decision after a park grants nothing', async () => {
    const t = setup();
    const first = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await first;
    t.broker.decide(t.decision(uuid(101), 'denied'));
    void t.broker.ask({ ...RUN, jobId: uuid(200) }, ASK);
    expect(t.raised).toHaveLength(2);
  });

  test('a card that cannot be raised refuses at once and leaves no card row', async () => {
    const t = setup(false);
    expect(await t.broker.ask(RUN, ASK)).toEqual({ behavior: 'deny', message: UNRAISED_MESSAGE });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
  });

  test('an unknown raise id, or another hire, is ignored and audited', () => {
    const t = setup();
    void t.broker.ask(RUN, ASK);
    expect(t.broker.decide({ ...t.decision(uuid(101), 'approved'), hireId: uuid(9) })).toBeNull();
    expect(t.broker.decide(t.decision(uuid(999), 'approved'))).toBeNull();
    const n = t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-decision-ignored'`).get() as { n: number };
    expect(n.n).toBe(2);
  });

  test('the grant is keyed to the exact input', () => {
    expect(inputHash('Bash', { command: 'a' })).not.toBe(inputHash('Bash', { command: 'b' }));
  });

  test('a refused raise answers the waiting call at once and removes its card', async () => {
    const t = setup();
    const answer = t.broker.ask(RUN, ASK);
    expect(t.broker.waitingFor(RUN.jobId)).toBe(true);
    expect(t.broker.refused(uuid(101))).toBe(true);
    expect(await answer).toEqual({ behavior: 'deny', message: UNRAISED_MESSAGE });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
    expect(t.broker.waitingFor(RUN.jobId)).toBe(false);
    expect(t.broker.refused(uuid(101))).toBe(false);
  });

  test('a decision for a card whose job the fence dropped makes no card job, and closes the card', async () => {
    const t = setup();
    const answer = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await answer;
    t.raw.query(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(RUN.jobId);
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBeNull();
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_job WHERE kind = 'card'`).get()).toEqual({ n: 0 });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-decision-fenced'`).get()).toEqual({ n: 1 });
    expect(t.raw.query(`SELECT state, decision FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'closed', decision: 'approved' });
  });

  test('a run that ends some other way while its card waits closes the card, so a late decision makes no second reply', async () => {
    const t = setup();
    const call = t.broker.ask(RUN, ASK);
    t.broker.release(RUN.jobId, 'done');
    expect(await call).toEqual({ behavior: 'deny', message: PARKED_MESSAGE });
    expect(t.raw.query(`SELECT state FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'closed' });
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe(null);
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_job WHERE kind = 'card'`).get()).toEqual({ n: 0 });
  });

  test('a run parked on its card keeps the card open for the decision', async () => {
    const t = setup();
    void t.broker.ask(RUN, ASK);
    t.broker.release(RUN.jobId, 'parked');
    expect(t.raw.query(`SELECT state FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'parked' });
  });

  test('a raise that throws refuses at once and leaves no card row', async () => {
    const t = setup();
    const broker = new ApproveBroker({
      db: t.db,
      raiseCard: () => {
        throw new Error('malformed');
      },
      park: () => {},
      newId: () => uuid(300),
      setTimer: () => 0,
      clearTimer: () => {},
    });
    expect(await broker.ask(RUN, ASK)).toEqual({ behavior: 'deny', message: UNRAISED_MESSAGE });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
    expect(broker.waitingFor(RUN.jobId)).toBe(false);
  });

  test('a long summary never ends on half an emoji', () => {
    const summary = permissionSummary('T', { a: `${'x'.repeat(3990)}${'😀'.repeat(20)}` });
    expect(summary.isWellFormed()).toBe(true);
  });
});

describe('a build parked on a permission card', () => {
  test('resumes as itself with the decision as its next turn, never as a chat card job', async () => {
    for (const exited of [true, false]) {
      const t = setup();
      t.raw.query(`UPDATE crew_job SET kind = 'build' WHERE id = ?`).run(RUN.jobId);
      t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by, job_id, state) VALUES (?, ?, 'acme/app', 3, 'w', ?, ?, 'running')`).run(RUN.jobId, HIRE, PERSON, RUN.jobId);
      const answer = t.broker.ask({ ...RUN, threadKey: `build:${RUN.jobId}` }, ASK);
      t.timers[0]();
      await answer;
      if (exited) t.raw.query(`UPDATE crew_job SET state = 'parked' WHERE id = ?`).run(RUN.jobId);
      expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe('job');
      const resumed = t.raw.query(`SELECT kind, state, text FROM crew_job WHERE id = ?`).get(RUN.jobId) as Record<string, string>;
      expect([exited, resumed.kind, resumed.state]).toEqual([exited, 'build', 'queued']);
      expect(resumed.text).toBe(decisionText('WebFetch', 'approved'));
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_job`).get()).toEqual({ n: 1 });
      expect(t.raw.query(`SELECT state, decision FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'decided', decision: 'approved' });
      expect(t.broker.decide(t.decision(uuid(101), 'denied', uuid(202)))).toBeNull();
    }
  });

  test('a decision for a build that has already ended is audited and never resumes it', async () => {
    for (const ended of ['failed', 'stopped', 'timed_out', 'done', 'queued']) {
      const t = setup();
      t.raw.query(`UPDATE crew_job SET kind = 'build' WHERE id = ?`).run(RUN.jobId);
      t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by, job_id, state) VALUES (?, ?, 'acme/app', 3, 'w', ?, ?, ?)`).run(RUN.jobId, HIRE, PERSON, RUN.jobId, ended);
      const answer = t.broker.ask({ ...RUN, threadKey: `build:${RUN.jobId}` }, ASK);
      t.timers[0]();
      await answer;
      t.raw.query(`UPDATE crew_job SET state = 'parked' WHERE id = ?`).run(RUN.jobId);
      expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBeNull();
      expect(t.raw.query(`SELECT state, text FROM crew_job WHERE id = ?`).get(RUN.jobId)).not.toMatchObject({ state: 'queued' });
      expect(t.raw.query(`SELECT state FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ state: 'closed' });
      expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'build-decision-ignored'`).all()).toEqual([{ detail: JSON.stringify({ raiseId: uuid(101), decision: 'approved' }) }]);
    }
  });
});

describe('decisions on grant, needs_you and build cards', () => {
  const card = (t: ReturnType<typeof setup>, raiseId: string, kind: string, label: string) =>
    t.raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, tool, state) VALUES (?, ?, ?, 'chat:owner', 'owner', ?, ?, ?, 'parked')`)
      .run(raiseId, RUN.jobId, HIRE, PERSON, kind, label);
  const job = (t: ReturnType<typeof setup>, id: string) => t.raw.query(`SELECT kind, scope, text, state FROM crew_job WHERE id = ?`).get(id) as Record<string, string> | null;

  test('a needs_you answer resumes the thread with the choice and the words, and leaves the raising run alone', () => {
    const t = setup();
    card(t, uuid(10), 'needs_you', 'Sign the form');
    expect(t.broker.decide({ ...t.decision(uuid(10), 'approved'), choice: 'reply', text: 'Signed and sent' })).toBe('job');
    expect(job(t, uuid(200))).toEqual({ kind: 'card', scope: 'owner', state: 'queued', text: 'The owner answered your task "Sign the form": Signed and sent' });
    expect(t.broker.threadOf(uuid(200))).toBe('chat:owner');
    expect(job(t, RUN.jobId)?.state).toBe('running');
  });

  test('done and cant read as such', () => {
    const t = setup();
    card(t, uuid(10), 'needs_you', 'Call the vendor');
    card(t, uuid(11), 'needs_you', 'Sign');
    t.broker.decide({ ...t.decision(uuid(10), 'approved', uuid(201)), choice: 'done' });
    t.broker.decide({ ...t.decision(uuid(11), 'denied', uuid(202)), choice: 'cant' });
    expect(job(t, uuid(201))?.text).toBe('The owner did your task "Call the vendor".');
    expect(job(t, uuid(202))?.text).toBe('The owner can\'t do your task "Sign".');
  });

  test('a grant decision tells the thread which repos', () => {
    const t = setup();
    card(t, uuid(10), 'grant', 'acme/app, acme/lib');
    t.broker.decide(t.decision(uuid(10), 'approved', uuid(201)));
    card(t, uuid(11), 'grant', 'acme/x');
    t.broker.decide({ ...t.decision(uuid(11), 'denied', uuid(202)), text: 'not yours' });
    expect(job(t, uuid(201))?.text).toBe('The owner gave you access to acme/app, acme/lib. Carry on.');
    expect(job(t, uuid(202))?.text).toBe('The owner did not give you access to acme/x. They said: not yours');
  });

  test('an approved build queues a build job under the build id; a denied one stops it and tells the thread', () => {
    const t = setup();
    const build = t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by) VALUES (?, ?, 'acme/app', ?, 'w', ?)`);
    card(t, uuid(10), 'build', 'acme/app#4');
    build.run(uuid(10), HIRE, 4, PERSON);
    expect(t.broker.decide(t.decision(uuid(10), 'approved', uuid(201)))).toBe('job');
    expect(job(t, uuid(10))).toEqual({ kind: 'build', scope: 'owner', state: 'queued', text: buildInput('acme/app', 4, 'w') });
    expect(buildInput('acme/app', 4, 'w')).toContain('<untrusted-content');
    expect(t.raw.query(`SELECT job_id, state FROM crew_build WHERE id = ?`).get(uuid(10))).toEqual({ job_id: uuid(10), state: 'queued' });
    expect(job(t, uuid(201))).toBeNull();

    card(t, uuid(11), 'build', 'acme/app#5');
    build.run(uuid(11), HIRE, 5, PERSON);
    t.broker.decide(t.decision(uuid(11), 'denied', uuid(202)));
    expect(t.raw.query(`SELECT state FROM crew_build WHERE id = ?`).get(uuid(11))).toEqual({ state: 'stopped' });
    expect(job(t, uuid(202))?.text).toBe('The owner declined the build of acme/app#5.');
  });

  test('a build card is decided from its build row even when the chat job that raised it was dropped', () => {
    const t = setup();
    t.raw.query(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(RUN.jobId);
    const build = t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by) VALUES (?, ?, 'acme/app', ?, 'w', ?)`);
    card(t, uuid(10), 'build', 'acme/app#4');
    build.run(uuid(10), HIRE, 4, PERSON);
    expect(t.broker.decide(t.decision(uuid(10), 'approved', uuid(201)))).toBe('job');
    expect(job(t, uuid(10))).toMatchObject({ kind: 'build', state: 'queued' });
    card(t, uuid(11), 'build', 'acme/app#5');
    build.run(uuid(11), HIRE, 5, PERSON);
    expect(t.broker.decide(t.decision(uuid(11), 'denied', uuid(202)))).toBe('job');
    expect(t.raw.query(`SELECT state FROM crew_build WHERE id = ?`).get(uuid(11))).toEqual({ state: 'stopped' });
    expect(job(t, uuid(202))?.text).toBe('The owner declined the build of acme/app#5.');
    card(t, uuid(12), 'grant', 'acme/x');
    expect(t.broker.decide(t.decision(uuid(12), 'approved', uuid(203)))).toBeNull();
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-decision-fenced'`).get()).toEqual({ n: 1 });
  });

  test('a decision on a build no longer waiting changes nothing and is audited', () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by, state) VALUES (?, ?, 'acme/app', 4, 'w', ?, 'stopped')`).run(uuid(13), HIRE, PERSON);
    card(t, uuid(13), 'build', 'acme/app#4');
    expect(t.broker.decide(t.decision(uuid(13), 'approved', uuid(203)))).toBeNull();
    expect(job(t, uuid(13))).toBeNull();
    expect(job(t, uuid(203))).toBeNull();
    expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'build-decision-ignored'`).all()).toEqual([{ detail: JSON.stringify({ raiseId: uuid(13), decision: 'approved' }) }]);
  });

  test('a build card the Hub refuses stops its build, and one already running is left alone', () => {
    const t = setup();
    const build = t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by) VALUES (?, ?, 'acme/app', ?, 'w', ?)`);
    card(t, uuid(12), 'build', 'acme/app#6');
    build.run(uuid(12), HIRE, 6, PERSON);
    expect(t.broker.refused(uuid(12))).toBe(true);
    expect(t.raw.query(`SELECT state FROM crew_build WHERE id = ?`).get(uuid(12))).toEqual({ state: 'stopped' });
    card(t, uuid(13), 'build', 'acme/app#7');
    build.run(uuid(13), HIRE, 7, PERSON);
    t.raw.query(`UPDATE crew_build SET job_id = id, state = 'running' WHERE id = ?`).run(uuid(13));
    t.broker.refused(uuid(13));
    expect(t.raw.query(`SELECT state FROM crew_build WHERE id = ?`).get(uuid(13))).toEqual({ state: 'running' });
  });

  test('an approval that arrives after the build card expired here starts nothing', async () => {
    const { expireStaleBuilds } = await import('../../run/build');
    const t = setup();
    card(t, uuid(14), 'build', 'acme/app#8');
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, why, requested_by, created_at) VALUES (?, ?, 'acme/app', 8, 'w', ?, '2020-01-01 00:00:00')`).run(uuid(14), HIRE, PERSON);
    const hub = { sendAudit: () => 'a', sendMessage: () => true, owner: () => ({ name: 'Owner', upn: 'owner@bodhi.test' }) };
    expect(expireStaleBuilds(t.db, hub, Date.now())).toBe(1);
    expect(t.broker.decide(t.decision(uuid(14), 'approved', uuid(203)))).toBeNull();
    expect(job(t, uuid(14))).toBeNull();
    expect(job(t, uuid(203))).toBeNull();
    expect(t.raw.query(`SELECT job_id, state FROM crew_build WHERE id = ?`).get(uuid(14))).toEqual({ job_id: null, state: 'stopped' });
  });

  describe('deploy cards', () => {
    const label = 'deploy.yml on acme/app at development';

    test('an approval says the Hub dispatched it and a person still approves the run', () => {
      const t = setup();
      card(t, uuid(20), 'deploy', label);
      expect(t.broker.decide(t.decision(uuid(20), 'approved', uuid(210)))).toBe('job');
      const text = job(t, uuid(210))?.text ?? '';
      expect(text).toBe(`The owner approved the deploy of ${label}, and the Hub dispatched it; you did not. The crew environment reviewer still approves the run on GitHub, so say it is waiting on them until it succeeds.`);
      expect(text).not.toContain('gh workflow run');
      expect(job(t, RUN.jobId)?.state).toBe('running');
    });

    test('an approval with text is an unknown outcome: the run may be queued, so check Actions before asking again', () => {
      const t = setup();
      card(t, uuid(24), 'deploy', label);
      expect(t.broker.decide({ ...t.decision(uuid(24), 'approved', uuid(214)), text: 'GitHub answered 502.' })).toBe('job');
      const text = job(t, uuid(214))?.text ?? '';
      expect(text).toBe(`The owner approved the deploy of ${label}, but the Hub could not confirm whether it dispatched it, so it may already be queued or running: GitHub answered 502. Check the repo's Actions runs before raising another deploy card, and tell the owner what you find.`);
      expect(text).not.toContain('Nothing is running');
      expect(text).not.toContain('Nothing was dispatched');
      expect(deployDecisionText(label, { decision: 'approved', text: '' })).toBe(deployDecisionText(label, { decision: 'approved' }));
    });

    test("a denial with text is the Hub's failed dispatch, and its text says why", () => {
      const t = setup();
      card(t, uuid(21), 'deploy', label);
      t.broker.decide({ ...t.decision(uuid(21), 'denied', uuid(211)), text: 'GitHub answered 422: Workflow does not have a workflow_dispatch trigger.' });
      expect(job(t, uuid(211))?.text).toBe(`The owner approved the deploy of ${label}, but the Hub did not dispatch it: GitHub answered 422: Workflow does not have a workflow_dispatch trigger. Nothing is running; tell the owner why.`);
    });

    test('a deploy card whose raising job was dropped still tells the hire its outcome, on its thread', () => {
      const t = setup();
      card(t, uuid(25), 'deploy', label);
      t.raw.query(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(RUN.jobId);
      expect(t.broker.decide({ ...t.decision(uuid(25), 'approved', uuid(215)), text: 'GitHub answered 502.' })).toBe('job');
      expect(job(t, uuid(215))?.text).toBe(deployDecisionText(label, { decision: 'approved', text: 'GitHub answered 502.' }));
      expect(t.broker.threadOf(uuid(215))).toBe(RUN.threadKey);
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-decision-fenced'`).get()).toEqual({ n: 0 });
    });

    test('a denial with no text is the owner declining', () => {
      const t = setup();
      card(t, uuid(22), 'deploy', label);
      t.broker.decide(t.decision(uuid(22), 'denied', uuid(212)));
      expect(job(t, uuid(212))?.text).toBe(`The owner declined the deploy of ${label}. Nothing was dispatched.`);
    });

    test('a refused raise answers the waiting call and leaves no card', () => {
      const t = setup();
      card(t, uuid(23), 'deploy', label);
      expect(t.broker.refused(uuid(23))).toBe(true);
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card WHERE raise_id = ?`).get(uuid(23))).toEqual({ n: 0 });
    });
  });
});

describe('permission card choices', () => {
  const GH = (n: number, extra = '') => ({ tool_name: 'Bash', input: { command: `gh pr view ${n}${extra}`, dangerouslyDisableSandbox: true } });
  const choose = (t: ReturnType<typeof setup>, raiseId: string, decision: 'approved' | 'denied', choice?: string, text?: string, id = uuid(200)): CardDecisionFrame => ({
    ...t.decision(raiseId, decision, id),
    ...(choice ? { choice: choice as CardDecisionFrame['choice'] } : {}),
    ...(text ? { text } : {}),
  });
  const summaryOf = (t: ReturnType<typeof setup>, i = 0) => (t.raised[i][2].payload as { summary: string }).summary;

  test('with choices the card offers the Always rule and the chat rule in plain words; without them it offers neither', () => {
    const t = setup(true, true);
    void t.broker.ask(RUN, GH(12));
    expect(summaryOf(t)).toBe(
      "Run a command: gh\nThe hire didn't say why. Reply in words to ask.\nAlways allow would add Bash(gh pr view:*)\nAllow for this chat would allow Bash(gh pr view:*)\nCommand: gh pr view 12",
    );
    expect(t.raw.query(`SELECT rule, chat_rule FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ rule: 'Bash(gh pr view:*)', chat_rule: 'Bash(gh pr view:*)' });
    expect(t.raised[0][2].payload).toEqual({ tool: 'Bash', summary: summaryOf(t) });
    const old = setup(true, false);
    void old.broker.ask(RUN, GH(12));
    expect(summaryOf(old)).not.toContain('Always allow');
    expect(old.raw.query(`SELECT rule, chat_rule FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ rule: null, chat_rule: null });
  });

  test('Always allow keeps the rule on this machine, and a later call it covers runs without a card', async () => {
    const t = setup(true, true);
    const first = t.broker.ask(RUN, GH(12));
    expect(t.broker.decide(choose(t, uuid(101), 'approved', 'always'))).toBe('answered');
    expect((await first).behavior).toBe('allow');
    expect(allowRules(t.db, HIRE)).toEqual(['Bash(gh pr view:*)']);
    expect(await t.broker.ask({ ...RUN, threadKey: 'chat:other' }, GH(13))).toEqual({ behavior: 'allow', updatedInput: GH(13).input });
    expect(t.raised).toHaveLength(1);
    void t.broker.ask(RUN, GH(14, '; rm -rf x'));
    expect(t.raised).toHaveLength(2);
  });

  test('an Always chosen in an owner run is not matched in a circle run', async () => {
    const t = setup(true, true);
    const first = t.broker.ask(RUN, GH(12));
    t.broker.decide(choose(t, uuid(101), 'approved', 'always'));
    expect((await first).behavior).toBe('allow');
    expect((await t.broker.ask(RUN, GH(13))).behavior).toBe('allow');
    expect(t.raised).toHaveLength(1);
    void t.broker.ask({ ...RUN, scope: 'circle' }, GH(14));
    expect(t.raised).toHaveLength(2);
  });

  test('an Always chosen in a circle run is kept for circle runs, and is not matched in an owner run', async () => {
    const t = setup(true, true);
    const circle = { ...RUN, scope: 'circle' as const };
    const first = t.broker.ask(circle, GH(12));
    t.broker.decide(choose(t, uuid(101), 'approved', 'always'));
    expect((await first).behavior).toBe('allow');
    expect(t.raw.query(`SELECT scope, rule FROM crew_allow_rule WHERE hire_id = ?`).all(HIRE)).toEqual([{ scope: 'circle', rule: 'Bash(gh pr view:*)' }]);
    expect((await t.broker.ask(circle, GH(13))).behavior).toBe('allow');
    expect(t.raised).toHaveLength(1);
    void t.broker.ask(RUN, GH(14));
    expect(t.raised).toHaveLength(2);
  });

  test('Allow for this chat keeps the rule for its thread alone', async () => {
    const t = setup(true, true);
    const first = t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'ls src', dangerouslyDisableSandbox: true } });
    expect(t.broker.decide(choose(t, uuid(101), 'approved', 'chat'))).toBe('answered');
    expect((await first).behavior).toBe('allow');
    expect(allowRules(t.db, HIRE)).toEqual([]);
    expect((await t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'ls src', dangerouslyDisableSandbox: true } })).behavior).toBe('allow');
    expect(t.raised).toHaveLength(1);
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'ls src lib', dangerouslyDisableSandbox: true } });
    expect(t.raised).toHaveLength(2);
    void t.broker.ask({ ...RUN, threadKey: 'chat:other' }, { tool_name: 'Bash', input: { command: 'ls src', dangerouslyDisableSandbox: true } });
    expect(t.raised).toHaveLength(3);
  });

  test('Allow once, or no choice, keeps nothing', async () => {
    for (const choice of ['once', undefined]) {
      const t = setup(true, true);
      const first = t.broker.ask(RUN, GH(12));
      t.broker.decide(choose(t, uuid(101), 'approved', choice));
      expect((await first).behavior).toBe('allow');
      void t.broker.ask(RUN, GH(13));
      expect(t.raised).toHaveLength(2);
    }
  });

  test('Reply denies a held call with the owner\'s words, and a parked one resumes with them', async () => {
    const t = setup(true, true);
    const held = t.broker.ask(RUN, GH(12));
    t.broker.decide(choose(t, uuid(101), 'denied', 'reply', 'Use the staging one'));
    expect(await held).toEqual({ behavior: 'deny', message: repliedMessage('Use the staging one') });
    const p = setup(true, true);
    const parked = p.broker.ask(RUN, GH(12));
    p.timers[0]();
    await parked;
    expect(p.broker.decide(choose(p, uuid(101), 'denied', 'reply', 'Use the staging one', uuid(300)))).toBe('job');
    const job = p.raw.query(`SELECT text FROM crew_job WHERE id = ?`).get(uuid(300)) as { text: string };
    expect(job.text).toBe(decisionText('Bash', 'denied', 'Use the staging one'));
    expect(job.text).toContain('Use the staging one');
  });

  test('a tainted thread neither matches a rule nor is offered one', () => {
    const t = setup(true, true);
    addAllowRule(t.db, HIRE, 'owner', 'Bash(gh pr view:*)', uuid(9));
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    void t.broker.ask(RUN, GH(12));
    expect(t.raised).toHaveLength(1);
    expect(t.raw.query(`SELECT rule, chat_rule FROM crew_card WHERE raise_id = ?`).get(uuid(101))).toEqual({ rule: null, chat_rule: null });
  });

  test('the keychain, production writes and rules the writer would never produce are not matched', () => {
    const t = setup(true, true);
    for (const rule of ['Bash(git credential:*)', 'Bash(az vm:*)', 'Bash(bash:*)']) t.raw.query(`INSERT INTO crew_allow_rule (hire_id, rule, created_at) VALUES (?, ?, 1)`).run(HIRE, rule);
    addAllowRule(t.db, HIRE, 'owner', 'Bash(kubectl get:*)', uuid(9));
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'git credential fill', dangerouslyDisableSandbox: true } });
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'az vm delete -n x', dangerouslyDisableSandbox: true } });
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'bash -c x', dangerouslyDisableSandbox: true } });
    void t.broker.ask(RUN, { tool_name: 'Bash', input: { command: 'kubectl get pods; kubectl delete pod x', dangerouslyDisableSandbox: true } });
    expect(t.raised).toHaveLength(4);
    expect(summaryOf(t, 0)).toContain('Always allow: not offered');
  });

  test('a hire keeps at most MAX_ALLOW_RULES; Always past it allows the call once', async () => {
    const t = setup(true, true);
    for (let i = 0; i < MAX_ALLOW_RULES; i++) addAllowRule(t.db, HIRE, 'owner', `Read(//r/${i})`, uuid(9), i);
    const call = t.broker.ask(RUN, GH(12));
    t.broker.decide(choose(t, uuid(101), 'approved', 'always'));
    expect((await call).behavior).toBe('allow');
    expect(allowRules(t.db, HIRE)).toHaveLength(MAX_ALLOW_RULES);
    expect(allowRules(t.db, HIRE)).not.toContain('Bash(gh pr view:*)');
  });

  test('request_approval puts the hire\'s words on the card of the call it names, and needs all four', async () => {
    const t = setup(true, true);
    const tool = t.broker.handler(RUN);
    expect(tool.tools().map((x) => x.name)).toEqual(['approve', 'request_approval']);
    const text = async (args: Record<string, unknown>) => ((await tool.call('request_approval', args)).content[0] as { text: string }).text;
    expect(await text({ title: 'List PRs', why: 'w' })).toBe(REQUEST_NEEDS_WORDS);
    expect(await text({ title: 'Read PR 12', why: 'To review it', effect: 'Reads only', command: 'gh pr view 12' })).toBe(REQUEST_NOTED);
    void t.broker.ask(RUN, GH(12));
    expect(summaryOf(t).split('\n').slice(0, 4)).toEqual(['Run a command: gh', 'The hire calls it: Read PR 12', 'Why: To review it', 'Effect: Reads only']);
    void t.broker.ask(RUN, GH(12));
    expect(summaryOf(t, 1)).toContain("didn't say why");
  });

  test('on a tainted thread the hire\'s words are quoted and labelled as its own', async () => {
    const t = setup(true, true);
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    const tool = t.broker.handler(RUN);
    await tool.call('request_approval', { title: 'Read PR 12', why: 'To review it', effect: 'Reads only', command: 'gh pr view 12' });
    void t.broker.ask(RUN, GH(12));
    expect(summaryOf(t).split('\n').slice(0, 5)).toEqual([
      'Run a command: gh',
      TAINTED_WORDS,
      'The hire calls it: "Read PR 12"',
      'The hire says why: "To review it"',
      'The hire says the effect: "Reads only"',
    ]);
  });

  test('request_approval keeps the latest requests on a thread, so unused ones never lock it out', async () => {
    const t = setup(true, true);
    const tool = t.broker.handler(RUN);
    const text = async (args: Record<string, unknown>) => ((await tool.call('request_approval', args)).content[0] as { text: string }).text;
    for (let i = 0; i <= MAX_REQUESTED; i++) expect(await text({ title: `t${i}`, why: 'w', effect: 'e', command: `gh pr view ${i}` })).toBe(REQUEST_NOTED);
    void t.broker.ask(RUN, GH(0));
    expect(summaryOf(t, 0)).toContain("didn't say why");
    void t.broker.ask(RUN, GH(MAX_REQUESTED));
    expect(summaryOf(t, 1)).toContain(`The hire calls it: t${MAX_REQUESTED}`);
  });
});
