import { describe, expect, test } from 'bun:test';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { DISCARDED_REPLY, decideInterrupted, listInterrupted, resumeInput, wroteIn } from '../interrupted';
import { EpochFence } from '../../epoch';
import { chooseSession } from '../prepare';
import type { CrewJob } from '../loop';

const call = (name: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input: {} }] } });

describe('a stopped chat run', () => {
  test('only a tool that can change something counts as a write', () => {
    for (const name of ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'WebFetch', 'TodoWrite', 'mcp__crew_tools__note_read', 'mcp__crew_tools__note_list', 'mcp__crew_tools__web_fetch', 'mcp__crew_tools__read_check_log']) expect(wroteIn(call(name))).toBe(false);
    for (const name of ['Bash', 'Edit', 'Write', 'mcp__crew_tools__send', 'mcp__crew_tools__note_write', 'mcp__crew_tools__routines', 'mcp__other__note_read']) expect(wroteIn(call(name))).toBe(true);
    expect(wroteIn({ type: 'user', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })).toBe(false);
    expect(wroteIn({ type: 'assistant', message: { content: 'Bash' } })).toBe(false);
    expect(wroteIn({ type: 'assistant' })).toBe(false);
  });

  test('a resumed run is told why, then given the message it was answering', () => {
    expect(resumeInput('restart', 'fix the rota')).toBe('Crew stopped while you were working on this and has restarted. Check what was already done before repeating any step, then carry on.\n\nThe message you were answering:\nfix the rota');
    expect(resumeInput('limit', 'm')).toStartWith('The usage limit has reset.');
  });

  test('the owner sees runs waiting on a resume, and resumes one or discards another once', () => {
    const { raw, db } = crewDb();
    raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ada' }));
    const add = (n: number, state: string, ask: number) =>
      raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state, resume_ask, updated_at) VALUES (?, ?, 1, 'owner', ?, ?, ?, ?, '2026-12-01 10:00:00')`).run(uuid(n), HIRE, PERSON, `text ${n}`, state, ask);
    add(1, 'parked', 1);
    add(2, 'parked', 1);
    add(3, 'parked', 0);
    add(4, 'queued', 1);
    expect(listInterrupted(db).map((r) => r.jobId).sort()).toEqual([uuid(1), uuid(2)]);
    expect(listInterrupted(db)[0]).toMatchObject({ hireId: HIRE, hireName: 'Ada', stoppedAt: Date.parse('2026-12-01T10:00:00Z') });
    const replies: [string, string][] = [];
    const reply = (jobId: string, text: string) => (replies.push([jobId, text]), true);
    expect(decideInterrupted(db, uuid(1), true, reply)).toBe(true);
    expect(decideInterrupted(db, uuid(1), true, reply)).toBe(false);
    expect(decideInterrupted(db, uuid(2), false, reply)).toBe(true);
    expect(decideInterrupted(db, uuid(2), false, reply)).toBe(false);
    expect(decideInterrupted(db, uuid(3), true, reply)).toBe(false);
    expect(decideInterrupted(db, uuid(4), false, reply)).toBe(false);
    expect(replies).toEqual([[uuid(2), DISCARDED_REPLY]]);
    const row = (n: number) => raw.query(`SELECT state, resume_ask, resume_lead FROM crew_job WHERE id = ?`).get(uuid(n));
    expect(row(1)).toEqual({ state: 'queued', resume_ask: 0, resume_lead: 'restart' });
    expect(row(2)).toEqual({ state: 'dropped', resume_ask: 0, resume_lead: null });
    expect(row(3)).toEqual({ state: 'parked', resume_ask: 0, resume_lead: null });
    expect(listInterrupted(db)).toEqual([]);
    const events = (raw.query(`SELECT event FROM crew_audit WHERE event LIKE 'interrupted-%' ORDER BY id`).all() as { event: string }[]).map((r) => r.event);
    expect(events).toEqual(['interrupted-resumed', 'interrupted-discarded']);
  });

  test('a discarded run tells its sender, while the job can still be replied to, and is dropped even when the reply fails', () => {
    const { raw, db } = crewDb();
    const add = (n: number) =>
      raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, state, resume_ask) VALUES (?, ?, 1, 'owner', ?, 'm', 'parked', 1)`).run(uuid(n), HIRE, PERSON);
    add(1);
    add(2);
    const stamps: unknown[] = [];
    expect(decideInterrupted(db, uuid(1), false, (jobId) => (stamps.push(new EpochFence(db).stampFor(jobId)), true))).toBe(true);
    expect(stamps).toEqual([{ hireId: HIRE, epoch: 1 }]);
    expect(DISCARDED_REPLY.length).toBeLessThan(80);
    expect(decideInterrupted(db, uuid(2), false, () => {
      throw new Error('socket gone');
    })).toBe(true);
    const state = (n: number) => (raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(uuid(n)) as { state: string }).state;
    expect([state(1), state(2)]).toEqual(['dropped', 'dropped']);
    const replied = raw.query(`SELECT json_extract(detail, '$.replied') AS replied FROM crew_audit WHERE event = 'interrupted-discarded' ORDER BY id`).all();
    expect(replied).toEqual([{ replied: 1 }, { replied: 0 }]);
  });

  test('a job carrying a lead starts with it ahead of its message; one without starts with the message alone', () => {
    const { db } = crewDb();
    const job: CrewJob = { id: uuid(1), hireId: HIRE, kind: 'message', epoch: 1, scope: 'owner', requestedBy: PERSON, sender: '', text: 'fix the rota', attempts: 0 };
    expect(chooseSession(db, job, 'chat:owner', 0, null, 'acct').input).toBe('fix the rota');
    expect(chooseSession(db, { ...job, resumeLead: 'limit' }, 'chat:owner', 0, null, 'acct').input).toBe(resumeInput('limit', 'fix the rota'));
  });
});
