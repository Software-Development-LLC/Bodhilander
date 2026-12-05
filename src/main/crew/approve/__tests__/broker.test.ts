import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { ApproveBroker, buildInput, CARD_HOLD_MS, deployDecisionText, DENIED_MESSAGE, PARKED_MESSAGE, UNRAISED_MESSAGE, inputHash, permissionSummary } = await import('../broker');
import type { CardRaise } from '../broker';
import type { CardDecisionFrame } from '../../protocol';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { markTainted } from '../../taint';
import { initializeCrewTables } from '../../crew-tables-sql';
import { decideDeploy, recordDeployAsk } from '../../deploys';

const RUN = { jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner' as const, requestedBy: PERSON };

function setup(raises = true) {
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
    newId: () => uuid(100 + ++ids),
    setTimer: (fn) => (timers.push(fn), timers.length),
    clearTimer: () => {},
  });
  const decision = (raiseId: string, d: 'approved' | 'denied', id = uuid(200)): CardDecisionFrame => ({
    type: 'card_decision', id, hireId: HIRE, epoch: 3, raiseId, decision: d, decidedBy: PERSON,
  });
  return { raw, db, broker, raised, parked, timers, decision };
}

const ASK = { tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: 'tu-1' };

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
    expect(raise).toEqual({ kind: 'permission', payload: { tool: 'Bash', summary: 'Bash {"command":"git push"}' }, tainted: true });
  });

  test('a decision inside the hold answers the call: approved allows the same input, denied refuses', async () => {
    const t = setup();
    const allowed = t.broker.ask(RUN, ASK);
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBe('answered');
    expect(await allowed).toEqual({ behavior: 'allow', updatedInput: { command: 'git push' } });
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
    expect(await t.broker.ask(resumed, ASK)).toEqual({ behavior: 'allow', updatedInput: { command: 'git push' } });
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

  test('a decision for a card whose job the fence dropped makes no card job', async () => {
    const t = setup();
    const answer = t.broker.ask(RUN, ASK);
    t.timers[0]();
    await answer;
    t.raw.query(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(RUN.jobId);
    expect(t.broker.decide(t.decision(uuid(101), 'approved'))).toBeNull();
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_job WHERE kind = 'card'`).get()).toEqual({ n: 0 });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-decision-fenced'`).get()).toEqual({ n: 1 });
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
    const deployCard = (t: ReturnType<typeof setup>, raiseId: string) => {
      card(t, raiseId, 'deploy', 'deploy.yml on acme/app at development');
      recordDeployAsk(t.db, { id: raiseId, hireId: HIRE, repo: 'acme/app', workflow: 'deploy.yml', ref: 'development' });
    };
    const deploy = (t: ReturnType<typeof setup>, id: string) => t.raw.query(`SELECT state, decided_at FROM crew_deploy WHERE id = ?`).get(id) as { state: string; decided_at: number | null };

    test('an approval arms the deploy and tells the thread the one command it allows', () => {
      const t = setup();
      deployCard(t, uuid(20));
      const before = Date.now();
      expect(t.broker.decide(t.decision(uuid(20), 'approved', uuid(210)))).toBe('job');
      expect(job(t, uuid(210))?.text).toBe(deployDecisionText({ id: uuid(20), hireId: HIRE, repo: 'acme/app', workflow: 'deploy.yml', ref: 'development' }, 'x', { decision: 'approved' }));
      expect(job(t, uuid(210))?.text).toContain('gh workflow run deploy.yml --ref development -R acme/app');
      expect(job(t, uuid(210))?.text).toContain('within 30 minutes');
      expect(deploy(t, uuid(20)).state).toBe('approved');
      expect(deploy(t, uuid(20)).decided_at).toBeGreaterThanOrEqual(before);
      expect(job(t, RUN.jobId)?.state).toBe('running');
    });

    test('a denial disarms it and tells the thread why', () => {
      const t = setup();
      deployCard(t, uuid(21));
      t.broker.decide({ ...t.decision(uuid(21), 'denied', uuid(211)), text: 'not today' });
      expect(job(t, uuid(211))?.text).toBe('The owner declined the deploy of deploy.yml on acme/app at development. They said: not today');
      expect(deploy(t, uuid(21)).state).toBe('denied');
    });

    test('a second decision on the same card changes nothing', () => {
      const t = setup();
      deployCard(t, uuid(22));
      t.broker.decide(t.decision(uuid(22), 'denied', uuid(212)));
      expect(t.broker.decide(t.decision(uuid(22), 'approved', uuid(213)))).toBeNull();
      expect(decideDeploy(t.db, uuid(22), 'approved', 1)).toBeNull();
      expect(deploy(t, uuid(22)).state).toBe('denied');
    });

    test('a refused raise drops the deploy', () => {
      const t = setup();
      deployCard(t, uuid(23));
      expect(t.broker.refused(uuid(23))).toBe(true);
      expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_deploy`).get()).toEqual({ n: 0 });
    });
  });
});
