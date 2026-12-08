import { describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'events';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
mock.module('../../account-identity', () => ({
  resolveAccountIdentity: (dir: string) => ({ loggedIn: true, accountUuid: `u-${dir.split('/').pop()}`, email: 'w@x.com' }),
}));

const { startCrewRuntime, REMINDER_CHECK_MS, TYPING_EVERY_MS } = await import('../crew-runtime');
const { CrewSignIn, LOGIN_LIFETIME_MS } = await import('../crew-token');
const { Holds } = await import('../holds');
const { BUILD_DEADLINE_MS, ERROR_REPLY } = await import('../run/loop');
import type { AccountUsage, ClaudeAccount } from '../../../shared/types';
import type { CrewJob, Prepared, RunChild } from '../run/loop';
import { initializeCrewTables } from '../crew-tables-sql';
import { RunSlots } from '../run/slots';
import { SCHEDULE_TICK_MS } from '../schedule/scheduler';
import { AUTO_BUILD_EVERY_MS } from '../run/auto-build';
import { PR_FOLLOW_EVERY_MS, followBuildPrs } from '../run/build-prs';
import type { GithubReads } from '../run/github-reads';
import { BUILD_TOKEN_WINDOW_MS } from '../protocol';
import { HELD_TOO_LONG_TEXT } from '../run/build';
import { markTainted } from '../taint';
import { HIRE, MACHINE, PERSON, crewDb, uuid } from './crew-db';

class Child implements RunChild {
  private out: ((l: string) => void)[] = [];
  private close: (() => void)[] = [];
  signals: string[] = [];
  write() {}
  onLine(stream: string, cb: (l: string) => void) {
    if (stream === 'stdout') this.out.push(cb);
  }
  onClose(cb: () => void) {
    this.close.push(cb);
  }
  kill(s: string) {
    this.signals.push(s);
  }
  limited() {
    for (const cb of this.out) cb(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 } }));
    for (const cb of this.close) cb();
  }
  finish() {
    for (const cb of this.out) cb(JSON.stringify({ type: 'rate_limit_event', unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 9e12 } } }));
    for (const cb of this.out) cb(JSON.stringify({ type: 'result', is_error: false, result: 'ok', session_id: 's', usage: { input_tokens: 2 } }));
    for (const cb of this.close) cb();
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(over: { prepare?: (job: CrewJob) => Promise<Prepared> } = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO claude_accounts (id, label, config_dir) VALUES ('a1', 'Work', '/acct/a1')`).run();
  const accounts = [{ id: 'a1', label: 'Work', configDir: '/acct/a1', email: null } as ClaudeAccount];
  const cipher = { isEncryptionAvailable: () => true, encryptString: (p: string) => Buffer.from(p), decryptString: (b: Buffer) => b.toString() };
  const signIn = new CrewSignIn(db, cipher, false);
  const holds = new Holds();
  const hub = Object.assign(new EventEmitter(), {
    leased: true,
    replies: [] as [string, string][],
    usage: [] as [string, Record<string, unknown>][],
    edits: [] as unknown[],
    canStart: () => hub.leased,
    inbound: null as Set<string> | null,
    accepted: [] as [string, string][],
    sendReply: (id: string, text: string) => {
      hub.replies.push([id, text]);
      if (hub.inbound && !hub.inbound.has(id)) return false;
      hub.accepted.push([id, text]);
      return true;
    },
    sendUsage: (id: string, u: Record<string, unknown>) => (hub.usage.push([id, u]), true),
    sendEdit: (e: unknown) => (hub.edits.push(e), 'e1'),
    cards: [] as [string, Record<string, unknown>][],
    sendCard: (id: string, c: Record<string, unknown>) => (hub.cards.push([id, c]), true),
    audits: [] as [string, Record<string, unknown>, string | undefined][],
    sendAudit: (e: string, d: Record<string, unknown>, h?: string) => (hub.audits.push([e, d, h]), 'au1'),
    typing: [] as string[],
    typingFails: false,
    ownerUpn: 'owner@bodhi.test' as string | null,
    sends: [] as [string, Record<string, unknown>][],
    sendMessage: (id: string, send: Record<string, unknown>) => (hub.sends.push([id, send]), true),
    owner: () => (hub.ownerUpn === null ? null : { name: 'Owner', upn: hub.ownerUpn }),
    sendTyping: (id: string) => {
      if (hub.typingFails) throw new Error('socket gone');
      hub.typing.push(id);
      return true;
    },
  });
  const ended: string[] = [];
  const children: Child[] = [];
  const records = new Map<string, AccountUsage>();
  const reminders: string[] = [];
  const loggedIn: { a1: boolean | undefined } = { a1: undefined };
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  let clock = Date.parse('2026-11-27T12:00:00Z');
  const dirs = { removed: [] as string[], swept: [] as string[][], present: [] as string[] };
  const deps: Parameters<typeof startCrewRuntime>[0] = {
    db, hub, signIn, holds, accounts: () => accounts,
    prepare: over.prepare ?? (async (job) => ({ command: 'claude', args: [], cwd: '/', env: {}, input: job.text, accountId: 'a1', sessionId: null, token: null })),
    usage: { get: (id) => records.get(id) ?? null, set: (u) => void records.set(u.accountId, u) },
    remind: (r, a) => reminders.push(`${a.label}:${r.key}`),
    loggedIn: (a) => (a.id === 'a1' ? loggedIn.a1 : undefined),
    spawn: () => {
      const c = new Child();
      children.push(c);
      return c;
    },
    runEnded: (jobId) => void ended.push(jobId),
    buildDirs: {
      remove: (hireId, buildId) => void dirs.removed.push(`${hireId}/${buildId}`),
      sweep: (live) => void dirs.swept.push(dirs.present.filter((id) => !live(id))),
    },
    now: () => clock,
    setInterval: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearInterval: (h) => void ((h as { live: boolean }).live = false),
  };
  const rt = startCrewRuntime(deps);
  const job = (n: number) => raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(n), HIRE, PERSON);
  return { deps, raw, db, hub, rt, children, records, reminders, timers, signIn, holds, job, ended, loggedIn, dirs, advance: (ms: number) => (clock += ms) };
}

describe('crew runtime', () => {
  test('a job the crash cap marked dead gets the error reply once, at the next start', () => {
    const t = setup();
    t.rt.stop();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts, reply_owed) VALUES (?, ?, 1, 'owner', ?, 'dead', 2, 1)`).run(uuid(90), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, attempts) VALUES (?, ?, 1, 'owner', ?, 'dead', 2)`).run(uuid(91), HIRE, PERSON);
    const first = startCrewRuntime(t.deps);
    expect(t.hub.replies).toEqual([[uuid(90), ERROR_REPLY]]);
    first.stop();
    startCrewRuntime(t.deps).stop();
    expect(t.hub.replies).toEqual([[uuid(90), ERROR_REPLY]]);
  });

  test("a crash-capped routine stays owed until the owner is known, then its notice is sent once at welcome", () => {
    const t = setup();
    t.rt.stop();
    t.hub.ownerUpn = null;
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state, attempts, reply_owed) VALUES (?, ?, 'routine', 1, 'owner', ?, 'Triage.', 'dead', 2, 1)`).run(uuid(92), HIRE, PERSON);
    const owed = () => (t.raw.query(`SELECT reply_owed FROM crew_job WHERE id = ?`).get(uuid(92)) as { reply_owed: number }).reply_owed;
    const rt = startCrewRuntime(t.deps);
    expect(t.hub.sends).toEqual([]);
    expect(t.hub.replies).toEqual([]);
    expect(owed()).toBe(1);
    t.hub.ownerUpn = 'owner@bodhi.test';
    t.hub.emit('welcome', {});
    t.hub.emit('welcome', {});
    expect(t.hub.sends).toEqual([[uuid(92), expect.objectContaining({ text: `Routine: Triage.\n\n${ERROR_REPLY}`, recipient: 'owner@bodhi.test' })]]);
    expect(owed()).toBe(0);
    rt.stop();
  });

  test("the runtime's reply goes to the job's conversation on the Hub", () => {
    const t = setup();
    t.job(1);
    expect(t.rt.reply(uuid(1), 'cancelled')).toBe(true);
    expect(t.hub.replies).toEqual([[uuid(1), 'cancelled']]);
    t.rt.stop();
  });

  test("a move card's decision goes to the owner, not the approval broker", () => {
    const t = setup();
    t.rt.stop();
    const told: string[] = [];
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Fresh PO', state: 'held:no-home' }));
    t.db.prepare(`INSERT INTO crew_audit (hire_id, event, detail) VALUES (?, 'move-raised', ?)`).run(HIRE, JSON.stringify({ raiseId: uuid(80) }));
    const home = { db: t.db, machineId: () => MACHINE, online: () => true, resolve: () => null, signedIn: async () => true, raiseMove: () => null, sendUnlink: () => false, tellOwner: (x: string) => void told.push(x) };
    const rt = startCrewRuntime({ ...t.deps, home });
    const frame = { type: 'card_decision', id: uuid(81), hireId: HIRE, epoch: 2, raiseId: uuid(80), decision: 'denied', decidedBy: PERSON };
    t.hub.emit('card-decision', frame);
    t.hub.emit('card-decision', { ...frame, raiseId: uuid(82) });
    expect(told).toEqual(['Fresh PO stays without a home machine.']);
    const ignored = t.db.prepare(`SELECT json_extract(detail, '$.raiseId') AS raise FROM crew_audit WHERE event = 'card-decision-ignored'`).all();
    expect(ignored).toEqual([{ raise: uuid(82) }]);
    rt.stop();
  });

  test('a due routine fires on its timer and starts as a job; stop clears the timer', async () => {
    const t = setup();
    t.rt.stop();
    const fired: string[] = [];
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ homeMachineId: MACHINE, state: 'active', ownerId: PERSON }));
    t.db.prepare(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES (?, ?, 1, ?)`).run(uuid(70), HIRE, JSON.stringify({ hireId: HIRE, cron: '0 12 * * *', timezone: 'UTC', prompt: 'noon', lastFired: null, lastRun: null }));
    const hub = { routinesHeldForSkew: () => false, clockSkewMs: () => 0, canStart: () => true, knownEpoch: () => 1, sendRoutineFired: (id: string) => (fired.push(id), true) };
    const rt = startCrewRuntime({ ...t.deps, schedule: { hub, machineId: () => MACHINE, tellOwner: () => {} } });
    const timer = t.timers.find((x) => x.ms === SCHEDULE_TICK_MS && x.live);
    expect(timer).toBeDefined();
    timer?.fn();
    await flush();
    expect(fired).toHaveLength(1);
    expect(t.children).toHaveLength(1);
    rt.stop();
    expect(timer?.live).toBe(false);
  });

  function autonomous(o: { features?: string[]; platform?: NodeJS.Platform } = {}) {
    const t = setup();
    t.rt.stop();
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ homeMachineId: MACHINE, state: 'active', ownerId: PERSON }));
    const asked: string[] = [];
    const reads: GithubReads = {
      pr: async () => (asked.push('pr'), { closed: true, merged: true, author: null, headSha: null, reviews: [] }),
      checksGreen: async () => true,
      issueFields: async () => [{ name: 'Build By', option: 'Bot' }, { name: 'Approved for Development', option: 'Approved' }],
    };
    const features = new Set(o.features ?? ['boards', 'build']);
    const hub = { routinesHeldForSkew: () => false, clockSkewMs: () => 0, canStart: () => true, knownEpoch: () => 1, sendRoutineFired: () => true };
    const rt = startCrewRuntime({
      ...t.deps,
      schedule: { hub, machineId: () => MACHINE, tellOwner: () => {} },
      autonomy: {
        reads,
        tokens: {
          repo: async () => 'repo-tok',
          board: async (_hireId: string, board: number) => {
            asked.push('board');
            const item = { id: 'PVTI_5', type: 'Issue' as const, repo: 'software-development-llc/app', number: 5, title: 't', state: 'OPEN', url: 'https://github.com/software-development-llc/app/issues/5', createdAt: '2026-01-01T00:00:00Z', fields: {} };
            return { state: 'page' as const, frame: { type: 'board_page' as const, id: uuid(90), hireId: HIRE, op: 'item-list' as const, board, items: [item], more: false, withheld: 0, outside: false } };
          },
        },
        has: (f) => features.has(f),
        catalog: () => [{ id: 'care', label: 'Care', repos: ['app'], board: 16 }],
        hireGithub: () => ({ access: 'write', repos: [], products: ['care'] }),
        platform: o.platform ?? 'darwin',
      },
    });
    const timer = (ms: number) => t.timers.find((x) => x.ms === ms && x.live);
    return { t, rt, asked, timer };
  }

  test("the PR follower polls on its timer and gives a merged PR's news to the hire as a turn", async () => {
    const { t, rt, asked, timer } = autonomous();
    followBuildPrs(t.db, { id: uuid(60), hire_id: HIRE, repo: 'software-development-llc/app', issue: 5 }, ['https://github.com/software-development-llc/app/pull/8'], 1);
    timer(PR_FOLLOW_EVERY_MS)?.fn();
    await flush();
    await flush();
    expect(asked).toEqual(['pr']);
    const turn = t.raw.query(`SELECT kind, scope, text FROM crew_job WHERE hire_id = ?`).get(HIRE) as { kind: string; scope: string; text: string };
    expect(turn).toMatchObject({ kind: 'routine', scope: 'owner' });
    expect(turn.text).toContain('was merged');
    rt.stop();
    expect(timer(PR_FOLLOW_EVERY_MS)).toBeUndefined();
    expect(timer(AUTO_BUILD_EVERY_MS)).toBeUndefined();
  });

  test('a follow-up of a build asked for in a conversation is queued to answer there', async () => {
    const { t, rt, timer } = autonomous();
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, parent_inbound) VALUES (?, ?, 'software-development-llc/app', 5, ?, 'done', ?)`).run(uuid(60), HIRE, PERSON, uuid(61));
    followBuildPrs(t.db, { id: uuid(60), hire_id: HIRE, repo: 'software-development-llc/app', issue: 5 }, ['https://github.com/software-development-llc/app/pull/8'], 1);
    timer(PR_FOLLOW_EVERY_MS)?.fn();
    await flush();
    await flush();
    const turn = t.raw.query(`SELECT j.id, t.inbound_id FROM crew_job j JOIN crew_turn_inbound t ON t.job_id = j.id WHERE j.hire_id = ?`).get(HIRE) as { id: string; inbound_id: string };
    expect(turn.inbound_id).toBe(uuid(61));
    rt.stop();
  });

  test('automatic builds poll on their timer and hand an approved Bot issue to the hire', async () => {
    const { t, rt, asked, timer } = autonomous();
    timer(AUTO_BUILD_EVERY_MS)?.fn();
    await flush();
    await flush();
    expect(asked).toEqual(['board']);
    expect(t.raw.query(`SELECT repo, issue FROM crew_auto_build`).all()).toEqual([{ repo: 'software-development-llc/app', issue: 5 }]);
    rt.stop();
  });

  test('without boards from the Hub, or on Windows for builds, nothing is read', async () => {
    const off = autonomous({ features: ['build'] });
    followBuildPrs(off.t.db, { id: uuid(60), hire_id: HIRE, repo: 'software-development-llc/app', issue: 5 }, ['https://github.com/software-development-llc/app/pull/8'], 1);
    off.timer(PR_FOLLOW_EVERY_MS)?.fn();
    off.timer(AUTO_BUILD_EVERY_MS)?.fn();
    await flush();
    expect(off.asked).toEqual([]);
    off.rt.stop();
    const win = autonomous({ platform: 'win32' });
    win.timer(AUTO_BUILD_EVERY_MS)?.fn();
    await flush();
    expect(win.asked).toEqual([]);
    win.rt.stop();
  });

  test('an idle hire checks in on the schedule timer once a directory is given, and not without one', async () => {
    const t = setup();
    t.rt.stop();
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ homeMachineId: MACHINE, state: 'active', ownerId: PERSON, ownerTimezone: 'UTC', products: ['fresh'] }));
    const hub = { routinesHeldForSkew: () => false, clockSkewMs: () => 0, canStart: () => true, knownEpoch: () => 1, sendRoutineFired: () => true };
    const allDay = { workingHours: { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59' }, timezone: 'UTC' };
    for (const directory of [undefined, () => allDay]) {
      const rt = startCrewRuntime({ ...t.deps, schedule: { hub, machineId: () => MACHINE, tellOwner: () => {}, ...(directory ? { directory } : {}) } });
      t.timers.find((x) => x.ms === SCHEDULE_TICK_MS && x.live)?.fn();
      await flush();
      rt.stop();
    }
    const rows = t.db.prepare(`SELECT kind FROM crew_check_in`).all();
    expect(rows).toEqual([{ kind: 'check-in' }]);
    expect(t.children).toHaveLength(1);
  });

  test("a replaced runtime's run still holds its hire and slot, and its end lets the new runtime start the next job", async () => {
    const t = setup();
    const slots = new RunSlots(() => 2);
    let current: ReturnType<typeof startCrewRuntime> | null = null;
    t.rt.stop();
    const first = startCrewRuntime({ ...t.deps, slots, settled: () => void current?.loop.tick() });
    current = first;
    t.job(1);
    t.hub.emit('job');
    await flush();
    expect(t.children).toHaveLength(1);
    first.stop();
    const second = startCrewRuntime({ ...t.deps, slots, settled: () => void current?.loop.tick() });
    current = second;
    t.job(2);
    await second.loop.tick();
    expect(t.children).toHaveLength(1);
    t.children[0].finish();
    await flush();
    await flush();
    expect(t.children).toHaveLength(2);
    expect(second.loop.running()).toEqual([HIRE]);
    expect(first.loop.running()).toEqual([]);
    second.stop();
  });

  test("a run the account's usage limit rejects holds that account until the reported reset", async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job');
    await flush();
    t.children[0].limited();
    await flush();
    expect(t.holds.rateLimitedUntil('a1', Date.parse('2026-11-27T12:00:00Z'))).toBe(1_900_000_000_000);
    expect(t.hub.replies).toEqual([]);
  });

  test('a delivered job runs; its reply and one usage record go to the Hub, and the window reading reaches the account', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    expect(t.children).toHaveLength(1);
    t.children[0].finish();
    expect(t.hub.replies).toEqual([[uuid(1), 'ok']]);
    expect(t.hub.usage).toEqual([[uuid(1), expect.objectContaining({ accountUuid: 'u-a1', inputTokens: 2, windows: [expect.objectContaining({ name: 'five_hour', utilization: 0.5 })] })]]);
    expect(t.records.get('a1')?.fiveHour?.pct).toBe(50);
  });

  test('a held run is reported to the Hub as a hold audit, once', async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup' }) });
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.audits).toEqual([['hold', { state: 'held:setup' }, HIRE]]);
  });

  test("a setup hold with a reason tells the job's conversation once, without its reply", async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }) });
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.sends).toEqual([[uuid(1), expect.objectContaining({ inboundId: uuid(1), text: expect.stringContaining('the tools host is down') })]]);
    expect(t.hub.replies).toEqual([]);
    t.rt.stop();
    const again = startCrewRuntime(t.deps);
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.sends).toHaveLength(1);
    again.stop();
  });

  test("a held answer to an ask tells the asking owner conversation, never the person who answered", async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }) });
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'hi', 'done')`).run(uuid(1), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_ask (id, hire_id, job_id, thread_key, scope, requested_by) VALUES (?, ?, ?, 'chat:owner', 'owner', ?)`).run(uuid(50), HIRE, uuid(1), PERSON);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'circle', 'bo@bodhi.test', 'the answer', ?)`).run(uuid(3), HIRE, uuid(50));
    t.hub.emit('job', { id: uuid(3) });
    await flush();
    expect(t.hub.sends).toEqual([[uuid(1), expect.objectContaining({ inboundId: uuid(1), text: expect.stringContaining('the tools host is down') })]]);
    expect(t.hub.replies).toEqual([]);
  });

  test.each([
    ['asked from a circle conversation', 'circle', uuid(50)],
    ['whose ask this machine never sent', 'owner', uuid(51)],
  ])('a held answer %s tells nobody', async (_name, scope, askId) => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }) });
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, ?, ?, 'hi', 'done')`).run(uuid(1), HIRE, scope, PERSON);
    t.raw.query(`INSERT INTO crew_ask (id, hire_id, job_id, thread_key, scope, requested_by) VALUES (?, ?, ?, 'chat:x', ?, ?)`).run(uuid(50), HIRE, uuid(1), scope, PERSON);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'owner', 'bo@bodhi.test', 'the answer', ?)`).run(uuid(3), HIRE, askId);
    t.hub.emit('job', { id: uuid(3) });
    await flush();
    expect(t.hub.sends).toEqual([]);
    expect(t.raw.query(`SELECT json_extract(detail, '$.outcome') AS outcome FROM crew_audit WHERE event = 'held-notice'`).all()).toEqual([{ outcome: 'not-applicable' }]);
  });

  test("a held card decision tells the conversation of the message job it parked", async () => {
    const t = setup({ prepare: async () => ({ hold: 'held:setup', reason: 'the tools host is down' }) });
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'hi', 'parked')`).run(uuid(1), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, state, decision_job_id) VALUES (?, ?, ?, 'chat:owner', 'owner', ?, 'approve', 'decided', ?)`).run(uuid(60), uuid(1), HIRE, PERSON, uuid(4));
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'card', 1, 'owner', ?, 'approved')`).run(uuid(4), HIRE, PERSON);
    t.hub.emit('job', { id: uuid(4) });
    await flush();
    expect(t.hub.sends).toEqual([[uuid(1), expect.objectContaining({ inboundId: uuid(1), text: expect.stringContaining('the tools host is down') })]]);
  });

  test('a signed-out hire that recovers tells the Hub it is active once; a repeat check sends nothing', async () => {
    let hold: string | null = 'held:signed-out';
    const run: Prepared = { command: 'claude', args: [], cwd: '/', env: {}, input: 'hi', accountId: 'a1', sessionId: null, token: null };
    const t = setup({ prepare: async () => (hold ? { hold } : run) });
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    hold = null;
    t.hub.emit('job', {});
    await flush();
    t.children[0].finish();
    await flush();
    t.job(2);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(2);
    expect(t.hub.audits).toEqual([
      ['hold', { state: 'held:signed-out' }, HIRE],
      ['hold', { state: 'active' }, HIRE],
    ]);
  });

  test('one automatic hold giving way to another reports only the new one', async () => {
    let hold = 'held:signed-out';
    const t = setup({ prepare: async () => ({ hold }) });
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    hold = 'held:rate-limited';
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.audits).toEqual([
      ['hold', { state: 'held:signed-out' }, HIRE],
      ['hold', { state: 'held:rate-limited' }, HIRE],
    ]);
  });

  test('a run for a hire the Hub does not hold automatically sends no hold audit', async () => {
    const t = setup();
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ state: 'held:no-home' }));
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(1);
    expect(t.hub.audits).toEqual([]);
  });

  test('a hire the Hub last showed automatically held is reported active by its first run after a restart', async () => {
    const t = setup();
    t.db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 1, ?)`).run(HIRE, JSON.stringify({ state: 'held:signed-out' }));
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.children[0].finish();
    await flush();
    t.job(2);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(2);
    expect(t.hub.audits).toEqual([['hold', { state: 'active' }, HIRE]]);
  });

  test('a renewal starts a job that was waiting for its lease', async () => {
    const t = setup();
    t.hub.leased = false;
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(0);
    t.hub.leased = true;
    t.hub.emit('renewed', [HIRE]);
    await flush();
    expect(t.children).toHaveLength(1);
  });

  test('interrupt reaches the running run', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.rt.interrupt(HIRE);
    expect(t.children[0].signals).toEqual(['SIGINT']);
  });

  test('stopHire resolves once the run exits, and kills a run that ignores the interrupt', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    let stopped = false;
    const stopping = t.rt.stopHire(HIRE, 5).then(() => (stopped = true));
    await flush();
    expect(t.children[0].signals).toEqual(['SIGINT']);
    expect(stopped).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.children[0].signals).toEqual(['SIGINT', 'SIGKILL']);
    t.children[0].finish();
    await stopping;
    expect(stopped).toBe(true);
    await t.rt.stopHire(HIRE, 5);
  });

  test('an applied edit_result carries the account change; welcome settles orphans', () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_hire_cache (hire_id, rev) VALUES (?, 1)`).run(HIRE);
    t.raw.query(`INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id) VALUES (?, 'chat:owner', NULL, 'a0')`).run(HIRE);
    expect(t.rt.changer.change(HIRE, { id: 'a1', label: 'Work', configDir: '/acct/a1', email: null } as ClaudeAccount)).toEqual({ editId: 'e1' });
    t.hub.emit('edit-result', { type: 'edit_result', id: 'e1', result: 'applied' });
    expect((t.raw.query(`SELECT account_id FROM crew_thread`).get() as { account_id: string }).account_id).toBe('a1');
    t.raw.query(`INSERT INTO crew_sync_state (key, value) VALUES ('account-change:gone', '{"hireId":"h","accountId":"a1","configDir":"/x"}')`).run();
    t.hub.emit('welcome', {});
    expect(t.raw.query(`SELECT key FROM crew_sync_state WHERE key LIKE 'account-change:%'`).all()).toEqual([]);
  });

  test('a login nearing its end reminds once, on the hourly check', () => {
    const t = setup();
    t.signIn.recordSignIn('a1', Date.parse('2026-11-27T12:00:00Z'));
    expect(t.rt.checkReminders()).toBe(0);
    t.advance(LOGIN_LIFETIME_MS - 60_000);
    const hourly = t.timers.find((x) => x.ms === REMINDER_CHECK_MS);
    hourly?.fn();
    hourly?.fn();
    expect(t.reminders).toEqual(['Work:login']);
  });

  test('a login seen on the hourly check starts its reminder clock, with no sign-in recorded through the app', () => {
    const t = setup();
    t.loggedIn.a1 = true;
    t.rt.checkReminders();
    t.advance(LOGIN_LIFETIME_MS - 60_000);
    t.loggedIn.a1 = undefined;
    expect(t.rt.checkReminders()).toBe(1);
    expect(t.reminders).toEqual(['Work:login']);
  });

  test('two clean quits leave a running job retryable with no error reply; a crash still counts', async () => {
    const t = setup();
    const job = () => t.raw.query(`SELECT state, attempts, reply_owed FROM crew_job WHERE id = ?`).get(uuid(1));
    const restart = () => {
      initializeCrewTables(t.db);
      return startCrewRuntime(t.deps);
    };
    const runOnce = async () => {
      t.hub.emit('job', {});
      await flush();
    };
    t.job(1);
    await runOnce();
    t.rt.quit();
    let rt = restart();
    expect(job()).toEqual({ state: 'queued', attempts: 0, reply_owed: 0 });
    await runOnce();
    rt.quit();
    rt = restart();
    expect(job()).toEqual({ state: 'queued', attempts: 0, reply_owed: 0 });
    expect(t.children).toHaveLength(2);
    await runOnce();
    rt.stop();
    rt = restart();
    expect(job()).toEqual({ state: 'queued', attempts: 1, reply_owed: 0 });
    await runOnce();
    rt.stop();
    expect(t.hub.replies).toEqual([]);
    rt = restart();
    expect(job()).toEqual({ state: 'dead', attempts: 2, reply_owed: 0 });
    expect(t.hub.replies).toEqual([[uuid(1), ERROR_REPLY]]);
    rt.stop();
  });

  test('a clean quit gives the attempt back once, however the interrupted run then settles', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.rt.quit();
    t.children[0].finish();
    await flush();
    expect(t.raw.query(`SELECT state, attempts FROM crew_job WHERE id = ?`).get(uuid(1))).toEqual({ state: 'queued', attempts: 0 });
  });

  test('a message run shows typing when it starts and on the cadence while it works, and stops before its reply', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.typing).toEqual([uuid(1)]);
    const timer = t.timers.find((x) => x.ms === TYPING_EVERY_MS && x.live);
    expect(timer).toBeDefined();
    timer?.fn();
    expect(t.hub.typing).toEqual([uuid(1), uuid(1)]);
    t.children[0].finish();
    expect(timer?.live).toBe(false);
    expect(t.hub.replies).toEqual([[uuid(1), 'ok']]);
  });

  test('a routine run shows no typing', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'routine', 1, 'owner', ?, 'hi')`).run(uuid(2), HIRE, PERSON);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(1);
    expect(t.hub.typing).toEqual([]);
    expect(t.timers.some((x) => x.ms === TYPING_EVERY_MS)).toBe(false);
  });

  test('the asking run and the run that brings its answer both reach the conversation, under different frame ids', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    t.children[0].finish();
    t.raw.query(`INSERT INTO crew_ask (id, hire_id, job_id, thread_key, scope, requested_by) VALUES (?, ?, ?, 'thread-1', 'owner', ?)`).run(uuid(50), HIRE, uuid(1), PERSON);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'circle', 'bo@bodhi.test', 'the answer', ?)`).run(uuid(3), HIRE, uuid(50));
    t.hub.emit('job', { id: uuid(3) });
    await flush();
    t.children[1].finish();
    expect(t.hub.replies).toEqual([[uuid(1), 'ok']]);
    expect(t.hub.sends).toEqual([[uuid(1), { id: expect.any(String), text: 'ok', tainted: expect.any(Boolean), inboundId: uuid(1) }]]);
    expect((t.hub.sends[0][1] as { id: string }).id).not.toBe(uuid(1));
  });

  test("the reply to an answer goes to the owner's conversation, never to the person who answered", async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state) VALUES (?, ?, 1, 'owner', ?, 'hi', 'done')`).run(uuid(1), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_ask (id, hire_id, job_id, thread_key, scope, requested_by) VALUES (?, ?, ?, 'chat:owner', 'owner', ?)`).run(uuid(50), HIRE, uuid(1), PERSON);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'circle', 'bo@bodhi.test', 'the answer', ?)`).run(uuid(3), HIRE, uuid(50));
    t.hub.emit('job', { id: uuid(3) });
    await flush();
    t.children[0].finish();
    expect(t.hub.replies).toEqual([]);
    expect(t.hub.sends).toEqual([[uuid(1), expect.objectContaining({ text: 'ok', inboundId: uuid(1) })]]);
    expect(JSON.stringify(t.hub.sends)).not.toContain('bo@bodhi.test');
    expect(t.raw.query(`SELECT thread_key FROM crew_run WHERE job_id = ?`).get(uuid(3))).toEqual({ thread_key: `chat:owner:ask:${uuid(50)}` });
  });

  test("a routine run's answer is sent to the owner's UPN, headed by the routine, and never as a reply", async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'routine', 1, 'owner', ?, ?)`).run(uuid(2), HIRE, PERSON, 'Triage the board.\nPost what needs a decision.');
    t.hub.emit('job', {});
    await flush();
    t.children[0].finish();
    expect(t.hub.replies).toEqual([]);
    expect(t.hub.sends).toEqual([[uuid(2), { id: expect.any(String), text: 'Routine: Triage the board.\n\nok', tainted: false, recipient: 'owner@bodhi.test' }]]);
  });

  test('a routine run that read untrusted content sends its answer marked tainted, for the Hub to card', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'routine', 1, 'owner', ?, 'Triage.')`).run(uuid(2), HIRE, PERSON);
    t.hub.emit('job', {});
    await flush();
    const run = t.raw.query(`SELECT thread_key FROM crew_run WHERE job_id = ?`).get(uuid(2)) as { thread_key: string };
    markTainted(t.db, HIRE, run.thread_key, 'web_fetch');
    t.children[0].finish();
    expect(t.hub.sends.map(([, s]) => s.tainted)).toEqual([true]);
    expect(t.hub.replies).toEqual([]);
  });

  test("with the owner's UPN not yet known, a routine's answer is neither sent nor replied", async () => {
    const t = setup();
    t.hub.ownerUpn = null;
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'routine', 1, 'owner', ?, 'Triage.')`).run(uuid(2), HIRE, PERSON);
    t.hub.emit('job', {});
    await flush();
    t.children[0].finish();
    expect(t.hub.sends).toEqual([]);
    expect(t.hub.replies).toEqual([]);
  });

  test('a build run marks its build running, and its end records the PR and reports to the asking conversation', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'build', 1, 'owner', ?, 'Build')`).run(uuid(2), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, job_id, parent_inbound, requested_by) VALUES (?, ?, 'software-development-llc/app', 5, ?, ?, ?)`).run(uuid(2), HIRE, uuid(2), uuid(3), PERSON);
    t.hub.emit('job', {});
    await flush();
    expect(t.hub.audits.map(([e]) => e)).toContain('build.start');
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('running');
    t.children[0].finish();
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('done');
    expect(t.hub.audits.map(([e]) => e)).toContain('build.end');
    expect(t.hub.replies).toEqual([]);
    expect(t.hub.sends).toEqual([[uuid(2), expect.objectContaining({ inboundId: uuid(3), tainted: false })]]);
    expect(t.dirs.removed).toEqual([`${HIRE}/${uuid(2)}`]);
  });

  test('an approved build held at prepare stays queued, then is stopped and reported once the token window passes', async () => {
    const t = setup({ prepare: async () => ({ hold: 'signed-out' }) });
    const approvedAt = Date.parse('2026-11-27T12:00:00Z');
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'build', 1, 'owner', ?, 'Build')`).run(uuid(2), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, job_id, parent_inbound, requested_by, approved_at) VALUES (?, ?, 'software-development-llc/app', 5, ?, ?, ?, ?)`).run(uuid(2), HIRE, uuid(2), uuid(3), PERSON, approvedAt);
    const open = () => (t.raw.query(`SELECT COUNT(*) AS n FROM crew_build WHERE state IN ('queued', 'running') AND job_id IS NOT NULL`).get() as { n: number }).n;
    const states = () => [t.raw.query(`SELECT state FROM crew_build`).get(), t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(uuid(2))];
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toEqual([]);
    expect(states()).toEqual([{ state: 'queued' }, { state: 'queued' }]);
    t.advance(BUILD_TOKEN_WINDOW_MS - 1);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect(open()).toBe(1);
    t.advance(1);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect(states()).toEqual([{ state: 'stopped' }, { state: 'dead' }]);
    expect(open()).toBe(0);
    expect(t.hub.audits.filter(([e]) => e === 'build.end')).toEqual([['build.end', expect.objectContaining({ build: uuid(2), state: 'stopped' }), HIRE]]);
    expect(t.hub.sends).toEqual([[uuid(2), expect.objectContaining({ inboundId: uuid(3), text: expect.stringContaining(HELD_TOO_LONG_TEXT) })]]);
  });

  test('the hourly sweep removes only the folders of builds no longer live', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state) VALUES (?, ?, 'o/r', 1, ?, 'queued'), (?, ?, 'o/r', 2, ?, 'running'), (?, ?, 'o/r', 3, ?, 'done'), (?, ?, 'o/r', 4, ?, 'failed')`)
      .run(uuid(20), HIRE, PERSON, uuid(21), HIRE, PERSON, uuid(22), HIRE, PERSON, uuid(23), HIRE, PERSON);
    t.dirs.present.push(uuid(20), uuid(21), uuid(22), uuid(23), uuid(24));
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect(t.dirs.swept.at(-1)).toEqual([uuid(22), uuid(23), uuid(24)]);
    expect(t.dirs.removed).toEqual([]);
  });

  test('a build a restart cut off is reported at start, or at welcome once the owner is known', () => {
    const t = setup();
    t.rt.stop();
    t.hub.ownerUpn = null;
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, state, text) VALUES (?, ?, 'build', 1, 'owner', ?, 'dead', 'Build')`).run(uuid(2), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, job_id, requested_by, state, report_owed) VALUES (?, ?, 'software-development-llc/app', 5, ?, ?, 'failed', 1)`).run(uuid(2), HIRE, uuid(2), PERSON);
    const rt = startCrewRuntime(t.deps);
    expect(t.hub.sends).toEqual([]);
    t.hub.ownerUpn = 'owner@bodhi.test';
    t.hub.emit('welcome', {});
    expect(t.hub.audits.filter(([e]) => e === 'build.end')).toEqual([['build.end', expect.objectContaining({ build: uuid(2), state: 'failed' }), HIRE]]);
    expect(t.hub.sends).toEqual([[uuid(2), expect.objectContaining({ recipient: 'owner@bodhi.test' })]]);
    rt.stop();
  });

  test('an undecided build card older than a day is expired on the hourly sweep', () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, parent_job, parent_inbound, requested_by, created_at) VALUES (?, ?, 'software-development-llc/app', 5, ?, ?, ?, '2026-11-27 11:00:00')`).run(uuid(2), HIRE, uuid(1), uuid(3), PERSON);
    t.advance(22 * 3_600_000);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('queued');
    t.advance(2 * 3_600_000);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('stopped');
    expect(t.hub.sends).toEqual([[uuid(1), expect.objectContaining({ inboundId: uuid(3) })]]);
  });

  test('a build parked on a card past the build deadline is timed out on the hourly sweep', () => {
    const t = setup();
    const startedAt = t.advance(0);
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, 'build', 1, 'owner', ?, 'Build', 'parked')`).run(uuid(2), HIRE, PERSON);
    t.raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, job_id, parent_inbound, requested_by, state, started_at) VALUES (?, ?, 'software-development-llc/app', 5, ?, ?, ?, 'running', ?)`).run(uuid(2), HIRE, uuid(2), uuid(3), PERSON, startedAt);
    t.advance(BUILD_DEADLINE_MS - 1);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('running');
    t.advance(1);
    t.timers.find((x) => x.ms === REMINDER_CHECK_MS)?.fn();
    expect((t.raw.query(`SELECT state FROM crew_build`).get() as { state: string }).state).toBe('timed_out');
  });

  test('typing that fails never holds the run', async () => {
    const t = setup();
    t.hub.typingFails = true;
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    expect(t.children).toHaveLength(1);
    const timer = t.timers.find((x) => x.ms === TYPING_EVERY_MS && x.live);
    expect(timer).toBeDefined();
    expect(() => timer?.fn()).not.toThrow();
    t.hub.typingFails = false;
    timer?.fn();
    expect(t.hub.typing).toEqual([uuid(1)]);
    t.children[0].finish();
    expect(t.hub.replies).toEqual([[uuid(1), 'ok']]);
  });

  test('stop clears the timer, unhooks the Hub and interrupts runs', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', {});
    await flush();
    t.rt.stop();
    expect(t.timers.every((x) => !x.live)).toBe(true);
    expect(t.children[0].signals).toEqual(['SIGINT']);
    expect(t.hub.listenerCount('job')).toBe(0);
  });
});

