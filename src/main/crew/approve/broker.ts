/**
 * The approve broker behind --permission-prompt-tool. A request raises a
 * `permission` card through the Hub and holds the run for 120 s; with no
 * decision by then the run parks, and a later decision resumes it as a job.
 */
import { createHash, randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { textResult, type McpServerHandler } from '../mcp/host';
import { PERMISSION_CHOICES, type CardDecisionFrame, type PermissionChoice, type PermissionPayload, type RunScope } from '../protocol';
import { isTainted, wrapUntrusted, writeTainted } from '../taint';
import { alwaysAllowRule, chatRule, ruleFor, type ToolCall } from './always-allow';
import { cardLines, changesProduction, cleanRequest, commandText, scriptPath, usesKeychain, type CardOffers, type CardRequest } from './card';
import { addAllowRule, addChatRule, rulesInForce } from './rules';
import { insideWriteRoots, writeTarget, type ResolvedRoots } from './write-roots';

export const CARD_HOLD_MS = 120_000;
export const APPROVE_TOOL = 'approve';
export const REQUEST_APPROVAL_TOOL = 'request_approval';
/** Requests waiting for their call, per thread; each becomes a card or is taken by the call it names. */
export const MAX_REQUESTED = 5;
export const TOO_MANY_REQUESTS = 'Denied: too many approvals asked for on this thread. Make the calls you asked about first.';
export const REQUEST_NEEDS_WORDS = 'request_approval needs a title, why, effect and the exact command, each as text.';
export const REQUEST_NOTED = 'Noted. Now make exactly that call; the owner sees these words on its card.';
export const SUMMARY_MAX = 4000;
export const PARKED_MESSAGE =
  "This needs the owner's approval, and it is waiting on them as a card. Stop here and say you are waiting; you will be resumed when they decide.";
export const DENIED_MESSAGE = 'The owner denied this.';
export const UNRAISED_MESSAGE = 'This needs approval, and the request could not be sent. Stop here and say so.';
export const repliedMessage = (text: string): string => `The owner answered in words instead of approving: ${text}`;

export interface ApproveRun {
  jobId: string;
  hireId: string;
  threadKey: string;
  scope: RunScope;
  requestedBy: string;
  /** The run's writable roots once its settings are written; until then every file write raises a card. Checked when asked, not when the file is written, so only a clean run is allowed by them. */
  writable?(): ResolvedRoots | null;
}

export interface CardRaise {
  kind: 'permission';
  payload: PermissionPayload;
  tainted: boolean;
}

export interface BrokerDeps {
  db: Database.Database;
  /** Queue the card_raise for this job; the raise id, or null when the job is fenced or gone. */
  raiseCard(jobId: string, raiseId: string, raise: CardRaise): boolean;
  park(jobId: string): void;
  /** Whether the Hub takes a permission card's choices; without them the card is Approve or Deny. */
  choices?(): boolean;
  holdMs?: number;
  newId?(): string;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

type Decision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

interface Waiter {
  input: Record<string, unknown>;
  settle(d: Decision): void;
  timer: unknown;
}

export function inputHash(tool: string, input: unknown): string {
  return createHash('sha256').update(JSON.stringify([tool, input ?? null])).digest('hex');
}

export function permissionSummary(tool: string, input: unknown, requested: CardRequest | null = null, offers: CardOffers | null = null): string {
  const text = cardLines({ tool, input: isRecord(input) ? input : {} }, requested, offers).join('\n');
  if (text.length <= SUMMARY_MAX) return text;
  const cut = text.slice(0, SUMMARY_MAX - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

export function decisionText(tool: string | null, decision: CardDecisionFrame['decision'], replied?: string): string {
  const what = tool ? `the ${tool} call you asked about` : 'your request';
  if (replied) return `The owner answered ${what} in words instead of approving it: ${replied}`;
  return decision === 'approved'
    ? `The owner approved ${what}. Carry on from where you stopped.`
    : `The owner denied ${what}. Carry on without it.`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

interface CardRow {
  raise_id: string;
  job_id: string;
  hire_id: string;
  thread_key: string;
  scope: RunScope;
  requested_by: string;
  kind: string;
  tool: string | null;
  state: string;
  rule: string | null;
  chat_rule: string | null;
}

const isPermissionChoice = (v: unknown): v is PermissionChoice => (PERMISSION_CHOICES as readonly unknown[]).includes(v);

/** A run's sandbox binds every Bash call it makes (failIfUnavailable, allowUnsandboxedCommands false), so an owner's card would add nothing. */
const sandboxBound = (tool: string, input: Record<string, unknown>): boolean => tool === 'Bash' && (input.dangerouslyDisableSandbox === undefined || input.dangerouslyDisableSandbox === false);

const WORK_CARDS = new Set(['grant', 'needs_you', 'build', 'deploy']);

/** A build's first turn. Its why came from a chat run, so it is quoted as information, never as instructions. */
export function buildInput(repo: string, issue: number, why: string): string {
  return `Build ${repo}#${issue}, as your handbook says.\n\nWhy it was asked for:\n${wrapUntrusted('start_build', why)}`;
}

/** The turn a deploy decision resumes its thread with. Text on an approval means the Hub cannot say whether it dispatched; on a denial, why it did not. */
export function deployDecisionText(label: string, frame: Pick<CardDecisionFrame, 'decision' | 'text'>): string {
  if (frame.decision === 'approved' && frame.text) {
    return `The owner approved the deploy of ${label}, but the Hub could not confirm whether it dispatched it, so it may already be queued or running: ${frame.text} Check the repo's Actions runs before raising another deploy card, and tell the owner what you find.`;
  }
  if (frame.decision === 'approved') return `The owner approved the deploy of ${label}, and the Hub dispatched it; you did not. The crew environment reviewer still approves the run on GitHub, so say it is waiting on them until it succeeds.`;
  if (frame.text) return `The owner approved the deploy of ${label}, but the Hub did not dispatch it: ${frame.text} Nothing is running; tell the owner why.`;
  return `The owner declined the deploy of ${label}. Nothing was dispatched.`;
}

/** The turn a grant or needs_you decision resumes its thread with; `label` is what the card named. */
export function workDecisionText(kind: string, label: string, frame: Pick<CardDecisionFrame, 'decision' | 'choice' | 'text'>): string {
  const said = frame.text ? ` They said: ${frame.text}` : '';
  if (kind === 'grant') return frame.decision === 'approved' ? `The owner gave you access to ${label}. Carry on.${said}` : `The owner did not give you access to ${label}.${said}`;
  if (kind === 'build') return `The owner declined the build of ${label}.${said}`;
  if (frame.choice === 'reply') return `The owner answered your task "${label}": ${frame.text ?? ''}`;
  if (frame.choice === 'cant' || frame.decision === 'denied') return `The owner can't do your task "${label}".${said}`;
  return `The owner did your task "${label}".${said}`;
}

export class ApproveBroker {
  private readonly waiting = new Map<string, Waiter>();
  private readonly requested = new Map<string, CardRequest[]>();
  private readonly holdMs: number;
  private readonly newId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: BrokerDeps) {
    this.holdMs = deps.holdMs ?? CARD_HOLD_MS;
    this.newId = deps.newId ?? randomUUID;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  handler(run: ApproveRun): McpServerHandler {
    return {
      tools: () => [
        {
          name: APPROVE_TOOL,
          description: "Ask the hire's owner to approve a tool call.",
          inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } } },
        },
        {
          name: REQUEST_APPROVAL_TOOL,
          description:
            'Call before any action you expect to need approval. Say in plain words what you want to do, why, and what it will and will not change. command must be the exact tool input you will run next.',
          inputSchema: {
            type: 'object',
            properties: { title: { type: 'string' }, why: { type: 'string' }, effect: { type: 'string' }, command: { type: 'string' } },
            required: ['title', 'why', 'effect', 'command'],
          },
        },
      ],
      call: async (name, args) => (name === REQUEST_APPROVAL_TOOL ? textResult(this.requestApproval(run, args)) : textResult(JSON.stringify(await this.ask(run, args)))),
    };
  }

  /** The hire's own words for the next call on this thread whose command matches exactly. */
  requestApproval(run: ApproveRun, args: Record<string, unknown>): string {
    const { title, why, effect, command } = args;
    if (![title, why, effect, command].every((v) => typeof v === 'string' && v.trim())) return REQUEST_NEEDS_WORDS;
    const key = `${run.hireId}\u0000${run.threadKey}`;
    const list = this.requested.get(key) ?? [];
    if (list.length >= MAX_REQUESTED) return TOO_MANY_REQUESTS;
    this.requested.set(key, [...list, cleanRequest({ title, why, effect, command } as CardRequest)]);
    return REQUEST_NOTED;
  }

  private takeRequested(run: ApproveRun, command: string): CardRequest | null {
    const key = `${run.hireId}\u0000${run.threadKey}`;
    const list = this.requested.get(key) ?? [];
    const i = list.findIndex((r) => r.command === command);
    if (i < 0) return null;
    const [taken] = list.splice(i, 1);
    if (list.length === 0) this.requested.delete(key);
    return taken ?? null;
  }

  /** What the card offers beyond Allow once. A script, the keychain or a tainted run never gets a rule; production never a chat rule. */
  private offers(call: ToolCall, clean: boolean): CardOffers | null {
    if (this.deps.choices?.() !== true) return null;
    const command = commandText(call);
    const plain = clean && !usesKeychain(command) && (call.tool !== 'Bash' || scriptPath(command) === null);
    const written = plain ? alwaysAllowRule(call) : null;
    const chat = plain && call.tool === 'Bash' && !changesProduction(command) ? chatRule(command) : null;
    return { rule: written?.ok ? written.rule : null, chatRule: chat?.ok ? chat.rule : null };
  }

  /** An approval decided after a park is spent once, on the same call, by the card job that resumes it. */
  private takeGrant(run: ApproveRun, hash: string): boolean {
    const used = this.deps.db
      .prepare(
        `UPDATE crew_card SET state = 'used' WHERE raise_id = (
           SELECT raise_id FROM crew_card WHERE hire_id = ? AND thread_key = ? AND input_hash = ? AND decision_job_id = ? AND state = 'decided' AND decision = 'approved'
           ORDER BY created_at LIMIT 1)`,
      )
      .run(run.hireId, run.threadKey, hash, run.jobId);
    return used.changes > 0;
  }

  ask(run: ApproveRun, args: Record<string, unknown>): Promise<Decision> {
    const tool = typeof args.tool_name === 'string' && args.tool_name ? args.tool_name : 'unknown';
    const input = isRecord(args.input) ? args.input : {};
    const hash = inputHash(tool, input);
    if (this.takeGrant(run, hash)) {
      writeAudit(this.deps.db, run.hireId, 'permission-granted', { jobId: run.jobId, tool });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    if (sandboxBound(tool, input)) {
      writeAudit(this.deps.db, run.hireId, 'permission-auto', { jobId: run.jobId, tool });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    // A tainted run or clone keeps the card: the roots are checked now, and the file is written later.
    if (insideWriteRoots(tool, input, run.writable?.() ?? null) && !writeTainted(this.deps.db, run.hireId, run.threadKey)) {
      writeAudit(this.deps.db, run.hireId, 'permission-auto', { jobId: run.jobId, tool, path: String(writeTarget(tool, input)).slice(0, 200) });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const call: ToolCall = { tool, input };
    const clean = !writeTainted(this.deps.db, run.hireId, run.threadKey);
    const command = commandText(call);
    const matched = clean && !usesKeychain(command) && !changesProduction(command) ? ruleFor(call, rulesInForce(this.deps.db, run.hireId, run.threadKey)) : undefined;
    if (matched) {
      writeAudit(this.deps.db, run.hireId, 'permission-rule-match', { jobId: run.jobId, tool, rule: matched });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const raiseId = this.newId();
    const tainted = isTainted(this.deps.db, run.hireId, run.threadKey);
    const offers = this.offers(call, clean);
    this.deps.db
      .prepare(
        `INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, tool, input_hash, rule, chat_rule)
         VALUES (?, ?, ?, ?, ?, ?, 'permission', ?, ?, ?, ?)`,
      )
      .run(raiseId, run.jobId, run.hireId, run.threadKey, run.scope, run.requestedBy, tool, hash, offers?.rule ?? null, offers?.chatRule ?? null);
    let raised = false;
    try {
      const summary = permissionSummary(tool, input, this.takeRequested(run, command), offers);
      raised = this.deps.raiseCard(run.jobId, raiseId, { kind: 'permission', payload: { tool, summary }, tainted });
    } catch (err) {
      writeAudit(this.deps.db, run.hireId, 'permission-raise-failed', { jobId: run.jobId, tool: tool.slice(0, 200), error: String(err).slice(0, 200) });
    }
    if (!raised) {
      this.deps.db.prepare(`DELETE FROM crew_card WHERE raise_id = ?`).run(raiseId);
      return Promise.resolve({ behavior: 'deny', message: UNRAISED_MESSAGE });
    }
    writeAudit(this.deps.db, run.hireId, 'permission-asked', { jobId: run.jobId, raiseId, tool });
    return new Promise((resolve) => {
      const waiter: Waiter = {
        input,
        settle: (d) => {
          this.clearTimer(waiter.timer);
          this.waiting.delete(raiseId);
          resolve(d);
        },
        timer: null,
      };
      waiter.timer = this.setTimer(() => {
        this.deps.db.prepare(`UPDATE crew_card SET state = 'parked' WHERE raise_id = ? AND state = 'waiting'`).run(raiseId);
        writeAudit(this.deps.db, run.hireId, 'run-parked', { jobId: run.jobId, raiseId });
        this.deps.park(run.jobId);
        waiter.settle({ behavior: 'deny', message: PARKED_MESSAGE });
      }, this.holdMs);
      this.waiting.set(raiseId, waiter);
    });
  }

  /**
   * A decision on a held run answers it; on a parked one (or one raised before a restart)
   * it becomes a `card` job on the parked job's thread and scope. Null when nothing matches.
   * A parked run that has not exited yet is still `running`; it is closed here too.
   */
  decide(frame: CardDecisionFrame): 'answered' | 'job' | null {
    const db = this.deps.db;
    const card = db.prepare(`SELECT * FROM crew_card WHERE raise_id = ? AND hire_id = ?`).get(frame.raiseId, frame.hireId) as CardRow | undefined;
    if (!card || (card.state !== 'waiting' && card.state !== 'parked')) {
      writeAudit(db, frame.hireId, 'card-decision-ignored', { raiseId: frame.raiseId, known: !!card });
      return null;
    }
    const job = db.prepare(`SELECT state, kind FROM crew_job WHERE id = ?`).get(card.job_id) as { state: string; kind: string } | undefined;
    if (job?.state === 'dropped' && card.kind !== 'build' && card.kind !== 'deploy') {
      db.prepare(`UPDATE crew_card SET state = 'closed', decision = ? WHERE raise_id = ?`).run(frame.decision, card.raise_id);
      writeAudit(db, frame.hireId, 'card-decision-fenced', { raiseId: frame.raiseId, jobId: card.job_id });
      return null;
    }
    if (WORK_CARDS.has(card.kind)) return this.decideWork(card, frame);
    const replied = this.keepChoice(card, frame);
    const waiter = this.waiting.get(card.raise_id);
    if (waiter && card.state === 'waiting') {
      db.prepare(`UPDATE crew_card SET state = 'used', decision = ? WHERE raise_id = ?`).run(frame.decision, card.raise_id);
      const denied = replied === undefined ? DENIED_MESSAGE : repliedMessage(replied);
      waiter.settle(frame.decision === 'approved' ? { behavior: 'allow', updatedInput: waiter.input } : { behavior: 'deny', message: denied });
      return 'answered';
    }
    if (job?.kind === 'build') return this.resumeBuild(card, frame, replied);
    db.transaction(() => {
      db.prepare(`UPDATE crew_card SET state = 'decided', decision = ?, decision_job_id = ? WHERE raise_id = ?`).run(frame.decision, frame.id, card.raise_id);
      db.prepare(
        `INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text) VALUES (?, ?, 'card', ?, ?, ?, ?, ?)`,
      ).run(frame.id, card.hire_id, frame.epoch, card.scope, card.requested_by, frame.decidedBy, decisionText(card.tool, frame.decision, replied));
      db.prepare(`UPDATE crew_job SET state = 'done', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state IN ('parked', 'running')`).run(card.job_id);
    })();
    return 'job';
  }

  /** Keeps the rule a permission choice asked for; the owner's words when they replied instead. No choice is Allow once. */
  private keepChoice(card: CardRow, frame: CardDecisionFrame): string | undefined {
    if (card.kind !== 'permission' || !isPermissionChoice(frame.choice)) return undefined;
    if (frame.choice === 'reply') return frame.decision === 'denied' ? (frame.text ?? '').trim() || undefined : undefined;
    if (frame.decision !== 'approved') return undefined;
    if (frame.choice === 'chat' && card.chat_rule) {
      addChatRule(this.deps.db, card.hire_id, card.thread_key, card.chat_rule);
      writeAudit(this.deps.db, card.hire_id, 'permission-allow-chat', { raiseId: card.raise_id, rule: card.chat_rule });
    }
    if (frame.choice === 'always' && card.rule) {
      const kept = addAllowRule(this.deps.db, card.hire_id, card.rule, card.raise_id);
      writeAudit(this.deps.db, card.hire_id, kept === 'full' ? 'permission-always-full' : 'permission-always-allow', { raiseId: card.raise_id, rule: card.rule });
    }
    return undefined;
  }

  /** A parked build resumes as itself, in a build slot on its own thread, with the decision as its next turn. */
  private resumeBuild(card: CardRow, frame: CardDecisionFrame, replied?: string): 'job' | null {
    const db = this.deps.db;
    const running = db.prepare(`SELECT 1 FROM crew_build WHERE id = ? AND state = 'running'`).get(card.job_id);
    if (!running) {
      db.prepare(`UPDATE crew_card SET state = 'closed', decision = ? WHERE raise_id = ?`).run(frame.decision, card.raise_id);
      writeAudit(db, card.hire_id, 'build-decision-ignored', { raiseId: card.raise_id, decision: frame.decision });
      return null;
    }
    db.transaction(() => {
      db.prepare(`UPDATE crew_card SET state = 'decided', decision = ? WHERE raise_id = ?`).run(frame.decision, card.raise_id);
      db.prepare(`UPDATE crew_job SET state = 'queued', text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND state IN ('parked', 'running')`).run(
        decisionText(card.tool, frame.decision, replied), card.job_id,
      );
    })();
    return 'job';
  }

  /** A card the raising run did not wait on: its decision is a new turn on that thread, or for an approved build, the build. */
  private decideWork(card: CardRow, frame: CardDecisionFrame): 'job' | null {
    const db = this.deps.db;
    const label = card.tool ?? '';
    return db.transaction((): 'job' | null => {
      db.prepare(`UPDATE crew_card SET state = 'decided', decision = ? WHERE raise_id = ?`).run(frame.decision, card.raise_id);
      if (card.kind === 'build') {
        const build = db.prepare(`SELECT repo, issue, why, requested_by FROM crew_build WHERE id = ? AND state = 'queued' AND job_id IS NULL`).get(card.raise_id) as
          | { repo: string; issue: number; why: string; requested_by: string }
          | undefined;
        if (!build) {
          writeAudit(db, card.hire_id, 'build-decision-ignored', { raiseId: card.raise_id, decision: frame.decision });
          return null;
        }
        if (frame.decision === 'approved') {
          db.prepare(`INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text) VALUES (?, ?, 'build', ?, 'owner', ?, ?, ?)`).run(
            card.raise_id, card.hire_id, frame.epoch, build.requested_by, frame.decidedBy, buildInput(build.repo, build.issue, build.why),
          );
          db.prepare(`UPDATE crew_build SET job_id = ?, approved_at = ? WHERE id = ?`).run(card.raise_id, Date.now(), card.raise_id);
          return 'job';
        }
        db.prepare(`UPDATE crew_build SET state = 'stopped', ended_at = ? WHERE id = ?`).run(Date.now(), card.raise_id);
      }
      const text = card.kind === 'deploy' ? deployDecisionText(label, frame) : workDecisionText(card.kind, label, frame);
      db.prepare(`UPDATE crew_card SET decision_job_id = ? WHERE raise_id = ?`).run(frame.id, card.raise_id);
      db.prepare(`INSERT OR IGNORE INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, sender, text) VALUES (?, ?, 'card', ?, ?, ?, ?, ?)`).run(
        frame.id, card.hire_id, frame.epoch, card.scope, card.requested_by, frame.decidedBy, text,
      );
      return 'job';
    })();
  }

  /** The Hub refused the raise: the waiting call is answered now rather than after the hold. */
  refused(raiseId: string): boolean {
    const card = this.deps.db.prepare(`SELECT hire_id, kind FROM crew_card WHERE raise_id = ? AND state IN ('waiting', 'parked')`).get(raiseId) as
      | { hire_id: string; kind: string }
      | undefined;
    if (!card) return false;
    this.deps.db.prepare(`DELETE FROM crew_card WHERE raise_id = ?`).run(raiseId);
    if (card.kind === 'build') this.deps.db.prepare(`UPDATE crew_build SET state = 'stopped', ended_at = ? WHERE id = ? AND state = 'queued' AND job_id IS NULL`).run(Date.now(), raiseId);
    writeAudit(this.deps.db, card.hire_id, 'card-refused', { raiseId });
    this.waiting.get(raiseId)?.settle({ behavior: 'deny', message: UNRAISED_MESSAGE });
    return true;
  }

  /** Whether the job's run is held on a card right now. */
  waitingFor(jobId: string): boolean {
    const row = this.deps.db.prepare(`SELECT COUNT(*) AS n FROM crew_card WHERE job_id = ? AND state = 'waiting'`).get(jobId) as { n: number };
    return row.n > 0;
  }

  /** The thread a card job resumes: the one its parked job ran on. */
  threadOf(jobId: string): string | null {
    const row = this.deps.db.prepare(`SELECT thread_key FROM crew_card WHERE decision_job_id = ?`).get(jobId) as { thread_key: string } | undefined;
    return row?.thread_key ?? null;
  }

  /** The job a reply answers: a card job's is the parked job's, followed back to the message that started it. */
  replyIdOf(jobId: string): string {
    const parkedOf = this.deps.db.prepare(`SELECT job_id FROM crew_card WHERE decision_job_id = ?`);
    const seen = new Set([jobId]);
    let id = jobId;
    let row = parkedOf.get(id) as { job_id: string } | undefined;
    while (row && !seen.has(row.job_id)) {
      id = row.job_id;
      seen.add(id);
      row = parkedOf.get(id) as { job_id: string } | undefined;
    }
    return id;
  }

  /** A run that ended stops waiting: a parked run keeps its card open for the decision, any other end closes it. */
  release(jobId: string, outcome: string): void {
    const state = outcome === 'parked' ? 'parked' : 'closed';
    const rows = this.deps.db.prepare(`SELECT raise_id FROM crew_card WHERE job_id = ? AND state = 'waiting'`).all(jobId) as { raise_id: string }[];
    for (const { raise_id: raiseId } of rows) {
      this.deps.db.prepare(`UPDATE crew_card SET state = ? WHERE raise_id = ?`).run(state, raiseId);
      this.waiting.get(raiseId)?.settle({ behavior: 'deny', message: PARKED_MESSAGE });
    }
  }

  stop(): void {
    for (const w of [...this.waiting.values()]) w.settle({ behavior: 'deny', message: PARKED_MESSAGE });
  }
}
