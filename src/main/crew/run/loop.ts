/**
 * The run loop: queued jobs start in free slots while their lease holds, and
 * each run is settled from its stream. A run finished only on the final
 * `result` event; the exit code is never read, since `claude` exits 0 on SIGINT.
 */
import { spawn as spawnProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { createInterface } from 'readline';
import type Database from 'better-sqlite3';
import log from 'electron-log';
import type { UsageObservation } from '../../usage-meter';
import { writeAudit } from '../audit';
import { CREW_JOB_MAX_ATTEMPTS } from '../crew-tables-sql';
import { isAuthFailure } from '../crew-token';
import type { RunScope } from '../protocol';
import { sessionLost } from './sessions';
import type { RunSlots, SlotKind } from './slots';
import { parseRateLimitEvent, parseRejection, runUsage, type RunUsage } from './usage-stream';
import { isResumeLead, wroteIn, type ResumeLead } from './interrupted';
import { isTainted, markClonesWritten, markTainted } from '../taint';
import { mayWriteClones, useTaintSource } from './use-taint';

export const ERROR_REPLY = 'I hit an error on this one.';
export const MAX_ATTEMPTS = CREW_JOB_MAX_ATTEMPTS;

export interface CrewJob {
  id: string;
  hireId: string;
  kind: 'message' | 'routine' | 'card' | 'build';
  epoch: number;
  scope: RunScope;
  requestedBy: string;
  sender: string;
  text: string;
  attempts: number;
  /** Set when another hire sent this job. */
  fromHireId?: string | null;
  /** The sending run had read untrusted content. */
  tainted?: boolean;
  /** An answer to a question this hire asked. */
  askId?: string | null;
  /** Set when this run carries on one that was stopped. */
  resumeLead?: ResumeLead | null;
}

export interface PreparedRun {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  input: string;
  accountId: string;
  sessionId: string | null;
  /** Written to descriptor 3, then closed; null on the login fallback. */
  token: string | null;
}

/** `reason` is shown to the owner; `detail` is the error behind it, kept to the local audit. */
export type Prepared = PreparedRun | { hold: string; reason?: string; detail?: string };

/** `not-applicable` is final for that job and reason; `retry` tries it again on the next hold. */
export type HoldNoticeResult = 'sent' | 'not-applicable' | 'retry';

export const heldNotice = (reason: string): string => `I can't start yet: ${reason}. I'll pick this up as soon as it clears.`;

export interface RunChild {
  readonly pid?: number;
  write(input: string): void;
  onLine(stream: 'stdout' | 'stderr', cb: (line: string) => void): void;
  onClose(cb: () => void): void;
  kill(signal: NodeJS.Signals): void;
}

export interface FinishedRun {
  runId: string;
  job: CrewJob;
  accountId: string;
  startedAt: number;
  durationMs: number;
  model: string;
  usage: RunUsage;
  observation: UsageObservation | null;
}

export type BuildEnd = 'done' | 'failed' | 'timed_out' | 'stopped';
export const BUILD_DEADLINE_MS = 8 * 60 * 60 * 1000;
export const BUILD_KILL_GRACE_MS = 10_000;

export type RunOutcome = 'done' | 'interrupted' | 'signed-out' | 'rate-limited' | 'lost-session' | 'held' | 'parked' | 'died' | 'dead';

export interface RunLoopDeps {
  db: Database.Database;
  slots: RunSlots;
  canStart(hireId: string, epoch: number): boolean;
  prepare(job: CrewJob, threadKey: string, runId: string): Promise<Prepared>;
  /** The thread a card job resumes on; other jobs use threadKeyFor. */
  threadKeyOf?(job: CrewJob): string | null;
  spawn(run: PreparedRun): RunChild;
  reply(jobId: string, text: string): boolean;
  onSignedOut(hireId: string, accountId: string): void;
  /** The account's usage limit was hit; runs on it are held until `until`. */
  onRateLimited?(accountId: string, until: number): void;
  onFinished?(run: FinishedRun): void;
  onUsageObserved?(accountId: string, observation: UsageObservation): void;
  onSettled?(jobId: string, outcome: RunOutcome): void;
  /** The run's process is up and has its input. Best effort: a throw is logged and the run goes on. */
  onWorking?(job: CrewJob): void;
  /** Once per distinct hold of a hire, so the Hub can show it and route the hire's work elsewhere. */
  onHeld?(hireId: string, hold: string): void;
  /** Tells the conversation the job's reply goes to why it is held, leaving that reply unsent. */
  holdNotice?(job: CrewJob, text: string): HoldNoticeResult;
  /** A run of the hire got past every hold and is about to start. */
  onUnheld?(hireId: string): void;
  /** A run held on an undecided card parks on an interrupt instead of being re-queued. */
  waitingOnCard?(jobId: string): boolean;
  /** A build ended; its final text is the report. A build is never retried or answered as a chat. */
  onBuildEnded?(job: CrewJob, state: BuildEnd, text: string): void;
  buildDeadlineMs?: number;
  /** How long a build past its deadline has to exit on SIGINT before it is killed. */
  buildKillGraceMs?: number;
  setTimer?(fn: () => void, ms: number): () => void;
  now?(): number;
  newId?(): string;
}

interface Active {
  runId: string;
  job: CrewJob;
  threadKey: string;
  release(): void;
  startedAt: number;
  interrupted: boolean;
  /** The run called a tool that can change something. */
  wrote: boolean;
  parked: boolean;
  settled: boolean;
  child: RunChild | null;
  prepared: PreparedRun | null;
  result: Record<string, unknown> | null;
  model: string;
  authFailed: boolean;
  stderr: string[];
  observation: UsageObservation | null;
  limitedUntil: number | null;
  attemptReturned: boolean;
  timedOut: boolean;
  clearDeadline: () => void;
}

export interface RunFilter {
  /** Include the hire's build; a chat stop leaves it running. */
  builds?: boolean;
}

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const SLOT_OF: Record<CrewJob['kind'], SlotKind> = { build: 'build', routine: 'routine', message: 'chat', card: 'chat' };
const slotKind = (job: Pick<CrewJob, 'kind'>): SlotKind => SLOT_OF[job.kind];

/** One session per run scope, so a circle run never resumes an owner session. A build's job id is its build id. */
export function threadKeyFor(job: Pick<CrewJob, 'kind' | 'scope' | 'fromHireId'> & { id?: string }): string {
  if (job.kind === 'build') return `build:${job.id}`;
  if (job.kind === 'message' && job.scope === 'owner' && job.fromHireId) return `chat:owner:hire:${job.fromHireId}`;
  return `${slotKind(job)}:${job.scope}`;
}

function buildEndState(run: Pick<Active, 'interrupted' | 'timedOut'>, ok: boolean): BuildEnd {
  if (ok && !run.interrupted) return 'done';
  if (run.timedOut) return 'timed_out';
  return run.interrupted ? 'stopped' : 'failed';
}

function buildOutcome(run: Pick<Active, 'interrupted' | 'limitedUntil'>, state: BuildEnd, signedOut: boolean): RunOutcome {
  if (state === 'done') return 'done';
  if (run.interrupted) return 'interrupted';
  if (signedOut) return 'signed-out';
  return run.limitedUntil === null ? 'died' : 'rate-limited';
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export class RunLoop {
  private readonly active = new Map<string, Active>();
  private idle: { hireId: string; filter: RunFilter; resolve: () => void }[] = [];
  private readonly holds = new Map<string, { hold: string; reason?: string }>();
  private readonly told = new Set<string>();
  private ticking: Promise<number> | null = null;
  private again = false;
  private stopped = false;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: RunLoopDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  running(): string[] {
    return [...new Set([...this.active.values()].map((r) => r.job.hireId))];
  }

  private runsOf(hireId: string, filter: RunFilter = {}): Active[] {
    return [...this.active.values()].filter((r) => r.job.hireId === hireId && (filter.builds || r.job.kind !== 'build'));
  }

  private holdsSlot(job: CrewJob): boolean {
    return [...this.active.values()].some((r) => r.job.hireId === job.hireId && (r.job.kind === 'build') === (job.kind === 'build'));
  }

  /** Start what can start now. A call made while a tick runs makes it run once more when it ends. */
  tick(): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = this.drain().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Each job is tried once per tick, and a held hire is not tried again until the next one. */
  private async drain(): Promise<number> {
    const tried = new Set<string>();
    const heldHires = new Set<string>();
    let started = 0;
    do {
      this.again = false;
      started += await this.startQueued(tried, heldHires);
    } while (this.again);
    return started;
  }

  private queued(hireId?: string): CrewJob[] {
    const rows = this.deps.db
      .prepare(
        `SELECT id, hire_id, kind, epoch, scope, requested_by, sender, text, attempts, from_hire_id, tainted, ask_id, resume_lead FROM crew_job
         WHERE state = 'queued' AND (? IS NULL OR hire_id = ?) ORDER BY created_at, rowid`,
      )
      .all(hireId ?? null, hireId ?? null) as { id: string; hire_id: string; kind: CrewJob['kind']; epoch: number; scope: RunScope; requested_by: string; sender: string; text: string; attempts: number; from_hire_id: string | null; tainted: number; ask_id: string | null; resume_lead: string | null }[];
    return rows.map((r) => ({
      id: r.id, hireId: r.hire_id, kind: r.kind, epoch: r.epoch, scope: r.scope, requestedBy: r.requested_by, sender: r.sender, text: r.text, attempts: r.attempts,
      fromHireId: r.from_hire_id, tainted: r.tainted === 1, askId: r.ask_id, resumeLead: isResumeLead(r.resume_lead) ? r.resume_lead : null,
    }));
  }

  private async startQueued(tried: Set<string>, heldHires: Set<string>): Promise<number> {
    let started = 0;
    for (;;) {
      const jobs = this.queued().filter((j) => !tried.has(j.id) && !heldHires.has(j.hireId) && !this.holdsSlot(j) && this.deps.canStart(j.hireId, j.epoch));
      const byId = new Map(jobs.map((j) => [j.id, j]));
      const picked = this.deps.slots.pick(jobs.map((j) => ({ id: j.id, hireId: j.hireId, kind: slotKind(j) })));
      if (picked.length === 0) return started;
      for (const { id } of picked) {
        const job = byId.get(id) as CrewJob;
        tried.add(job.id);
        const outcome = await this.start(job);
        if (outcome === 'started') started += 1;
        if (outcome === 'held') heldHires.add(job.hireId);
      }
    }
  }

  private async start(job: CrewJob): Promise<'started' | 'held' | 'skipped'> {
    const slot = this.deps.slots.tryAcquire(job.hireId, slotKind(job));
    if (!slot) return 'skipped';
    const db = this.deps.db;
    const marked = db.prepare(`UPDATE crew_job SET state = 'running', attempts = attempts + 1, quit_clean = 0, wrote = 0, resume_lead = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'queued'`).run(job.id);
    if (marked.changes === 0) {
      slot.release();
      return 'skipped';
    }
    const run: Active = {
      runId: this.newId(), job: { ...job, attempts: job.attempts + 1 }, threadKey: this.deps.threadKeyOf?.(job) ?? threadKeyFor(job), release: () => slot.release(), startedAt: this.now(),
      interrupted: false, wrote: false, parked: false, settled: false, child: null, prepared: null, result: null, model: '', authFailed: false, stderr: [], observation: null, limitedUntil: null, attemptReturned: false,
      timedOut: false, clearDeadline: () => undefined,
    };
    this.active.set(job.id, run);
    const record = () => db.prepare(`INSERT INTO crew_run (id, job_id, hire_id, thread_key) VALUES (?, ?, ?, ?)`).run(run.runId, job.id, job.hireId, run.threadKey);
    let prepared: Prepared;
    try {
      prepared = await this.deps.prepare(run.job, run.threadKey, run.runId);
    } catch (err) {
      log.warn('[Crew] could not prepare a run', err);
      record();
      this.settle(run);
      return 'started';
    }
    if ('hold' in prepared) {
      this.finishAs(run, 'held', { requeue: true });
      const last = this.holds.get(job.hireId);
      if (last?.hold !== prepared.hold || last.reason !== prepared.reason) {
        writeAudit(db, job.hireId, 'run-held', { jobId: job.id, hold: prepared.hold, reason: prepared.reason, detail: prepared.detail });
      }
      if (last?.hold !== prepared.hold) this.deps.onHeld?.(job.hireId, prepared.hold);
      this.holds.set(job.hireId, { hold: prepared.hold, reason: prepared.reason });
      if (prepared.reason) this.noticeHeldHire(run.job, prepared.reason);
      return 'held';
    }
    this.holds.delete(job.hireId);
    this.deps.onUnheld?.(job.hireId);
    record();
    run.prepared = prepared;
    db.prepare(`UPDATE crew_run SET account_id = ?, session_id = ? WHERE id = ?`).run(prepared.accountId, prepared.sessionId, run.runId);
    if (run.interrupted) {
      this.settle(run);
      return 'started';
    }
    try {
      const child = this.deps.spawn(prepared);
      run.child = child;
      if (child.pid !== undefined) db.prepare(`UPDATE crew_run SET pid = ? WHERE id = ?`).run(child.pid, run.runId);
      child.onLine('stdout', (line) => this.onStdout(run, line));
      child.onLine('stderr', (line) => this.onStderr(run, line));
      child.onClose(() => this.settle(run));
      child.write(prepared.input);
      if (job.kind === 'build') this.armDeadline(run);
    } catch (err) {
      log.warn('[Crew] could not start a run', err);
      try {
        run.child?.kill('SIGKILL');
      } catch (killErr) {
        log.warn('[Crew] could not kill a run that failed to start', killErr);
      }
      this.settle(run);
      return 'started';
    }
    try {
      if (!run.settled) this.deps.onWorking?.(run.job);
    } catch (err) {
      log.warn('[Crew] could not report a run working', err);
    }
    return 'started';
  }

  /**
   * A held hire's other queued chat jobs are not tried while it is held, so they are told too. Its routines
   * are told only when one is the job held, so one hold does not message the owner once per routine.
   * A build holds only itself.
   */
  private noticeHeldHire(held: CrewJob, reason: string): void {
    this.noticeHeld(held, reason);
    if (held.kind === 'build') return;
    for (const job of this.queued(held.hireId)) {
      if (job.id !== held.id && (job.kind === 'message' || job.kind === 'card')) this.noticeHeld(job, reason);
    }
  }

  /** Once per job and reason, kept in the audit so a restart does not look it up again. */
  private noticeHeld(job: CrewJob, reason: string): void {
    const db = this.deps.db;
    const key = `${job.id}\n${reason}`;
    if (!this.deps.holdNotice || this.told.has(key)) return;
    const told = db
      .prepare(`SELECT 1 FROM crew_audit WHERE event = 'held-notice' AND hire_id = ? AND json_extract(detail, '$.jobId') = ? AND json_extract(detail, '$.reason') = ?`)
      .get(job.hireId, job.id, reason);
    if (told) {
      this.told.add(key);
      return;
    }
    try {
      const outcome = this.deps.holdNotice(job, heldNotice(reason));
      if (outcome === 'retry') return;
      writeAudit(db, job.hireId, 'held-notice', { jobId: job.id, reason, outcome });
      this.told.add(key);
    } catch (err) {
      log.warn('[Crew] could not tell the owner a run is held', err);
    }
  }

  private armDeadline(run: Active): void {
    const setTimer = this.deps.setTimer ?? defaultTimer;
    let clearKill = (): void => undefined;
    const clearDeadline = setTimer(() => {
      run.timedOut = true;
      this.interruptRun(run);
      clearKill = setTimer(() => this.killRun(run), this.deps.buildKillGraceMs ?? BUILD_KILL_GRACE_MS);
    }, this.deadlineLeft(run));
    run.clearDeadline = () => {
      clearDeadline();
      clearKill();
    };
  }

  /** A resumed build has only what is left of the deadline since it first started. */
  private deadlineLeft(run: Active): number {
    const deadline = this.deps.buildDeadlineMs ?? BUILD_DEADLINE_MS;
    const row = this.deps.db.prepare(`SELECT started_at FROM crew_build WHERE id = ?`).get(run.job.id) as { started_at: number | null } | undefined;
    if (row?.started_at == null) return deadline;
    return Math.max(0, deadline - (this.now() - row.started_at));
  }

  /** Crew's own flag is set before the signal, so the exit is read as interrupted whatever its code. */
  interrupt(hireId: string, filter: RunFilter = {}): boolean {
    let any = false;
    for (const run of this.runsOf(hireId, filter)) any = this.interruptRun(run) || any;
    return any;
  }

  private interruptRun(run: Active): boolean {
    if (run.settled) return false;
    run.interrupted = true;
    if (this.deps.waitingOnCard?.(run.job.id)) run.parked = true;
    try {
      run.child?.kill('SIGINT');
    } catch (err) {
      log.warn('[Crew] could not signal a run', err);
    }
    return true;
  }

  /** Resolves once the hire has no run going that the filter covers. */
  whenIdle(hireId: string, filter: RunFilter = {}): Promise<void> {
    if (this.runsOf(hireId, filter).length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push({ hireId, filter, resolve }));
  }

  kill(hireId: string, filter: RunFilter = {}): void {
    for (const run of this.runsOf(hireId, filter)) this.killRun(run);
  }

  private killRun(run: Active): void {
    if (run.settled) return;
    try {
      run.child?.kill('SIGKILL');
    } catch (err) {
      log.warn('[Crew] could not kill a run', err);
    }
  }

  /** The run gave up waiting on a card: it ends parked, with no reply, and resumes from the decision. */
  park(jobId: string): boolean {
    const run = this.active.get(jobId);
    if (!run || run.settled) return false;
    run.parked = true;
    return true;
  }

  /** Starts nothing more; runs already going still settle. */
  stop(): void {
    this.stopped = true;
  }

  /** At a clean quit, before the app exits mid-run: each running job gets its attempt back and the crash cap skips it. */
  returnAttempts(): void {
    const give = this.deps.db.prepare(`UPDATE crew_job SET attempts = MAX(attempts - 1, 0), quit_clean = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'running'`);
    for (const run of this.active.values()) {
      if (run.settled || run.attemptReturned) continue;
      run.attemptReturned = give.run(run.job.id).changes > 0;
    }
  }

  interruptAll(): void {
    for (const run of [...this.active.values()]) this.interruptRun(run);
  }

  private onStdout(run: Active, line: string): void {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') run.model = event.model;
    const observation = parseRateLimitEvent(event, this.now());
    if (observation) {
      run.observation = observation;
      this.deps.db.prepare(`UPDATE crew_run SET rate_limit = ? WHERE id = ?`).run(JSON.stringify(observation), run.runId);
      if (run.prepared) this.deps.onUsageObserved?.(run.prepared.accountId, observation);
    }
    const until = parseRejection(event, this.now());
    if (until !== null) run.limitedUntil = Math.max(until, run.limitedUntil ?? 0);
    if (event.type === 'result') run.result = event;
    const outside = useTaintSource(event);
    if (outside) markTainted(this.deps.db, run.job.hireId, run.threadKey, outside);
    const { hireId, kind, scope } = run.job;
    if (kind !== 'build' && scope === 'owner' && mayWriteClones(event, hireId) && isTainted(this.deps.db, hireId, run.threadKey)) markClonesWritten(this.deps.db, hireId, run.threadKey);
    if (!run.wrote && wroteIn(event)) {
      run.wrote = true;
      this.deps.db.prepare(`UPDATE crew_job SET wrote = 1 WHERE id = ?`).run(run.job.id);
    }
  }

  private onStderr(run: Active, line: string): void {
    run.stderr.push(line);
    if (isAuthFailure(line)) run.authFailed = true;
  }

  private settle(run: Active): void {
    if (run.settled) return;
    const result = run.result;
    const resultText = typeof result?.result === 'string' ? result.result : '';
    if (run.job.kind === 'build') return this.settleBuild(run, result, resultText);
    if (this.settleStopped(run, result, resultText)) return;
    const ok = !!result && result.is_error !== true && !!run.prepared;
    if (run.limitedUntil !== null && run.prepared) this.deps.onRateLimited?.(run.prepared.accountId, run.limitedUntil);
    if (run.limitedUntil !== null && !ok) return this.finishAs(run, 'rate-limited', { requeue: true, lead: 'limit' });
    if (run.prepared?.sessionId && sessionLost(run.stderr.join('\n'))) {
      this.deps.db.prepare(`UPDATE crew_thread SET session_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE hire_id = ? AND thread_key = ?`).run(run.job.hireId, run.threadKey);
      return this.finishAs(run, 'lost-session', { requeue: true });
    }
    if (ok && result) return this.finishDone(run, result, resultText);
    if (run.job.attempts < MAX_ATTEMPTS) return this.finishAs(run, 'died', { retry: true });
    this.finishAs(run, 'dead', {});
    this.sendReply(run.job.id, ERROR_REPLY);
  }

  private signedOut(run: Active, result: Record<string, unknown> | null, resultText: string): boolean {
    return (run.authFailed && (!result || result.is_error === true)) || (result?.is_error === true && isAuthFailure(resultText));
  }

  /** A build is never retried, but its account is held and its usage reported exactly as a chat's. */
  private settleBuild(run: Active, result: Record<string, unknown> | null, text: string): void {
    const prepared = run.prepared;
    if (run.parked) {
      if (result && prepared) this.keepSession(run, result);
      return this.finishAs(run, 'parked', { park: true });
    }
    const ok = !!result && result.is_error !== true && !!prepared;
    const state = buildEndState(run, ok);
    if (prepared && run.limitedUntil !== null) this.deps.onRateLimited?.(prepared.accountId, run.limitedUntil);
    const signedOut = !!prepared && !ok && !run.interrupted && this.signedOut(run, result, text);
    let usage: RunUsage | null = null;
    if (result && prepared) {
      usage = runUsage(result);
      const sessionId = ok ? this.keepSession(run, result) : prepared.sessionId;
      this.deps.db.prepare(`UPDATE crew_run SET session_id = ?, reply_text = ?, usage = ? WHERE id = ?`).run(sessionId, text, JSON.stringify(usage), run.runId);
    }
    this.finishAs(run, buildOutcome(run, state, signedOut), {});
    if (signedOut && prepared) this.deps.onSignedOut(run.job.hireId, prepared.accountId);
    if (usage) this.reportFinished(run, usage);
    try {
      this.deps.onBuildEnded?.(run.job, state, text);
    } catch (err) {
      log.warn('[Crew] could not report a build', err);
    }
  }

  private settleStopped(run: Active, result: Record<string, unknown> | null, resultText: string): boolean {
    if (run.parked) {
      if (result && run.prepared) this.keepSession(run, result);
      this.finishAs(run, 'parked', { park: true });
    } else if (run.interrupted && run.attemptReturned && run.job.kind === 'message') {
      this.finishAs(run, 'interrupted', run.wrote ? { askResume: true } : { requeue: true, lead: 'restart' });
    } else if (run.interrupted) {
      this.finishAs(run, 'interrupted', { requeue: true });
    } else if (this.signedOut(run, result, resultText)) {
      this.finishAs(run, 'signed-out', { requeue: true });
      if (run.prepared) this.deps.onSignedOut(run.job.hireId, run.prepared.accountId);
    } else {
      return false;
    }
    return true;
  }

  private keepSession(run: Active, result: Record<string, unknown>): string | null {
    const prepared = run.prepared as PreparedRun;
    const sessionId = typeof result.session_id === 'string' ? result.session_id : prepared.sessionId;
    this.deps.db
      .prepare(
        `INSERT INTO crew_thread (hire_id, thread_key, session_id, account_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(hire_id, thread_key) DO UPDATE SET session_id = excluded.session_id, account_id = excluded.account_id, updated_at = CURRENT_TIMESTAMP`,
      )
      .run(run.job.hireId, run.threadKey, sessionId, prepared.accountId);
    return sessionId;
  }

  private finishDone(run: Active, result: Record<string, unknown>, text: string): void {
    const db = this.deps.db;
    const sessionId = this.keepSession(run, result);
    const usage = runUsage(result);
    db.prepare(`UPDATE crew_run SET session_id = ?, reply_text = ?, usage = ? WHERE id = ?`).run(sessionId, text, JSON.stringify(usage), run.runId);
    this.finishAs(run, 'done', {});
    this.sendReply(run.job.id, text);
    this.reportFinished(run, usage);
  }

  private reportFinished(run: Active, usage: RunUsage): void {
    const prepared = run.prepared as PreparedRun;
    const startedAt = run.startedAt;
    try {
      this.deps.onFinished?.({
        runId: run.runId, job: run.job, accountId: prepared.accountId, startedAt, durationMs: this.now() - startedAt, model: run.model, usage, observation: run.observation,
      });
    } catch (err) {
      log.warn('[Crew] could not report a finished run', err);
    }
  }

  private sendReply(jobId: string, text: string): void {
    try {
      if (!this.deps.reply(jobId, text)) log.warn(`[Crew] the reply for job ${jobId} was not sent`);
    } catch (err) {
      log.warn('[Crew] could not send a reply', err);
      try {
        this.deps.reply(jobId, ERROR_REPLY);
      } catch (again) {
        log.error('[Crew] could not send the error reply', again);
      }
    }
  }

  /** A requeue gives the attempt back; a retry keeps it spent. A job the fence dropped meanwhile is left dropped. */
  private finishAs(run: Active, outcome: RunOutcome, how: { requeue?: boolean; retry?: boolean; park?: boolean; askResume?: boolean; lead?: ResumeLead }): void {
    run.settled = true;
    const db = this.deps.db;
    const live = `id = ? AND state IN ('running', 'queued')`;
    if (how.requeue) {
      const back = run.attemptReturned ? 0 : 1;
      const lead = how.lead && run.job.kind === 'message' ? how.lead : null;
      db.prepare(`UPDATE crew_job SET state = 'queued', attempts = MAX(attempts - ?, 0), resume_lead = ?, updated_at = CURRENT_TIMESTAMP WHERE ${live}`).run(back, lead, run.job.id);
    } else if (how.askResume) {
      db.prepare(`UPDATE crew_job SET state = 'parked', resume_ask = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'running'`).run(run.job.id);
    } else if (how.park) {
      db.prepare(`UPDATE crew_job SET state = 'parked', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state = 'running'`).run(run.job.id);
    } else {
      let state = outcome === 'done' ? 'done' : 'dead';
      if (how.retry) state = 'queued';
      db.prepare(`UPDATE crew_job SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE ${live}`).run(state, run.job.id);
    }
    db.prepare(`UPDATE crew_run SET ended_at = CURRENT_TIMESTAMP, outcome = ?, pid = NULL WHERE id = ?`).run(outcome, run.runId);
    this.active.delete(run.job.id);
    run.clearDeadline();
    const [ready, waiting] = [this.idle.filter((w) => this.runsOf(w.hireId, w.filter).length === 0), this.idle.filter((w) => this.runsOf(w.hireId, w.filter).length > 0)];
    this.idle = waiting;
    for (const w of ready) w.resolve();
    run.release();
    this.deps.onSettled?.(run.job.id, outcome);
  }
}

/** The real child: prompt on stdin, the Crew token on descriptor 3 and then closed. */
export function spawnRun(run: PreparedRun): RunChild {
  const child = spawnProcess(run.command, run.args, {
    cwd: run.cwd,
    env: run.env,
    stdio: ['pipe', 'pipe', 'pipe', run.token === null ? 'ignore' : 'pipe'],
  });
  child.stdin?.on('error', () => undefined);
  if (run.token !== null) {
    const fd3 = child.stdio[3] as NodeJS.WritableStream | null;
    fd3?.on('error', () => undefined);
    fd3?.end(`${run.token}\n`);
  }
  const lines = (stream: NodeJS.ReadableStream | null, cb: (line: string) => void) => {
    if (stream) createInterface({ input: stream }).on('line', cb);
  };
  return {
    pid: child.pid,
    write: (input) => child.stdin?.end(input),
    onLine: (stream, cb) => lines(stream === 'stdout' ? child.stdout : child.stderr, cb),
    onClose: (cb) => {
      child.on('close', () => cb());
      child.on('error', (err) => {
        log.warn('[Crew] run process error', err.message);
        cb();
      });
    },
    kill: (signal) => {
      child.kill(signal);
    },
  };
}
