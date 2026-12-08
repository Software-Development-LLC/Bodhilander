import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { crewTools } = await import('../server');
const { ADD_PENDING, LIST_OWNER_ONLY, MAX_HIRE_ROUTINES, OWNER_ONLY, ROUTINES_TOOL, STOP_PENDING, TAINTED, tooOften } = await import('../routines');
const { markTainted } = await import('../../taint');
const { editRoutine } = await import('../../routines');
import type { EditInput } from '../../sync';
import type { RoutineEditOutcome } from '../../routines';
import { HIRE, HIRE_B, PERSON, crewDb, uuid } from '../../__tests__/crew-db';

const TZ = 'America/Chicago';
const NOW = Date.parse('2026-12-07T12:00:00Z');
const OTHER_PERSON = '55555555-5555-4555-8555-555555555555';
const MADE = uuid(900);

interface Opts {
  scope?: 'owner' | 'circle';
  requestedBy?: string;
  kind?: 'message' | 'routine' | 'card';
  tainted?: boolean;
  fromHire?: string;
  owner?: string | null;
  online?: boolean;
  answer?: RoutineEditOutcome;
}

function setup(o: Opts = {}) {
  const { raw, db } = crewDb();
  const owner = o.owner === undefined ? PERSON : o.owner;
  raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, from_hire_id) VALUES (?, ?, ?, 1, ?, ?, 'hi', ?)`).run(uuid(1), HIRE, o.kind ?? 'message', o.scope ?? 'owner', o.requestedBy ?? PERSON, o.fromHire ?? null);
  if (o.tainted) markTainted(db, HIRE, 'chat:x', 'web_fetch');
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ ownerTimezone: TZ, ...(owner ? { ownerId: owner } : {}) }));
  const edits: Omit<EditInput, 'id'>[] = [];
  const tools = crewTools(
    {
      db,
      raiseCard: () => true,
      sendMessage: () => true,
      writeNote: () => true,
      now: () => NOW,
      editRoutine: (req) =>
        editRoutine(
          {
            online: () => o.online ?? true,
            routineHire: (id) => (raw.query(`SELECT hire_id FROM crew_routine_cache WHERE routine_id = ?`).get(id) as { hire_id: string } | null)?.hire_id ?? null,
            edit: async (input) => (edits.push(input), o.answer ?? { ok: true, objectId: uuid(899 + edits.length) }),
          },
          req,
        ),
    },
    { id: uuid(1), hireId: HIRE, scope: o.scope ?? 'owner' },
    'chat:x',
  );
  const call = async (args: Record<string, unknown>) => {
    const r = await tools.call('routines', args);
    return { text: r.content[0].text, error: r.isError === true };
  };
  const cache = (id: string, body: Record<string, unknown>, hire = HIRE) =>
    raw.query(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES (?, ?, 1, ?)`).run(id, hire, JSON.stringify({ hireId: hire, ...body }));
  const audits = (event: string) => (raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = ?`).get(event) as { n: number }).n;
  return { tools, call, cache, edits, audits };
}

describe('the routines tool', () => {
  test('is advertised to every run, and its description sends the hire to it instead of an admin', () => {
    const tool = setup().tools.tools().find((t) => t.name === 'routines');
    expect(tool).toBe(ROUTINES_TOOL);
    expect(tool?.description).toContain('every weekday at 7am');
    expect(tool?.description).toContain('never send them to an admin');
    expect(tool?.inputSchema).toMatchObject({ required: ['action'], properties: { action: { enum: ['add', 'list', 'stop'] } } });
  });

  test("add creates the routine through the Routines panel's edit, in the owner's zone, and says when it next runs", async () => {
    const t = setup();
    const r = await t.call({ action: 'add', cron: '0 7 * * 1-5', task: '  Triage the board.  ' });
    expect(r).toEqual({ text: expect.stringContaining(`Routine ${MADE} added: "Triage the board.". Next run Mon 7:00 am (${TZ}).`), error: false });
    expect(t.edits).toEqual([{ op: 'create', kind: 'routine', hireId: HIRE, fields: { cron: '0 7 * * 1-5', timezone: TZ, prompt: 'Triage the board.' } }]);
    expect(t.audits('routine-added')).toBe(1);
  });

  test('add sends business hours only when asked for it, and leaves the key out otherwise', async () => {
    const t = setup();
    expect((await t.call({ action: 'add', cron: '0 * * * *', task: 'Check the queue.', business_hours_only: true })).text).toContain("only inside your owner's working hours");
    await t.call({ action: 'add', cron: '0 7 * * 1-5', task: 'Triage.', business_hours_only: false });
    await t.call({ action: 'add', cron: '0 8 * * 1-5', task: 'Plan.', business_hours_only: 'yes' });
    expect(t.edits.map((e) => e.fields.businessHoursOnly)).toEqual([true, undefined, undefined]);
    expect(t.edits.map((e) => 'businessHoursOnly' in e.fields)).toEqual([true, false, false]);
    expect(ROUTINES_TOOL.inputSchema).toMatchObject({ properties: { business_hours_only: { type: 'boolean' } } });
  });

  test('add takes a zone when one is given', async () => {
    const t = setup();
    expect((await t.call({ action: 'add', cron: '0 9 * * 1', task: 'Post the summary.', tz: 'Europe/London' })).text).toContain('Next run Mon 9:00 am (Europe/London)');
    expect(t.edits[0].fields).toMatchObject({ timezone: 'Europe/London' });
  });

  test('add and stop are refused, with the reason, in a run that is not a conversation the owner started', async () => {
    const cases: [Opts, string][] = [
      [{ scope: 'circle' }, OWNER_ONLY],
      [{ requestedBy: OTHER_PERSON }, OWNER_ONLY],
      [{ owner: null }, OWNER_ONLY],
      [{ kind: 'routine' }, OWNER_ONLY],
      [{ kind: 'card' }, OWNER_ONLY],
      [{ fromHire: HIRE_B }, OWNER_ONLY],
      [{ tainted: true }, TAINTED],
    ];
    for (const [o, why] of cases) {
      const t = setup(o);
      t.cache(uuid(800), { cron: '0 8 * * *', timezone: TZ, prompt: 'Morning.' });
      const add = await t.call({ action: 'add', cron: '0 7 * * 1-5', task: 'Triage.' });
      const stop = await t.call({ action: 'stop', id: uuid(800) });
      for (const r of [add, stop]) expect(r).toEqual({ text: why, error: true });
      expect(t.edits).toEqual([]);
      expect(t.audits('routine-change-refused')).toBe(2);
      expect(t.audits('routine-added')).toBe(0);
    }
  });

  test("list is refused wherever add and stop are, so neither a shared person nor another hire sees the owner's routines", async () => {
    for (const o of [{ scope: 'circle' }, { fromHire: HIRE_B }, { requestedBy: OTHER_PERSON }, { kind: 'routine' }] as Opts[]) {
      const t = setup(o);
      t.cache(uuid(800), { cron: '0 8 * * *', timezone: TZ, prompt: 'Private morning task.' });
      expect(await t.call({ action: 'list' })).toEqual({ text: LIST_OWNER_ONLY, error: true });
    }
    const tainted = setup({ tainted: true });
    tainted.cache(uuid(800), { cron: '0 8 * * *', timezone: TZ, prompt: 'Morning.' });
    expect((await tainted.call({ action: 'list' })).text).toContain(uuid(800));
  });

  test('an add Crew never answered is reported as pending and keeps its slot for the rest of the run', async () => {
    const t = setup({ answer: { ok: false, why: 'no answer from Crew' } });
    for (let i = 0; i < MAX_HIRE_ROUTINES - 1; i++) t.cache(uuid(800 + i), { cron: '0 8 * * *', timezone: TZ, prompt: `Job ${i}` });
    expect(await t.call({ action: 'add', cron: '0 7 * * *', task: 'Tenth.' })).toEqual({ text: ADD_PENDING, error: true });
    expect(t.audits('routine-added')).toBe(0);
    expect(await t.call({ action: 'add', cron: '0 7 * * *', task: 'Tenth again.' })).toEqual({ text: `You already have ${MAX_HIRE_ROUTINES} routines. Stop one first.`, error: true });
    expect(t.edits).toHaveLength(1);
  });

  test('a stop Crew never answered is reported as pending and frees no slot', async () => {
    const t = setup({ answer: { ok: false, why: 'no answer from Crew' } });
    for (let i = 0; i < MAX_HIRE_ROUTINES; i++) t.cache(uuid(800 + i), { cron: '0 8 * * *', timezone: TZ, prompt: `Job ${i}` });
    expect(await t.call({ action: 'stop', id: uuid(800) })).toEqual({ text: STOP_PENDING, error: true });
    expect(t.audits('routine-stopped')).toBe(0);
    expect((await t.call({ action: 'add', cron: '0 7 * * *', task: 'Eleventh.' })).text).toContain('Stop one first');
  });

  test('a routine runs at most once an hour', async () => {
    const t = setup();
    for (const cron of ['*/30 * * * *', '0,30 9 * * *', '* 9 * * *']) {
      expect(await t.call({ action: 'add', cron, task: 'Too often.' })).toEqual({ text: 'A routine runs at most once an hour.', error: true });
    }
    expect(t.edits).toEqual([]);
    expect((await t.call({ action: 'add', cron: '0 * * * *', task: 'Hourly.' })).error).toBe(false);
    expect(t.edits).toHaveLength(1);
  });

  test(`a hire runs at most ${MAX_HIRE_ROUTINES} routines, and another hire's do not count`, async () => {
    const t = setup();
    for (let i = 0; i < MAX_HIRE_ROUTINES - 1; i++) t.cache(uuid(800 + i), { cron: '0 8 * * *', timezone: TZ, prompt: `Job ${i}` });
    t.cache(uuid(850), { cron: '0 8 * * *', timezone: TZ, prompt: 'Not mine' }, HIRE_B);
    expect((await t.call({ action: 'add', cron: '0 7 * * *', task: 'Tenth.' })).error).toBe(false);
    t.cache(uuid(899), { cron: '0 8 * * *', timezone: TZ, prompt: 'Job 9' });
    expect(await t.call({ action: 'add', cron: '0 7 * * *', task: 'Eleventh.' })).toEqual({ text: `You already have ${MAX_HIRE_ROUTINES} routines. Stop one first.`, error: true });
    expect(t.edits).toHaveLength(1);
  });

  test('routines added in this run count against the cap before the Hub syncs them back, and stopped ones stop counting', async () => {
    const t = setup();
    for (let i = 0; i < MAX_HIRE_ROUTINES - 2; i++) t.cache(uuid(800 + i), { cron: '0 8 * * *', timezone: TZ, prompt: `Job ${i}` });
    const add = async (task: string) => t.call({ action: 'add', cron: '0 7 * * *', task });
    expect((await add('Ninth.')).error).toBe(false);
    expect((await add('Tenth.')).error).toBe(false);
    expect((await add('Eleventh.')).text).toContain('Stop one first');
    expect((await t.call({ action: 'stop', id: uuid(800) })).error).toBe(false);
    expect((await add('Eleventh.')).error).toBe(false);
    expect(t.edits.filter((e) => e.op === 'create')).toHaveLength(3);
  });

  test('two adds at once both count against the cap', async () => {
    const t = setup();
    for (let i = 0; i < MAX_HIRE_ROUTINES - 1; i++) t.cache(uuid(800 + i), { cron: '0 8 * * *', timezone: TZ, prompt: `Job ${i}` });
    const both = await Promise.all([t.call({ action: 'add', cron: '0 7 * * *', task: 'A.' }), t.call({ action: 'add', cron: '0 7 * * *', task: 'B.' })]);
    expect(both.map((r) => r.error)).toEqual([false, true]);
    expect(t.edits).toHaveLength(1);
  });

  test('a next run a week or more away carries its date', async () => {
    const t = setup();
    expect((await t.call({ action: 'add', cron: '0 9 1 1 *', task: 'New year review.' })).text).toContain(`Next run Fri Jan 1, 9:00 am (${TZ}).`);
    t.cache(uuid(801), { cron: '0 9 1 1 *', timezone: TZ, prompt: 'New year review.' });
    expect((await t.call({ action: 'list' })).text).toContain('next Fri Jan 1, 9:00 am');
  });

  test('the hourly limit is any cron with more than one minute in an hour, however far off its first run', async () => {
    for (const cron of ['* * 15 * *', '*/5 * 25 12 *', '0,59 1 * * *', '0-1 9 1 1 *']) expect(tooOften(cron)).toBe(true);
    for (const cron of ['0 * * * *', '30 1 * * *', '0 1,2 * * *', '0 23 * * *', '15 0-23 29 2 *']) expect(tooOften(cron)).toBe(false);
    expect((await setup().call({ action: 'add', cron: '* * 15 * *', task: 'Every minute, one day a month.' })).text).toBe('A routine runs at most once an hour.');
  });

  test('a run with no routine editor refuses add and stop, and still lists', async () => {
    const { db } = crewDb();
    db.prepare(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ ownerId: PERSON }));
    const tools = crewTools({ db, raiseCard: () => true, sendMessage: () => true, writeNote: () => true }, { id: uuid(1), hireId: HIRE, scope: 'owner' }, 'chat:x');
    const add = await tools.call('routines', { action: 'add', cron: '0 7 * * *', task: 'Triage.' });
    expect(add).toEqual({ content: [{ type: 'text', text: 'Routines cannot be changed from this run.' }], isError: true });
    expect((await tools.call('routines', { action: 'list' })).content[0].text).toBe('You have no routines.');
  });

  test('a bad cron, zone or task is refused with what is wrong, and nothing is sent', async () => {
    const t = setup();
    for (const cron of ['daily', '0 7 * *', '0 7 * * * *', '99 7 * * *', undefined]) {
      expect(await t.call({ action: 'add', cron, task: 'Triage.' })).toEqual({ text: expect.stringContaining('five cron fields'), error: true });
    }
    expect((await t.call({ action: 'add', cron: '0 7 * * *', task: 'Triage.', tz: 'Mars/Olympus' })).text).toContain('time zone');
    expect((await t.call({ action: 'add', cron: '0 7 * * *', task: '   ' })).text).toContain('The task is 1 to');
    expect((await t.call({ action: 'nap' })).text).toBe('action must be add, list or stop.');
    expect(t.edits).toEqual([]);
  });

  test("offline, or refused by the Hub, add and stop answer with the edit's own reason", async () => {
    const off = setup({ online: false });
    off.cache(uuid(800), { cron: '0 8 * * *', timezone: TZ, prompt: 'Morning.' });
    expect(await off.call({ action: 'add', cron: '0 7 * * *', task: 'Triage.' })).toEqual({ text: 'Crew is offline; try again once it reconnects.', error: true });
    expect(await off.call({ action: 'stop', id: uuid(800) })).toEqual({ text: 'Crew is offline; try again once it reconnects.', error: true });
    expect(off.edits).toEqual([]);
    const refused = setup({ answer: { ok: false, why: 'refused: not the owner' } });
    expect(await refused.call({ action: 'add', cron: '0 7 * * *', task: 'Triage.' })).toEqual({ text: 'Crew refused the routine (refused: not the owner).', error: true });
    expect(refused.audits('routine-added')).toBe(0);
  });

  test("list shows this hire's routines soonest first, with id, task, cron, zone and next run", async () => {
    const t = setup();
    expect((await t.call({ action: 'list' })).text).toBe('You have no routines.');
    t.cache(uuid(801), { cron: '0 9 * * 1', timezone: 'Europe/London', prompt: 'Weekly summary.' });
    t.cache(uuid(802), { cron: '0 7 * * 1-5', timezone: TZ, prompt: 'Triage\n  the board.' });
    t.cache(uuid(803), { cron: '0 8 * * *', timezone: TZ, prompt: 'Not mine' }, HIRE_B);
    expect((await t.call({ action: 'list' })).text).toBe(
      [`- ${uuid(802)}: "Triage the board." — 0 7 * * 1-5 (${TZ}), next Mon 7:00 am`, `- ${uuid(801)}: "Weekly summary." — 0 9 * * 1 (Europe/London), next Mon 9:00 am`].join('\n'),
    );
  });

  test('list marks a business-hours-only routine', async () => {
    const t = setup();
    t.cache(uuid(801), { cron: '0 9 * * 1', timezone: TZ, prompt: 'Weekly summary.', businessHoursOnly: true });
    expect((await t.call({ action: 'list' })).text).toBe(`- ${uuid(801)}: "Weekly summary." — 0 9 * * 1 (${TZ}), business hours only, next Mon 9:00 am`);
  });

  test("stop deletes one of this hire's routines by id, and refuses any other id", async () => {
    const t = setup();
    t.cache(uuid(801), { cron: '0 7 * * 1-5', timezone: TZ, prompt: 'Triage.' });
    t.cache(uuid(803), { cron: '0 8 * * *', timezone: TZ, prompt: 'Not mine' }, HIRE_B);
    for (const id of [uuid(803), 'nope', undefined]) {
      expect(await t.call({ action: 'stop', id })).toEqual({ text: 'No routine of yours has that id. List them first.', error: true });
    }
    expect(await t.call({ action: 'stop', id: ` ${uuid(801)} ` })).toEqual({ text: 'Stopped "Triage.".', error: false });
    expect(t.edits).toEqual([{ op: 'delete', kind: 'routine', objectId: uuid(801), hireId: HIRE, fields: {} }]);
    expect(t.audits('routine-stopped')).toBe(1);
  });
});
