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
const HOUR_MS = 60 * 60_000;
const LISTED_TASK_CHARS = 200;

export const ROUTINES_TOOL: McpTool = {
  name: 'routines',
  description:
    'Set up, list and stop your own recurring work. Use it whenever your owner asks for something done on a schedule or repeatedly ("triage every weekday at 7am", "post the board summary each Monday"): you schedule it yourself, so never send them to an admin. ' +
    "add: cron (five fields, at most once an hour), task (what to do each time, readable on its own), tz (IANA zone; your owner's by default). Each run's reply goes to your owner's chat. " +
    'list: your routines with their ids and next runs. stop: id. Only a conversation your owner started can add or stop one.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'list', 'stop'] },
      cron: { type: 'string', description: 'Five cron fields, such as 0 7 * * 1-5 for 7:00 on weekdays' },
      task: { type: 'string', description: 'What to do each time, readable on its own' },
      tz: { type: 'string', description: 'IANA zone, such as America/Chicago' },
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

interface Routine {
  id: string;
  task: string;
  cron: string;
  tz: string;
  next: Date | null;
}

/** "Mon 7:00 am", in the given zone. */
export function runLabel(at: Date, tz: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`;
}

function nextRun(cron: string, tz: string, from: Date): Date | null {
  try {
    return nextOccurrence(parseCron(cron), tz, from);
  } catch {
    return null;
  }
}

/** True when two runs in the coming week fall closer than an hour apart. */
export function tooOften(cron: string, tz: string, from: Date): boolean {
  const c = parseCron(cron);
  const end = from.getTime() + 7 * 24 * HOUR_MS;
  let prev = nextOccurrence(c, tz, from);
  for (let i = 0; prev && prev.getTime() < end && i < 400; i++) {
    const next = nextOccurrence(c, tz, prev);
    if (next && next.getTime() - prev.getTime() < HOUR_MS) return true;
    prev = next;
  }
  return false;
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
      return { id: row.routine_id, task: typeof body.prompt === 'string' ? body.prompt : '', cron, tz, next: nextRun(cron, tz, now) };
    })
    .sort((a, b) => (a.next?.getTime() ?? Infinity) - (b.next?.getTime() ?? Infinity));
}

const shortTask = (task: string): string => {
  const line = task.trim().replace(/\s+/g, ' ');
  return line.length > LISTED_TASK_CHARS ? `${line.slice(0, LISTED_TASK_CHARS)}…` : line;
};

export async function routinesTool(deps: RoutineToolDeps, job: RoutineToolJob, args: Record<string, unknown>): Promise<McpCallResult> {
  const { db } = deps;
  const now = new Date(deps.now?.() ?? Date.now());
  const action = args.action;
  if (action !== 'add' && action !== 'list' && action !== 'stop') return textResult('action must be add, list or stop.', true);

  if (action === 'list') {
    const lines = hireRoutines(db, job.hireId, now).map((r) => `- ${r.id}: "${shortTask(r.task)}" — ${r.cron} (${r.tz})${r.next ? `, next ${runLabel(r.next, r.tz)}` : ''}`);
    return textResult(lines.length ? lines.join('\n') : 'You have no routines.');
  }

  const requestedBy = (db.prepare(`SELECT requested_by FROM crew_job WHERE id = ?`).get(job.id) as { requested_by: string } | undefined)?.requested_by;
  const owner = ownerPersonId(db, job.hireId);
  if (job.scope !== 'owner' || !owner || requestedBy !== owner) {
    writeAudit(db, job.hireId, 'routine-scope-refused', { jobId: job.id, action });
    return textResult('Only a conversation your owner started can add or stop a routine. Your owner can ask you for it directly.', true);
  }
  if (!deps.editRoutine) return textResult('Routines cannot be changed from this run.', true);

  if (action === 'stop') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const routine = hireRoutines(db, job.hireId, now).find((r) => r.id === id);
    if (!routine) return textResult('No routine of yours has that id. List them first.', true);
    const result = await deps.editRoutine({ op: 'delete', hireId: job.hireId, routineId: id });
    if (!result.ok) return textResult(result.error, true);
    writeAudit(db, job.hireId, 'routine-stopped', { jobId: job.id, routineId: id });
    return textResult(`Stopped "${shortTask(routine.task)}".`);
  }

  if (hireRoutines(db, job.hireId, now).length >= MAX_HIRE_ROUTINES) return textResult(`You already have ${MAX_HIRE_ROUTINES} routines. Stop one first.`, true);
  const tz = (typeof args.tz === 'string' && args.tz.trim()) || hireTimeZone(cachedHire(db, job.hireId)) || 'UTC';
  const fields = routineFields({ cron: args.cron, timezone: tz, prompt: typeof args.task === 'string' ? args.task.trim() : '' });
  if (typeof fields === 'string') return textResult(fields.replace('The prompt', 'The task'), true);
  if (tooOften(fields.cron, fields.timezone, now)) return textResult('A routine runs at most once an hour.', true);
  const result = await deps.editRoutine({ op: 'create', hireId: job.hireId, input: fields });
  if (!result.ok) return textResult(result.error, true);
  writeAudit(db, job.hireId, 'routine-added', { jobId: job.id, routineId: result.routineId ?? null, cron: fields.cron, timezone: fields.timezone });
  const next = nextRun(fields.cron, fields.timezone, now);
  const when = next ? ` Next run ${runLabel(next, fields.timezone)} (${fields.timezone}).` : '';
  const named = result.routineId ? ` ${result.routineId}` : '';
  return textResult(`Routine${named} added: "${shortTask(fields.prompt)}".${when} Each run's reply goes to your owner's chat, and it shows in Bodhilander's Routines panel.`);
}
