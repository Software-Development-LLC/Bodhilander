/**
 * The routines tool: a hire's own recurring work, added and stopped through
 * the same Hub edit as the Routines panel, and only from a run its owner asked for.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { hireTimeZone } from '../holds';
import { cachedHire } from '../home';
import { textResult, type McpCallResult, type McpTool } from '../mcp/host';
import { routineFields, type RoutineEditResult, type RoutineRequest } from '../routines';
import { parseCron } from '../schedule/cron';
import { nextOccurrence, ownerPersonId } from '../schedule/scheduler';

export const MAX_HIRE_ROUTINES = 10;
const LISTED_TASK_CHARS = 200;
const WEEK_MS = 7 * 24 * 60 * 60_000;

export const ROUTINES_TOOL: McpTool = {
  name: 'routines',
  description:
    'Set up, list and stop your own recurring work. Use it whenever your owner asks for something done on a schedule or repeatedly ("triage every weekday at 7am", "post the board summary each Monday"): you schedule it yourself, so never send them to an admin. ' +
    "add: cron (five fields, at most once an hour), task (what to do each time, readable on its own), tz (IANA zone; your owner's by default), business_hours_only (true to run only inside your owner's working hours). Each run's final answer is sent to your owner as a message headed by the routine. " +
    'list: your routines with their ids and next runs. stop: id. Only a conversation your owner started can add or stop one, or list them.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'list', 'stop'] },
      cron: { type: 'string', description: 'Five cron fields, such as 0 7 * * 1-5 for 7:00 on weekdays' },
      task: { type: 'string', description: 'What to do each time, readable on its own' },
      tz: { type: 'string', description: 'IANA zone, such as America/Chicago' },
      business_hours_only: { type: 'boolean', description: "Run only inside your owner's working hours" },
      id: { type: 'string', description: 'The routine to stop, from list' },
    },
    required: ['action'],
  },
};

export interface RoutineToolDeps {
  db: Database.Database;
  editRoutine?(req: RoutineRequest): Promise<RoutineEditResult>;
  now?(): number;
}

export interface RoutineToolJob {
  id: string;
  hireId: string;
  scope: string;
}

export const OWNER_ONLY = 'Only a conversation your owner started can add or stop a routine. Your owner can ask you for it directly.';
export const LIST_OWNER_ONLY = 'Only a conversation your owner started can list your routines.';
export const ADD_PENDING = 'Crew has not answered yet, so the routine may already exist. Call list before retrying.';
export const STOP_PENDING = 'Crew has not answered yet, so the routine may already be stopped. Call list before retrying.';
export const TAINTED = 'This conversation read untrusted content, so it cannot add or stop a routine. Your owner can ask for it again in a new conversation.';

interface Routine {
  id: string;
  task: string;
  cron: string;
  tz: string;
  businessHoursOnly: boolean;
  next: Date | null;
}

/** "Mon 7:00 am" in the given zone, with the date when it is a week or more away. */
export function runLabel(at: Date, tz: string, now: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const day = at.getTime() - now.getTime() < WEEK_MS ? parts.weekday : `${parts.weekday} ${parts.month} ${parts.day},`;
  return `${day} ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`;
}

function nextRun(cron: string, tz: string, from: Date): Date | null {
  try {
    return nextOccurrence(parseCron(cron), tz, from);
  } catch {
    return null;
  }
}

/** Two minutes in one hour are always under an hour apart; one minute an hour never is. */
export function tooOften(cron: string): boolean {
  return parseCron(cron).minutes.size > 1;
}

function hireRoutines(db: Database.Database, hireId: string, now: Date): Routine[] {
  const rows = db.prepare(`SELECT routine_id, data FROM crew_routine_cache WHERE hire_id = ?`).all(hireId) as { routine_id: string; data: string }[];
  return rows
    .map((row) => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        // An unreadable body still lists by id, so it can be stopped.
      }
      const cron = typeof body.cron === 'string' ? body.cron : '';
      const tz = typeof body.timezone === 'string' ? body.timezone : '';
      return { id: row.routine_id, task: typeof body.prompt === 'string' ? body.prompt : '', cron, tz, businessHoursOnly: body.businessHoursOnly === true, next: nextRun(cron, tz, now) };
    })
    .sort((a, b) => (a.next?.getTime() ?? Infinity) - (b.next?.getTime() ?? Infinity));
}

const shortTask = (task: string): string => {
  const line = task.trim().replace(/\s+/g, ' ');
  return line.length > LISTED_TASK_CHARS ? `${line.slice(0, LISTED_TASK_CHARS)}…` : line;
};

function listLine(r: Routine, now: Date): string {
  const next = r.next ? `, next ${runLabel(r.next, r.tz, now)}` : '';
  const hours = r.businessHoursOnly ? ', business hours only' : '';
  return `- ${r.id}: "${shortTask(r.task)}" — ${r.cron} (${r.tz})${hours}${next}`;
}