describe('crew runtime cards', () => {
  test('a run that parks on a card resumes from the decision on the same thread', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    const asked = t.rt.broker.ask({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON }, { tool_name: 'WebFetch', input: { url: 'https://example.com' } });
    expect(t.hub.cards).toHaveLength(1);
    const [jobId, card] = t.hub.cards[0];
    expect(jobId).toBe(uuid(1));
    expect(card).toMatchObject({ kind: 'permission', inboundId: uuid(1), tainted: false });
    t.rt.loop.park(uuid(1));
    t.children[0].finish();
    await asked;
    await flush();
    expect(t.ended).toEqual([uuid(1)]);
    expect((t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(uuid(1)) as { state: string }).state).toBe('parked');
    t.hub.emit('card-decision', { type: 'card_decision', id: uuid(2), hireId: HIRE, epoch: 1, raiseId: card.id, decision: 'approved', decidedBy: PERSON });
    await flush();
    expect(t.children).toHaveLength(2);
    const run = t.raw.query(`SELECT thread_key FROM crew_run WHERE job_id = ?`).get(uuid(2)) as { thread_key: string };
    expect(run.thread_key).toBe('chat:owner');
  });

  test("the decided card's run replies to the parked message's inbound row, which the Hub accepts", async () => {
    const t = setup();
    t.hub.inbound = new Set([uuid(1)]);
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    const asked = t.rt.broker.ask({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON }, { tool_name: 'WebFetch', input: { url: 'https://example.com' } });
    const [, card] = t.hub.cards[0];
    t.rt.loop.park(uuid(1));
    t.children[0].finish();
    await asked;
    await flush();
    t.hub.emit('card-decision', { type: 'card_decision', id: uuid(2), hireId: HIRE, epoch: 1, raiseId: card.id, decision: 'approved', decidedBy: PERSON });
    await flush();
    t.children[1].finish();
    await flush();
    expect(t.hub.replies).toEqual([[uuid(1), 'ok']]);
    expect(t.hub.accepted).toEqual([[uuid(1), 'ok']]);
  });

  test('a card the Hub refused answers the waiting call at once', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    const asked = t.rt.broker.ask({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON }, { tool_name: 'WebFetch', input: { url: 'https://example.com' } });
    const [, card] = t.hub.cards[0];
    t.hub.emit('card-refused', card.id);
    expect(await asked).toMatchObject({ behavior: 'deny' });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
  });

  test('an interrupt while a run waits on a card parks the job; only the decision runs it again', async () => {
    const t = setup();
    t.job(1);
    t.hub.emit('job', { id: uuid(1) });
    await flush();
    void t.rt.broker.ask({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON }, { tool_name: 'WebFetch', input: { url: 'https://example.com' } });
    const [, card] = t.hub.cards[0];
    t.rt.interrupt(HIRE);
    t.children[0].finish();
    await flush();
    expect(t.raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(uuid(1))).toEqual({ state: 'parked' });
    t.hub.emit('renewed', [{ hireId: HIRE, epoch: 1 }]);
    await flush();
    expect(t.children).toHaveLength(1);
    t.hub.emit('card-decision', { type: 'card_decision', id: uuid(2), hireId: HIRE, epoch: 1, raiseId: card.id, decision: 'approved', decidedBy: PERSON });
    await flush();
    expect(t.children).toHaveLength(2);
  });

  test('a card decision that cannot be handled throws to the Hub client, which then does not ack it', () => {
    const t = setup();
    t.raw.exec('DROP TABLE crew_card');
    expect(() => t.hub.emit('card-decision', { type: 'card_decision', id: uuid(2), hireId: HIRE, epoch: 1, raiseId: uuid(3), decision: 'approved', decidedBy: PERSON })).toThrow();
  });
});
