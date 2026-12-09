import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { RunLoop, ERROR_REPLY, heldNotice, threadKeyFor, spawnRun } = await import('../loop');
import type { CrewJob, FinishedRun, HoldNoticeResult, Prepared, PreparedRun, RunChild } from '../loop';
import { usageRecordFor } from '../../usage-report';
import { RunSlots } from '../slots';
import { clonePushTainted } from '../../taint';
import { HIRE, HIRE_B, PERSON, crewDb, uuid } from '../../__tests__/crew-db';

class FakeChild implements RunChild {
  readonly pid = 4242;
  input: string | null = null;
  signals: string[] = [];
  writeThrows = false;
  private readonly lines: Record<string, ((l: string) => void)[]> = {};
  private closers: (() => void)[] = [];
  write(input: string) {
    if (this.writeThrows) throw new Error('stdin gone');
    this.input = input;
  }
  onLine(stream: 'stdout' | 'stderr', cb: (line: string) => void) {
    (this.lines[stream] ??= []).push(cb);
  }
  onClose(cb: () => void) {
    this.closers.push(cb);
  }
  kill(signal: string) {
    this.signals.push(signal);
  }
  out(event: Record<string, unknown>) {
    for (const cb of this.lines.stdout ?? []) cb(JSON.stringify(event));
  }
  err(line: string) {
    for (const cb of this.lines.stderr ?? []) cb(line);
  }
  exit() {
    for (const cb of this.closers) cb();
  }
  finish(text = 'done it', sessionId = 'sess-1') {
    this.out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, usage: { input_tokens: 10, output_tokens: 5 } });
    this.exit();
  }
}