/** Whether this run is a conversation the hire's owner started, not a circle, routine, card or another hire's run. */
function ownerStarted(db: Database.Database, job: RoutineToolJob): boolean {
  const row = db.prepare(`SELECT kind, requested_by, from_hire_id FROM crew_job WHERE id = ?`).get(job.id) as { kind: string; requested_by: string; from_hire_id: string | null } | undefined;
  const owner = ownerPersonId(db, job.hireId);
  return job.scope === 'owner' && row?.kind === 'message' && row.from_hire_id === null && !!owner && row.requested_by === owner;
}

/** Why this run may not add or stop a routine, or null when it may. */
function changeRefusal(db: Database.Database, job: RoutineToolJob, tainted: boolean): string | null {
  if (!ownerStarted(db, job)) return OWNER_ONLY;
  return tainted ? TAINTED : null;
}

/**
 * The tool for one run. Routines it adds or stops count against the cap at
 * once, before the Hub's sync brings the change into the cache. An add Crew
 * never answered may still apply, so it keeps its slot for the rest of the run.
 */
export function routinesTool(deps: RoutineToolDeps, job: RoutineToolJob, tainted: () => boolean): (args: Record<string, unknown>) => Promise<McpCallResult> {
  const { db } = deps;
  const added = new Set<string>();
  const stopped = new Set<string>();
  let reserved = 0;
  const clock = () => new Date(deps.now?.() ?? Date.now());
  const mine = () => hireRoutines(db, job.hireId, clock());

  const list = () => {
    const now = clock();
    const lines = hireRoutines(db, job.hireId, now).map((r) => listLine(r, now));
    return textResult(lines.length ? lines.join('\n') : 'You have no routines.');
  };

  const stop = async (edit: NonNullable<RoutineToolDeps['editRoutine']>, args: Record<string, unknown>) => {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const routine = mine().find((r) => r.id === id);
    if (!routine) return textResult('No routine of yours has that id. List them first.', true);
    const result = await edit({ op: 'delete', hireId: job.hireId, routineId: id });
    if (result.pending) return textResult(STOP_PENDING, true);
    if (!result.ok) return textResult(result.error, true);
    stopped.add(id);
    writeAudit(db, job.hireId, 'routine-stopped', { jobId: job.id, routineId: id });
    return textResult(`Stopped "${shortTask(routine.task)}".`);
  };

  const add = async (edit: NonNullable<RoutineToolDeps['editRoutine']>, args: Record<string, unknown>) => {
    const now = clock();
    const held = new Set([...mine().map((r) => r.id), ...added]);
    for (const id of stopped) held.delete(id);
    if (held.size >= MAX_HIRE_ROUTINES) return textResult(`You already have ${MAX_HIRE_ROUTINES} routines. Stop one first.`, true);
    const tz = (typeof args.tz === 'string' && args.tz.trim()) || hireTimeZone(cachedHire(db, job.hireId)) || 'UTC';
    const hoursOnly = args.business_hours_only === true ? { businessHoursOnly: true } : {};
    const fields = routineFields({ cron: args.cron, timezone: tz, prompt: typeof args.task === 'string' ? args.task.trim() : '', ...hoursOnly }, 'task');
    if (typeof fields === 'string') return textResult(fields, true);
    if (tooOften(fields.cron)) return textResult('A routine runs at most once an hour.', true);
    const slot = `pending:${++reserved}`;
    added.add(slot);
    const result = await edit({ op: 'create', hireId: job.hireId, input: fields });
    if (result.pending) return textResult(ADD_PENDING, true);
    added.delete(slot);
    if (!result.ok) return textResult(result.error, true);
    added.add(result.routineId ?? slot);
    writeAudit(db, job.hireId, 'routine-added', { jobId: job.id, routineId: result.routineId ?? null, cron: fields.cron, timezone: fields.timezone });
    const next = nextRun(fields.cron, fields.timezone, now);
    const inHours = fields.businessHoursOnly ? ", and only inside your owner's working hours" : '';
    const when = next ? ` Next run ${runLabel(next, fields.timezone, now)} (${fields.timezone})${inHours}.` : '';
    const named = result.routineId ? ` ${result.routineId}` : '';
    return textResult(`Routine${named} added: "${shortTask(fields.prompt)}".${when} Each run's final answer is sent to your owner, headed by the routine, and it shows in Bodhilander's Routines panel.`);
  };

  return async (args) => {
    const action = args.action;
    if (action === 'list') return ownerStarted(db, job) ? list() : textResult(LIST_OWNER_ONLY, true);
    if (action !== 'add' && action !== 'stop') return textResult('action must be add, list or stop.', true);
    const refusal = changeRefusal(db, job, tainted());
    if (refusal) {
      writeAudit(db, job.hireId, 'routine-change-refused', { jobId: job.id, action, tainted: refusal === TAINTED });
      return textResult(refusal, true);
    }
    if (!deps.editRoutine) return textResult('Routines cannot be changed from this run.', true);
    return action === 'stop' ? stop(deps.editRoutine, args) : add(deps.editRoutine, args);
  };
}
