import { describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'events';
import type { EditInput } from '../sync';

mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
const { crewDb, HIRE, uuid } = await import('./crew-db');
const { db, raw } = crewDb();
mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../hire', () => ({ HIRE_ANSWER_MS: 20 }));

type Answer = { result: string; objectId?: string; why?: string } | 'silent' | 'throws';
let answer: Answer = { result: 'applied' };
let status = 'online';
const sent: EditInput[] = [];
const hub = Object.assign(new EventEmitter(), {
  getStatus: () => status,
  sendEdit(input: EditInput) {
    if (answer === 'throws') throw new Error('socket gone');
    sent.push(input);
    const a = answer;
    if (a !== 'silent') setTimeout(() => hub.emit('edit-result', { type: 'edit_result', id: 'another', result: 'applied' }), 0);
    if (a !== 'silent') setTimeout(() => hub.emit('edit-result', { type: 'edit_result', id: input.id, ...a }), 1);
    return input.id;
  },
});
let live: typeof hub | null = hub;
mock.module('../hub-service', () => ({ getCrewHub: () => live }));

const { editAnswer, routineHere } = await import('../hub-edit');
const { OFFLINE } = await import('../routines');

const create = { op: 'create' as const, hireId: HIRE, input: { cron: '0 7 * * *', timezone: 'UTC', prompt: 'Triage.' } };
const reset = (a: Answer, hubHere: typeof hub | null = hub) => {
  answer = a;
  live = hubHere;
  status = 'online';
  sent.length = 0;
};

describe('editAnswer', () => {
  test("waits for this edit's own answer and passes on what the Hub said", async () => {
    reset({ result: 'applied', objectId: uuid(5) });
    expect(await editAnswer(hub as never, { op: 'create', kind: 'routine', hireId: HIRE, fields: {} })).toEqual({ ok: true, objectId: uuid(5) });
    reset({ result: 'refused', why: 'not the owner' });
    expect(await editAnswer(hub as never, { op: 'create', kind: 'routine', hireId: HIRE, fields: {} })).toEqual({ ok: false, why: 'refused: not the owner' });
    reset({ result: 'conflict' });
    expect(await editAnswer(hub as never, { op: 'create', kind: 'routine', hireId: HIRE, fields: {} })).toEqual({ ok: false, why: 'conflict' });
  });

  test('an edit that cannot be queued, or is never answered, says so', async () => {
    reset('throws');
    expect(await editAnswer(hub as never, { op: 'create', kind: 'routine', hireId: HIRE, fields: {} })).toEqual({ ok: false, why: 'not queued' });
    reset('silent');
    expect(await editAnswer(hub as never, { op: 'create', kind: 'routine', hireId: HIRE, fields: {} })).toEqual({ ok: false, why: 'no answer from Crew' });
    expect(hub.listenerCount('edit-result')).toBe(0);
  });
});

describe('routineHere', () => {
  test('with no Hub client it is offline and sends nothing', async () => {
    reset({ result: 'applied' }, null);
    expect(await routineHere(create)).toEqual({ ok: false, error: OFFLINE });
    expect(sent).toEqual([]);
  });

  test('a create the Hub applied names the routine it made', async () => {
    reset({ result: 'applied', objectId: uuid(6) });
    expect(await routineHere(create)).toEqual({ ok: true, routineId: uuid(6) });
    expect(sent[0]).toMatchObject({ op: 'create', kind: 'routine', hireId: HIRE });
  });

  test('a create the Hub never answered is pending, since it may still apply', async () => {
    reset('silent');
    expect(await routineHere(create)).toEqual({ ok: false, error: expect.stringContaining('may still apply'), pending: true });
  });

  test('a stop is sent only for a routine cached for that hire', async () => {
    raw.query(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES (?, ?, 1, '{}')`).run(uuid(7), HIRE);
    reset({ result: 'applied' });
    expect(await routineHere({ op: 'delete', hireId: HIRE, routineId: uuid(8) })).toEqual({ ok: false, error: 'That routine is not on this machine.' });
    expect(await routineHere({ op: 'delete', hireId: HIRE, routineId: uuid(7) })).toEqual({ ok: true });
    expect(sent).toEqual([expect.objectContaining({ op: 'delete', objectId: uuid(7) })]);
    status = 'connecting';
    expect(await routineHere({ op: 'delete', hireId: HIRE, routineId: uuid(7) })).toEqual({ ok: false, error: OFFLINE });
  });
});