function setup(opts: {
  maxRuns?: number; leased?: boolean; prepare?: (job: CrewJob) => Promise<Prepared>; replyThrows?: string; finishedThrows?: boolean;
  waitingOnCard?: (jobId: string) => boolean; onSettled?: (jobId: string, outcome: string) => void;
  onHeld?: (hireId: string, hold: string) => void; holdNotice?: (job: CrewJob, text: string) => HoldNoticeResult; writeThrows?: boolean; buildDeadlineMs?: number; buildKillGraceMs?: number;
} = {}) {
  const { raw, db } = crewDb();
  const children: FakeChild[] = [];
  const replies: [string, string][] = [];
  const builds: [string, string, string][] = [];
  const timers: { ms: number; fn: () => void; cleared: boolean }[] = [];
  const signedOut: [string, string][] = [];
  const finished: unknown[] = [];
  const observed: unknown[] = [];
  const limited: [string, number][] = [];
  let clock = 1_000;
  let ids = 0;
  const prepared = (job: CrewJob): PreparedRun => ({
    command: 'claude', args: ['-p'], cwd: `/h/${job.hireId}/owner`, env: {}, input: job.text, accountId: 'acct-a', sessionId: null, token: null,
  });
  const loop = new RunLoop({
    db,
    slots: new RunSlots(() => opts.maxRuns ?? 2),
    canStart: () => opts.leased ?? true,
    prepare: opts.prepare ?? (async (job) => prepared(job)),
    spawn: () => {
      const c = new FakeChild();
      c.writeThrows = opts.writeThrows ?? false;
      children.push(c);
      return c;
    },
    reply: (jobId, text) => {
      if (text === opts.replyThrows) throw new Error('refusing to send');
      replies.push([jobId, text]);
      return true;
    },
    onSignedOut: (hireId, accountId) => signedOut.push([hireId, accountId]),
    onRateLimited: (accountId, until) => limited.push([accountId, until]),
    onFinished: (run) => {
      if (opts.finishedThrows) throw new Error('report failed');
      finished.push(run);
    },
    onUsageObserved: (accountId, obs) => observed.push([accountId, obs]),
    waitingOnCard: opts.waitingOnCard,
    onSettled: (jobId, outcome) => opts.onSettled?.(jobId, outcome),
    onHeld: opts.onHeld,
    holdNotice: opts.holdNotice,
    onBuildEnded: (job, state, text) => builds.push([job.id, state, text]),
    buildDeadlineMs: opts.buildDeadlineMs,
    buildKillGraceMs: opts.buildKillGraceMs,
    setTimer: (fn, ms) => {
      const t = { ms, fn, cleared: false };
      timers.push(t);
      return () => {
        t.cleared = true;
      };
    },
    now: () => clock,
    newId: () => uuid(500 + ++ids),
  });
  const job = (n: number, hireId = HIRE, kind = 'message') =>
    raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, created_at) VALUES (?, ?, ?, 1, 'owner', ?, ?, ?)`)
      .run(uuid(n), hireId, kind, PERSON, `text ${n}`, `2026-01-01 00:00:${String(n).padStart(2, '0')}`);
  const state = (n: number) => raw.query(`SELECT state, attempts FROM crew_job WHERE id = ?`).get(uuid(n)) as { state: string; attempts: number };
  const lastRun = () => raw.query(`SELECT outcome, account_id, session_id, reply_text FROM crew_run ORDER BY rowid DESC LIMIT 1`).get() as Record<string, unknown>;
  return { raw, loop, children, replies, builds, timers, signedOut, finished, observed, limited, job, state, lastRun, advance: (ms: number) => (clock += ms) };
}

describe('run loop', () => {
  test('messages queued while offline run in delivery order, all before a routine queued ahead of them', async () => {
    const t = setup();
    t.job(1, HIRE, 'routine');
    for (const n of [2, 3, 4]) t.job(n);
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      await t.loop.tick();
      order.push(t.children[i].input ?? '');
      t.children[i].finish();
    }
    expect(order).toEqual(['text 2', 'text 3', 'text 4', 'text 1']);
  });

  test('a queued job runs, and its final result is the reply; the session is kept for the thread', async () => {
    const t = setup();
    t.job(1);
    expect(await t.loop.tick()).toBe(1);
    expect(t.state(1)).toEqual({ state: 'running', attempts: 1 });
    expect(t.children[0].input).toBe('text 1');
    t.advance(250);
    t.children[0].finish('hello');
    expect(t.state(1).state).toBe('done');
    expect(t.replies).toEqual([[uuid(1), 'hello']]);
    expect(t.lastRun()).toEqual({ outcome: 'done', account_id: 'acct-a', session_id: 'sess-1', reply_text: 'hello' });
    const thread = t.raw.query(`SELECT thread_key, session_id, account_id FROM crew_thread`).get();
    expect(thread).toEqual({ thread_key: 'chat:owner', session_id: 'sess-1', account_id: 'acct-a' });
    expect(t.finished).toEqual([expect.objectContaining({ runId: uuid(501), durationMs: 250, usage: expect.objectContaining({ input_tokens: 10, output_tokens: 5 }) })]);
    expect(t.loop.running()).toEqual([]);
  });

  test('a reply the Hub would refuse falls back to the error reply, and a failing report loses nothing', async () => {
    const t = setup({ replyThrows: 'bad', finishedThrows: true });
    t.job(1);
    await t.loop.tick();
    expect(() => t.children[0].finish('bad')).not.toThrow();
    expect(t.state(1).state).toBe('done');
    expect(t.replies).toEqual([[uuid(1), ERROR_REPLY]]);
    expect(t.loop.running()).toEqual([]);
  });

  test('nothing starts without the lease', async () => {
    const t = setup({ leased: false });
    t.job(1);
    expect(await t.loop.tick()).toBe(0);
    expect(t.state(1).state).toBe('queued');
  });

  test('one run per hire and the machine limit; the next starts once a slot frees', async () => {
    const t = setup({ maxRuns: 1 });
    t.job(1);
    t.job(2);
    t.job(3, HIRE_B);
    expect(await t.loop.tick()).toBe(1);
    expect(await t.loop.tick()).toBe(0);
    t.children[0].finish();
    expect(await t.loop.tick()).toBe(1);
    expect(t.state(2).state).toBe('running');
    expect(t.state(3).state).toBe('queued');
  });

  test('an exit without a final result is a run that died: retried once, then dead with the error reply', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].exit();
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 1 });
    expect(t.replies).toEqual([]);
    await t.loop.tick();
    t.children[1].out({ type: 'result', is_error: true, result: 'boom' });
    t.children[1].exit();
    expect(t.state(1)).toEqual({ state: 'dead', attempts: 2 });
    expect(t.replies).toEqual([[uuid(1), ERROR_REPLY]]);
    expect(t.lastRun().outcome).toBe('dead');
  });

  test('an interrupted run goes back to queued with its attempt given back, and is never posted', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    expect(t.loop.interrupt(HIRE)).toBe(true);
    expect(t.children[0].signals).toEqual(['SIGINT']);
    t.children[0].finish('half a reply');
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect(t.replies).toEqual([]);
    expect(t.lastRun().outcome).toBe('interrupted');
    expect(t.loop.interrupt(HIRE)).toBe(false);
  });

  test('at a clean quit, a chat run that only read runs again told it was stopped; one that wrote waits for the owner', async () => {
    const t = setup();
    t.job(1);
    t.job(2, uuid(60));
    await t.loop.tick();
    t.children[0].out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } });
    t.children[1].out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
    t.loop.returnAttempts();
    t.loop.interruptAll();
    t.children[0].exit();
    t.children[1].exit();
    const row = (n: number) => t.raw.query(`SELECT state, attempts, resume_ask, resume_lead, wrote FROM crew_job WHERE id = ?`).get(uuid(n));
    expect(row(1)).toEqual({ state: 'queued', attempts: 0, resume_ask: 0, resume_lead: 'restart', wrote: 0 });
    expect(row(2)).toEqual({ state: 'parked', attempts: 0, resume_ask: 1, resume_lead: null, wrote: 1 });
    expect(t.replies).toEqual([]);
  });

  test('an owner stop is not a restart: the run requeues with no lead and never asks', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: {} }] } });
    t.loop.interrupt(HIRE);
    t.children[0].exit();
    expect(t.raw.query(`SELECT state, resume_ask, resume_lead FROM crew_job WHERE id = ?`).get(uuid(1))).toEqual({ state: 'queued', resume_ask: 0, resume_lead: null });
  });

  test('a queued run carries its lead into the job it starts, and starting clears it', async () => {
    const seen: (string | null | undefined)[] = [];
    const t = setup({ prepare: async (job) => (seen.push(job.resumeLead), { accountId: 'acct-a', command: 'x', args: [], cwd: '/', env: {}, token: null, threadKey: 'chat:owner' }) as unknown as Prepared });
    t.job(1);
    t.raw.query(`UPDATE crew_job SET resume_lead = 'limit', wrote = 1 WHERE id = ?`).run(uuid(1));
    await t.loop.tick();
    expect(seen).toEqual(['limit']);
    expect(t.raw.query(`SELECT resume_lead, wrote FROM crew_job WHERE id = ?`).get(uuid(1))).toEqual({ resume_lead: null, wrote: 0 });
  });

  test('an auth failure requeues the job and reports the account signed out', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].err('API Error: 401 {"type":"error","error":{"type":"authentication_error"}} Unauthorized');
    t.children[0].exit();
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect(t.signedOut).toEqual([[HIRE, 'acct-a']]);
    expect(t.replies).toEqual([]);
  });

  test('a successful result is kept even when a stray 401 line reached stderr', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].err('fetch https://example.test returned 401 Unauthorized');
    t.children[0].finish('all good');
    expect(t.state(1).state).toBe('done');
    expect(t.replies).toEqual([[uuid(1), 'all good']]);
    expect(t.signedOut).toEqual([]);
  });

  test('a child whose stdin write throws is killed, not left running', async () => {
    const t = setup({ writeThrows: true });
    t.job(1);
    await t.loop.tick();
    expect(t.children[0].signals).toEqual(['SIGKILL']);
    expect(t.loop.running()).toEqual([]);
  });

  test('a usage-limit rejection requeues without spending the attempt, posts nothing, and records the reset for the account', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_787_767_200, rateLimitType: 'five_hour' } });
    t.children[0].out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'limit' });
    t.children[0].exit();
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect(t.lastRun().outcome).toBe('rate-limited');
    expect(t.replies).toEqual([]);
    expect(t.limited).toEqual([['acct-a', 1_787_767_200_000]]);
    expect(t.raw.query(`SELECT resume_lead FROM crew_job WHERE id = ?`).get(uuid(1))).toEqual({ resume_lead: 'limit' });
  });

  test("the CLI's quotaLimits entry counts as a rejection; one without a reset holds for the retry interval", async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out({ type: 'assistant', isApiErrorMessage: true, quotaLimits: { status: 'rejected' } });
    t.children[0].exit();
    expect(t.lastRun().outcome).toBe('rate-limited');
    expect(t.limited).toEqual([['acct-a', 1_000 + 15 * 60_000]]);
  });

  test('an allowed rate_limit_event is not a rejection', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1_787_767_200 } });
    t.children[0].finish('hi');
    expect(t.lastRun().outcome).toBe('done');
    expect(t.limited).toEqual([]);
  });

  test('a lost session clears the thread and requeues without spending the retry', async () => {
    const t = setup({ prepare: async (job) => ({ command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'acct-a', sessionId: 'old', token: null }) });
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id) VALUES (?, 'chat:owner', 'old')`).run(HIRE);
    t.job(1);
    await t.loop.tick();
    t.children[0].err('No conversation found with session ID: old');
    t.children[0].exit();
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect((t.raw.query(`SELECT session_id FROM crew_thread`).get() as { session_id: unknown }).session_id).toBeNull();
  });

  test("the run's pid is recorded while it runs and cleared when it ends, so a crash leaves only live runs to reap", async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    expect(t.raw.query(`SELECT pid FROM crew_run`).get()).toEqual({ pid: 4242 });
    t.children[0].finish();
    expect(t.raw.query(`SELECT pid FROM crew_run`).get()).toEqual({ pid: null });
  });

  test('a hold leaves the job queued and starts nothing', async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:signed-out' }) });
    t.job(1);
    expect(await t.loop.tick()).toBe(0);
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect(t.children).toHaveLength(0);
    expect(t.raw.query(`SELECT event FROM crew_audit`).all()).toEqual([{ event: 'run-held' }]);
  });

  test('a job held on every tick records no run and audits the hold once', async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup' }) });
    t.job(1);
    for (let i = 0; i < 3; i += 1) await t.loop.tick();
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_run`).get()).toEqual({ n: 0 });
    expect(t.raw.query(`SELECT event FROM crew_audit`).all()).toEqual([{ event: 'run-held' }]);
  });

  test('a hold is reported once per distinct hold, again when it changes, and again after a run clears it', async () => {
    const holds = ['held:setup', 'held:setup', 'held:signed-out', null, 'held:signed-out'];
    let i = 0;
    const reported: [string, string][] = [];
    const t = setup({
      prepare: async (job) => {
        const h = holds[Math.min(i++, holds.length - 1)];
        return h ? { hold: h } : { command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'a', sessionId: null, token: null };
      },
      onHeld: (hireId, hold) => reported.push([hireId, hold]),
    });
    t.job(1);
    for (let n = 0; n < 3; n += 1) await t.loop.tick();
    expect(reported).toEqual([[HIRE, 'held:setup'], [HIRE, 'held:signed-out']]);
    await t.loop.tick();
    t.children[0]?.finish();
    await new Promise((r) => setTimeout(r, 0));
    t.job(2);
    await t.loop.tick();
    expect(reported).toEqual([[HIRE, 'held:setup'], [HIRE, 'held:signed-out'], [HIRE, 'held:signed-out']]);
  });

  test('a setup hold tells the job why once per reason, leaves it queued, and its own reply still follows', async () => {
    const reasons = ['the tools host is down', 'the tools host is down', 'the tools host is down', 'skills have not synced', null];
    let i = 0;
    const notices: [string, string][] = [];
    const t = setup({
      prepare: async (job) => {
        const reason = reasons[Math.min(i++, reasons.length - 1)];
        return reason ? { hold: 'held:setup', reason, detail: 'socket missing' } : { command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'a', sessionId: null, token: null };
      },
      holdNotice: (job, text) => (notices.push([job.id, text]), 'sent'),
    });
    t.job(1);
    for (let n = 0; n < 3; n += 1) await t.loop.tick();
    expect(notices).toEqual([[uuid(1), heldNotice('the tools host is down')]]);
    expect(notices[0][1]).toBe("I can't start yet: the tools host is down. I'll pick this up as soon as it clears.");
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 0 });
    expect(t.replies).toEqual([]);
    expect(JSON.parse((t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'run-held'`).get() as { detail: string }).detail))
      .toEqual({ jobId: uuid(1), hold: 'held:setup', reason: 'the tools host is down', detail: 'socket missing' });
    await t.loop.tick();
    expect(notices.map(([, text]) => text)).toEqual([heldNotice('the tools host is down'), heldNotice('skills have not synced')]);
    await t.loop.tick();
    t.children[0].finish('the real answer');
    expect(t.replies).toEqual([[uuid(1), 'the real answer']]);
    expect(t.state(1).state).toBe('done');
    expect(notices).toHaveLength(2);
  });

  test('a hold notice to retry is tried again on the next hold, and a hold with no reason sends none', async () => {
    let result: HoldNoticeResult = 'retry';
    const notices: string[] = [];
    const t = setup({
      prepare: async (job) => (job.id === uuid(1) ? { hold: 'held:setup', reason: 'the tools host is down' } : { hold: 'held:setup' }),
      holdNotice: (job) => (notices.push(job.id), result),
    });
    t.job(1);
    t.job(2, HIRE_B);
    await t.loop.tick();
    result = 'sent';
    await t.loop.tick();
    await t.loop.tick();
    expect(notices).toEqual([uuid(1), uuid(1)]);
    expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'held-notice'`).all())
      .toEqual([{ detail: JSON.stringify({ jobId: uuid(1), reason: 'the tools host is down', outcome: 'sent' }) }]);
  });

  test('a hold notice that does not apply is recorded once and never looked up again', async () => {
    const notices: string[] = [];
    const t = setup({
      prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }),
      holdNotice: (job) => (notices.push(job.id), 'not-applicable'),
    });
    t.job(1);
    for (let n = 0; n < 3; n += 1) await t.loop.tick();
    expect(notices).toEqual([uuid(1)]);
    expect(t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'held-notice'`).all())
      .toEqual([{ detail: JSON.stringify({ jobId: uuid(1), reason: 'the tools host is down', outcome: 'not-applicable' }) }]);
  });

  test('a new setup reason under the same hold is audited with its detail, and the Hub hears the hold once', async () => {
    const holds: [string, string | undefined][] = [['the tools host is down', 'socket missing'], ['the tools host is down', 'socket missing'], ['skills have not synced', 'role r1 not synced']];
    let i = 0;
    const reported: string[] = [];
    const t = setup({
      prepare: async () => {
        const [reason, detail] = holds[Math.min(i++, holds.length - 1)];
        return { hold: 'held:setup', reason, detail };
      },
      onHeld: (_hireId, hold) => reported.push(hold),
    });
    t.job(1);
    for (let n = 0; n < 3; n += 1) await t.loop.tick();
    const rows = t.raw.query(`SELECT detail FROM crew_audit WHERE event = 'run-held'`).all() as { detail: string }[];
    expect(rows.map((r) => JSON.parse(r.detail))).toEqual([
      { jobId: uuid(1), hold: 'held:setup', reason: 'the tools host is down', detail: 'socket missing' },
      { jobId: uuid(1), hold: 'held:setup', reason: 'skills have not synced', detail: 'role r1 not synced' },
    ]);
    expect(reported).toEqual(['held:setup']);
  });

  test("a held hire's other queued chat jobs are told too, once; its routines are not", async () => {
    const notices: string[] = [];
    const t = setup({
      prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }),
      holdNotice: (job) => (notices.push(job.id), 'sent'),
    });
    t.job(1);
    t.job(2);
    t.job(3, HIRE, 'card');
    t.job(4, HIRE, 'routine');
    await t.loop.tick();
    await t.loop.tick();
    expect(notices.sort()).toEqual([uuid(1), uuid(2), uuid(3)].sort());
  });

  test('a held build tells only itself, not the chat jobs queued behind it', async () => {
    const notices: string[] = [];
    const t = setup({
      prepare: async (job) => (job.kind === 'build' ? { hold: 'held:setup', reason: 'skills have not synced' } : { hold: 'held:setup' }),
      holdNotice: (job) => (notices.push(job.id), 'sent'),
    });
    t.job(1, HIRE, 'build');
    t.job(2);
    await t.loop.tick();
    expect(t.state(2).state).toBe('queued');
    expect(notices).toEqual([uuid(1)]);
  });

  test('a prepare that throws counts as a run that died', async () => {
    const t = setup({ prepare: async () => { throw new Error('settings write failed'); } });
    t.job(1);
    await t.loop.tick();
    expect(t.state(1)).toEqual({ state: 'queued', attempts: 1 });
    await t.loop.tick();
    expect(t.state(1).state).toBe('dead');
  });

  test('a job the fence dropped mid-run stays dropped and is not posted', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.raw.query(`UPDATE crew_job SET state = 'dropped'`).run();
    t.children[0].exit();
    expect(t.state(1).state).toBe('dropped');
  });

  test('the start-of-run window reading is stored on the run and handed to the account record', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out({ type: 'rate_limit_event', unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 2_000_000_000 } } });
    t.children[0].finish();
    expect(t.observed).toEqual([['acct-a', expect.objectContaining({ source: 'run', fiveHour: expect.objectContaining({ pct: 40 }) })]]);
    expect(JSON.parse((t.raw.query(`SELECT rate_limit FROM crew_run`).get() as { rate_limit: string }).rate_limit).fiveHour.pct).toBe(40);
  });

  test('routines and chats keep separate sessions, and so do owner and circle scopes', () => {
    expect(threadKeyFor({ kind: 'message', scope: 'owner' })).toBe('chat:owner');
    expect(threadKeyFor({ kind: 'message', scope: 'circle' })).toBe('chat:circle');
    expect(threadKeyFor({ kind: 'routine', scope: 'owner' })).toBe('routine:owner');
  });

  test('a message from another hire gets a thread of its own per sending hire', () => {
    expect(threadKeyFor({ kind: 'message', scope: 'owner', fromHireId: 'h2' })).toBe('chat:owner:hire:h2');
    expect(threadKeyFor({ kind: 'message', scope: 'owner', fromHireId: null })).toBe('chat:owner');
    expect(threadKeyFor({ kind: 'routine', scope: 'owner', fromHireId: 'h2' })).toBe('routine:owner');
  });
});

describe('parking', () => {
  test('a parked run ends parked with no reply, and keeps its session for the decision', async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    expect(t.loop.park(uuid(1))).toBe(true);
    t.children[0].finish('waiting on a card', 'sess-p');
    expect(t.state(1).state).toBe('parked');
    expect(t.replies).toEqual([]);
    expect(t.lastRun().outcome).toBe('parked');
    const thread = t.raw.query(`SELECT session_id FROM crew_thread WHERE hire_id = ?`).get(HIRE) as { session_id: string };
    expect(thread.session_id).toBe('sess-p');
  });

  test('park names a job that is not running: nothing changes', async () => {
    const t = setup();
    expect(t.loop.park(uuid(9))).toBe(false);
  });

  test('an interrupt while the run waits on a card parks it, so the decision resumes it and nothing re-runs it', async () => {
    const t = setup({ waitingOnCard: (jobId) => jobId === uuid(1) });
    t.job(1);
    await t.loop.tick();
    expect(t.loop.interrupt(HIRE)).toBe(true);
    expect(t.children[0].signals).toEqual(['SIGINT']);
    t.children[0].exit();
    expect(t.state(1).state).toBe('parked');
    expect(t.lastRun().outcome).toBe('parked');
    expect(await t.loop.tick()).toBe(0);
  });

  test('a held hire frees its slot for the next job in the same tick', async () => {
    const t = setup({ maxRuns: 1, prepare: async (job) => (job.hireId === HIRE ? { hold: 'held:signed-out' } : { command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'a', sessionId: null, token: null }) });
    t.job(1);
    t.job(2, HIRE_B);
    expect(await t.loop.tick()).toBe(1);
    expect(t.state(2).state).toBe('running');
  });

  test('a tick asked for while one runs runs again after it, so a slot freed meanwhile is not left idle', async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({
      maxRuns: 2,
      prepare: async (job) => {
        if (job.id === uuid(2)) await gate;
        return { command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'a', sessionId: null, token: null };
      },
    });
    t.job(1);
    await t.loop.tick();
    t.job(2, HIRE_B);
    t.job(3, uuid(77));
    const first = t.loop.tick();
    await Promise.resolve();
    t.children[0].finish();
    void t.loop.tick();
    release!();
    expect(await first).toBe(2);
    expect(t.state(3).state).toBe('running');
  });

  test('a settle that asks for a tick on every outcome does not spin on a held job', async () => {
    let prepares = 0;
    let t: ReturnType<typeof setup>;
    t = setup({
      prepare: async () => (prepares++, { hold: 'held:setup' }),
      onSettled: () => void t.loop.tick(),
    });
    t.job(1);
    await t.loop.tick();
    expect(prepares).toBe(1);
  });

  test('three resumed runs of one hire each report their own tokens, never the session totals, and no cost', async () => {
    const own = [
      { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 0, output_tokens: 90 },
      { input_tokens: 40, cache_creation_input_tokens: 20, cache_read_input_tokens: 1500, output_tokens: 70 },
      { input_tokens: 25, cache_creation_input_tokens: 10, cache_read_input_tokens: 1600, output_tokens: 55 },
    ];
    const costs = [3.14, 3.25, 3.33];
    const args: string[][] = [];
    const t = setup({
      prepare: async (job) => {
        const thread = t.raw.query(`SELECT session_id FROM crew_thread WHERE hire_id = ?`).get(job.hireId) as { session_id: string } | null;
        const sessionId = thread?.session_id ?? null;
        args.push(sessionId ? ['-p', '--resume', sessionId] : ['-p']);
        return { command: 'claude', args: args[args.length - 1], cwd: '/h', env: {}, input: job.text, accountId: 'acct-a', sessionId, token: null };
      },
    });
    for (const n of [1, 2, 3]) t.job(n);
    const totals = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    for (let i = 0; i < 3; i++) {
      await t.loop.tick();
      for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += own[i][k];
      t.children[i].out({
        type: 'result', subtype: 'success', is_error: false, result: `reply ${i}`, session_id: 'sess-1',
        usage: own[i], total_cost_usd: costs[i],
        modelUsage: { 'claude-opus': { inputTokens: totals.input_tokens, outputTokens: totals.output_tokens, costUSD: costs[i] } },
      });
      t.children[i].exit();
    }
    expect(args).toEqual([['-p'], ['-p', '--resume', 'sess-1'], ['-p', '--resume', 'sess-1']]);
    const runs = t.finished as FinishedRun[];
    expect(runs.map((r) => r.usage)).toEqual(own);
    const stored = t.raw.query(`SELECT usage FROM crew_run ORDER BY rowid`).all() as { usage: string }[];
    expect(stored.map((r) => JSON.parse(r.usage))).toEqual(own);
    const records = runs.map((r) => usageRecordFor(r, 'u-acct', null));
    expect(records.map((r) => [r.inputTokens, r.cacheCreationTokens, r.cacheReadTokens, r.outputTokens])).toEqual(
      own.map((u) => [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens]),
    );
    for (const r of records) {
      expect(Object.keys(r).sort()).toEqual(['accountUuid', 'cacheCreationTokens', 'cacheReadTokens', 'durationMs', 'inputTokens', 'model', 'outputTokens', 'requestedBy', 'runId', 'startedAt', 'windows', 'windowsReadAt']);
      expect(JSON.stringify(r)).not.toMatch(/cost|usd|price/i);
    }
  });
});

describe('spawnRun', () => {
  test('a child that exits without reading its prompt or token does not raise in main', async () => {
    const raised: unknown[] = [];
    const onUncaught = (err: unknown) => raised.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const child = spawnRun({
        command: '/bin/sh', args: ['-c', 'exec 0<&- 3>&-; exit 0'], cwd: '/', env: { PATH: '/usr/bin:/bin' }, input: 'x'.repeat(4 * 1024 * 1024), accountId: 'a', sessionId: null, token: 'tok',
      });
      const closed = new Promise<void>((resolve) => child.onClose(resolve));
      child.write('x'.repeat(4 * 1024 * 1024));
      await closed;
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(raised).toEqual([]);
  });
});

describe('build runs', () => {
  test('a build parked on a card stays a build: no report, its session kept, and the decision resumes it on its own thread', async () => {
    const t = setup({ maxRuns: 1 });
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    expect(t.loop.park(uuid(1))).toBe(true);
    t.children[0].finish('waiting on a card', 'sess-b');
    expect(t.builds).toEqual([]);
    expect(t.state(1).state).toBe('parked');
    expect(t.lastRun().outcome).toBe('parked');
    expect(t.raw.query(`SELECT session_id FROM crew_thread WHERE thread_key = ?`).get(`build:${uuid(1)}`)).toEqual({ session_id: 'sess-b' });
    t.job(2, HIRE, 'message');
    t.raw.run(`UPDATE crew_job SET state = 'queued', text = 'approved' WHERE id = ?`, [uuid(1)]);
    await t.loop.tick();
    expect(t.children).toHaveLength(3);
    expect(t.raw.query(`SELECT thread_key FROM crew_run WHERE job_id = ? ORDER BY rowid DESC LIMIT 1`).get(uuid(1))).toEqual({ thread_key: `build:${uuid(1)}` });
    (t.children.find((c) => c.input === 'approved') as FakeChild).finish('https://github.com/o/r/pull/9 open');
    expect(t.builds).toEqual([[uuid(1), 'done', 'https://github.com/o/r/pull/9 open']]);
  });

  test('a decision that lands before the parked run exits is not undone by the park', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.loop.park(uuid(1));
    t.raw.run(`UPDATE crew_job SET state = 'queued', text = 'approved' WHERE id = ?`, [uuid(1)]);
    t.children[0].exit();
    expect(t.state(1).state).toBe('queued');
    await t.loop.tick();
    expect(t.children).toHaveLength(2);
  });

  test('a build runs beside a chat of the same hire, on its own thread, and a chat interrupt leaves it going', async () => {
    const t = setup({ maxRuns: 1 });
    t.job(1, HIRE, 'build');
    t.job(2, HIRE, 'message');
    await t.loop.tick();
    expect(t.children).toHaveLength(2);
    expect(t.raw.query(`SELECT thread_key FROM crew_run WHERE job_id = ?`).get(uuid(1))).toEqual({ thread_key: `build:${uuid(1)}` });
    const build = t.children.find((c) => c.input === 'text 1') as FakeChild;
    const chat = t.children.find((c) => c.input === 'text 2') as FakeChild;
    t.loop.interrupt(HIRE);
    expect(build.signals).toEqual([]);
    expect(chat.signals).toEqual(['SIGINT']);
    chat.exit();
    await t.loop.whenIdle(HIRE);
    expect(t.state(1).state).toBe('running');
  });

  test('a finished build reports through onBuildEnded, never as a chat reply, and does not run again', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].finish('https://github.com/o/r/pull/9 open');
    expect(t.builds).toEqual([[uuid(1), 'done', 'https://github.com/o/r/pull/9 open']]);
    expect(t.replies).toEqual([]);
    expect(t.state(1).state).toBe('done');
  });

  test('a build that dies fails once; it is never retried', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].exit();
    expect(t.builds).toEqual([[uuid(1), 'failed', '']]);
    expect(t.state(1).state).toBe('dead');
    await t.loop.tick();
    expect(t.children).toHaveLength(1);
  });

  test('a build past its deadline is stopped and reported timed out', async () => {
    const t = setup({ buildDeadlineMs: 8 * 3_600_000 });
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    expect(t.timers.map((x) => x.ms)).toEqual([8 * 3_600_000]);
    t.timers[0].fn();
    expect(t.children[0].signals).toEqual(['SIGINT']);
    t.children[0].exit();
    expect(t.builds).toEqual([[uuid(1), 'timed_out', '']]);
    expect(t.timers[1].cleared).toBe(true);
  });

  test('a resumed build gets only what is left of its deadline since it first started', async () => {
    const t = setup({ buildDeadlineMs: 8 * 3_600_000 });
    t.job(1, HIRE, 'build');
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, job_id, state, started_at) VALUES (?, ?, 'o/r', 1, 'p', ?, 'running', ?)`).run(uuid(1), HIRE, uuid(1), 1_000 - 3 * 3_600_000);
    await t.loop.tick();
    expect(t.timers.map((x) => x.ms)).toEqual([5 * 3_600_000]);
  });

  test('a build resumed after its deadline has passed is stopped at once', async () => {
    const t = setup({ buildDeadlineMs: 8 * 3_600_000 });
    t.job(1, HIRE, 'build');
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, job_id, state, started_at) VALUES (?, ?, 'o/r', 1, 'p', ?, 'running', ?)`).run(uuid(1), HIRE, uuid(1), 1_000 - 9 * 3_600_000);
    await t.loop.tick();
    expect(t.timers.map((x) => x.ms)).toEqual([0]);
  });

  test('a build that ignores the deadline SIGINT is killed after the grace period', async () => {
    const t = setup({ buildDeadlineMs: 8 * 3_600_000, buildKillGraceMs: 10_000 });
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.timers[0].fn();
    expect(t.timers.map((x) => x.ms)).toEqual([8 * 3_600_000, 10_000]);
    expect(t.children[0].signals).toEqual(['SIGINT']);
    t.timers[1].fn();
    expect(t.children[0].signals).toEqual(['SIGINT', 'SIGKILL']);
    t.children[0].exit();
    expect(t.builds).toEqual([[uuid(1), 'timed_out', '']]);
  });

  test('a finished build reports its usage, as a chat run does', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].finish('built');
    expect(t.finished).toEqual([expect.objectContaining({ accountId: 'acct-a', usage: expect.objectContaining({ input_tokens: 10, output_tokens: 5 }) })]);
    expect((t.finished[0] as FinishedRun).job.kind).toBe('build');
  });

  test('a build cut off by the usage limit holds its account, reports its usage, and fails without a retry', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_787_767_200, rateLimitType: 'five_hour' } });
    t.children[0].out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'limit', usage: { input_tokens: 3, output_tokens: 1 } });
    t.children[0].exit();
    expect(t.limited).toEqual([['acct-a', 1_787_767_200_000]]);
    expect(t.finished).toEqual([expect.objectContaining({ usage: expect.objectContaining({ input_tokens: 3 }) })]);
    expect(t.builds).toEqual([[uuid(1), 'failed', 'limit']]);
    expect(t.lastRun().outcome).toBe('rate-limited');
    expect(t.state(1).state).toBe('dead');
  });

  test('a build whose account is signed out reports the account and fails', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].err('API Error: 401 {"type":"error","error":{"type":"authentication_error"}} Unauthorized');
    t.children[0].exit();
    expect(t.signedOut).toEqual([[HIRE, 'acct-a']]);
    expect(t.builds).toEqual([[uuid(1), 'failed', '']]);
    expect(t.lastRun().outcome).toBe('signed-out');
  });

  test('stopping a hire with builds stops its build, which reports stopped; the deadline is cleared', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.loop.interrupt(HIRE, { builds: true });
    expect(t.children[0].signals).toEqual(['SIGINT']);
    t.children[0].exit();
    await t.loop.whenIdle(HIRE, { builds: true });
    expect(t.builds).toEqual([[uuid(1), 'stopped', '']]);
    expect(t.timers[0].cleared).toBe(true);
    expect(t.state(1).state).toBe('dead');
  });
});

describe('clone taint', () => {
  const bash = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git commit -am x' } }] } };
  const web = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch', input: { url: 'https://example.com' } }] } };

  test("a tainted owner thread's shell command marks the hire's shared clones; a clean one does not", async () => {
    const t = setup();
    t.job(1);
    await t.loop.tick();
    t.children[0].out(bash);
    expect(clonePushTainted(t.raw as never, HIRE, 'o/r')).toBe(false);
    t.children[0].out(web);
    t.children[0].out(bash);
    expect(clonePushTainted(t.raw as never, HIRE, 'o/r')).toBe(true);
  });

  test('a build thread never marks the shared clones: its clones are its own', async () => {
    const t = setup();
    t.job(1, HIRE, 'build');
    await t.loop.tick();
    t.children[0].out(web);
    t.children[0].out(bash);
    expect(clonePushTainted(t.raw as never, HIRE, 'o/r')).toBe(false);
  });
});
