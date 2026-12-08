import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { crewTools, bundlePath } = await import('../server');
import { CREW_TOOL_NAMES } from '../../protocol';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { markTainted } from '../../taint';
import type { HubAnswer } from '../../hub-client';
import { SELF_CHECKED_TOOLS } from '../../run/sandbox-settings';

const BUNDLE = 'a'.repeat(64);

function setup(scope: 'owner' | 'circle' = 'owner') {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, ?, ?, 'hi')`).run(uuid(1), HIRE, scope, PERSON);
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ skillBundleId: 'role:po', skillBundleHash: BUNDLE }));
  raw.query(`INSERT INTO crew_note (note_id, hire_id, scope, path, body) VALUES ('n1', ?, 'owner', 'plan.md', 'owner text'), ('n2', ?, 'shared', 'team.md', 'shared text')`).run(HIRE, HIRE);
  const cards: [string, Record<string, unknown>][] = [];
  const sends: [string, Record<string, unknown>][] = [];
  const notes: [string, Record<string, unknown>][] = [];
  let ids = 0;
  const tools = crewTools(
    {
      db,
      raiseCard: (jobId, raise) => (cards.push([jobId, raise as unknown as Record<string, unknown>]), true),
      sendMessage: (jobId, send) => (sends.push([jobId, send as unknown as Record<string, unknown>]), true),
      writeNote: (jobId, write) => (notes.push([jobId, write as unknown as Record<string, unknown>]), true),
      newId: () => uuid(50 + ++ids),
    },
    { id: uuid(1), hireId: HIRE, scope },
    `chat:${scope}`,
  );
  const text = async (name: string, args: Record<string, unknown>) => (await tools.call(name, args)).content[0].text;
  return { raw, db, tools, cards, sends, notes, text };
}

describe('Crew tools', () => {
  test('the server lists exactly the published tool names, and the run settings allow each without a card', () => {
    const names = setup().tools.tools().map((t) => t.name);
    expect(names).toEqual([...CREW_TOOL_NAMES]);
    expect([...SELF_CHECKED_TOOLS]).toEqual([...CREW_TOOL_NAMES]);
  });

  test('note_write sends the prefixed path at the cached rev, 0 for a new note, under the run scope', async () => {
    const t = setup();
    t.raw.query(`UPDATE crew_note SET rev = 4 WHERE note_id = 'n1'`).run();
    expect(await t.text('note_write', { path: 'owner/plan.md', content: 'new plan' })).toContain('Saved');
    await t.tools.call('note_write', { path: 'shared/fresh.md', content: 'hello' });
    await t.tools.call('note_write', { path: 'shared/team.md', deleted: true });
    expect(t.notes).toEqual([
      [uuid(1), { id: uuid(51), scope: 'owner', path: 'owner/plan.md', rev: 4, content: 'new plan', deleted: false, inboundId: uuid(1) }],
      [uuid(1), { id: uuid(52), scope: 'owner', path: 'shared/fresh.md', rev: 0, content: 'hello', deleted: false, inboundId: uuid(1) }],
      [uuid(1), { id: uuid(53), scope: 'owner', path: 'shared/team.md', rev: 0, content: '', deleted: true, inboundId: uuid(1) }],
    ]);
    expect(t.cards).toEqual([]);
  });

  test('note_write refuses a bad path, a missing body, and an owner note from a circle run', async () => {
    const t = setup('circle');
    for (const path of ['plan.md', 'owner/', 'shared/../x', 'shared/./x', 'shared/a\\b', 'shared//x', 'other/x']) {
      expect((await t.tools.call('note_write', { path, content: 'x' })).isError).toBe(true);
    }
    expect((await t.tools.call('note_write', { path: 'shared/x' })).isError).toBe(true);
    expect((await t.tools.call('note_write', { path: 'owner/plan.md', content: 'x' })).isError).toBe(true);
    const audits = t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'note-scope-refused'`).get() as { n: number };
    expect(audits.n).toBe(1);
    expect(t.notes).toEqual([]);
    await t.tools.call('note_write', { path: 'shared/team.md', content: 'circle may' });
    expect(t.notes[0][1]).toMatchObject({ scope: 'circle', path: 'shared/team.md' });
  });

  test('a shared note change from a tainted run is a note_patch card carrying the note as the run started', async () => {
    const t = setup();
    const ownerFirst = setup();
    t.raw.query(`UPDATE crew_note SET body = 'changed by sync', rev = 3 WHERE note_id = 'n2'`).run();
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    expect(await t.text('note_write', { path: 'shared/team.md', content: 'patched' })).toContain('owner decides');
    await t.tools.call('note_write', { path: 'shared/new.md', content: 'fresh' });
    expect(t.cards.map(([, c]) => c)).toEqual([
      { id: uuid(51), kind: 'note_patch', tainted: true, payload: { path: 'shared/team.md', rev: 0, baseContent: 'shared text', newContent: 'patched' }, inboundId: uuid(1) },
      { id: uuid(52), kind: 'note_patch', tainted: true, payload: { path: 'shared/new.md', rev: 0, baseContent: '', newContent: 'fresh' }, inboundId: uuid(1) },
    ]);
    expect(t.notes).toEqual([]);
    markTainted(ownerFirst.db, HIRE, 'chat:owner', 'web_fetch');
    await ownerFirst.tools.call('note_write', { path: 'owner/plan.md', content: 'mine' });
    expect(ownerFirst.notes).toHaveLength(1);
    expect(ownerFirst.cards).toEqual([]);
  });

  test('send queues a send frame, never a card: to the recipient, or the asking conversation, tainted as the thread is', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    expect(await t.text('send', { recipient: 'ana@bodhi.example', text: 'hello' })).toContain('after the owner approves');
    await t.tools.call('send', { text: 'back to you' });
    expect(t.sends).toEqual([
      [uuid(1), { id: uuid(51), text: 'hello', tainted: true, recipient: 'ana@bodhi.example' }],
      [uuid(1), { id: uuid(52), text: 'back to you', tainted: true, inboundId: uuid(1) }],
    ]);
    expect(t.cards).toEqual([]);
    expect((await t.tools.call('send', { recipient: 'nobody', text: 'x' })).isError).toBe(true);
    expect((await t.tools.call('send', { recipient: 'a@b.c', text: 'x'.repeat(28_001) })).isError).toBe(true);
  });

  test("a turn given the conversation that asked for a build answers into it, as a message would", async () => {
    const t = setup();
    t.raw.query(`UPDATE crew_job SET kind = 'routine' WHERE id = ?`).run(uuid(1));
    t.raw.query(`INSERT INTO crew_turn_inbound (job_id, inbound_id) VALUES (?, ?)`).run(uuid(1), uuid(30));
    await t.tools.call('send', { text: 'on it' });
    expect(t.sends).toEqual([[uuid(1), { id: uuid(51), text: 'on it', tainted: false, inboundId: uuid(30) }]]);
  });

  test('a send with no recipient from a routine names nobody, so it is refused', async () => {
    const t = setup();
    t.raw.query(`UPDATE crew_job SET kind = 'routine' WHERE id = ?`).run(uuid(1));
    expect((await t.tools.call('send', { text: 'hi' })).isError).toBe(true);
    expect(t.sends).toEqual([]);
  });

  test('note_read reads by the job\'s run scope: a circle run never sees owner notes', async () => {
    expect(await setup('owner').text('note_read', { scope: 'owner', path: 'plan.md' })).toBe('owner text');
    const circle = setup('circle');
    expect(await circle.text('note_read', { scope: 'shared', path: 'team.md' })).toBe('shared text');
    const refused = await circle.tools.call('note_read', { scope: 'owner', path: 'plan.md' });
    expect(refused.isError).toBe(true);
    expect((circle.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'note-scope-refused'`).get() as { n: number }).n).toBe(1);
  });

  test('skill_propose raises a skill_change card against the pinned bundle, writes nothing, and keeps the base pin for an undo', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_card_log (raise_id, hire_id, kind, summary, raised_at) VALUES (?, ?, 'skill_change', '1 file', 1)`).run(uuid(51), HIRE);
    const said = await t.text('skill_propose', { files: [{ path: 'triage/SKILL.md', content: '# new' }] });
    expect(t.cards[0][1]).toMatchObject({ kind: 'skill_change', tainted: false, payload: { baseBundle: BUNDLE, files: [{ path: 'triage/SKILL.md', content: '# new' }] } });
    expect(said).toContain('the owner can undo it');
    expect(t.raw.query(`SELECT undo_bundle_id FROM crew_card_log WHERE raise_id = ?`).get(uuid(51))).toEqual({ undo_bundle_id: 'role:po' });
  });

  test('skill_propose from a tainted run says the owner decides first', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    const said = await t.text('skill_propose', { files: [{ path: 'a.md', content: 'x' }] });
    expect(t.cards[0][1]).toMatchObject({ kind: 'skill_change', tainted: true });
    expect(said).toContain('owner decides');
    expect(said).not.toContain('undo');
  });

  test('note_list names the notes a run may read: an owner run sees both scopes, a circle run shared only', async () => {
    expect(await setup('owner').text('note_list', {})).toBe('owner/plan.md\nshared/team.md');
    expect(await setup('circle').text('note_list', {})).toBe('shared/team.md');
    const empty = setup();
    empty.raw.query(`DELETE FROM crew_note`).run();
    expect(await empty.text('note_list', {})).toBe('No notes yet.');
  });

  test('note_list names only this hire\'s notes', async () => {
    const t = setup();
    t.raw.query(`INSERT INTO crew_note (note_id, hire_id, scope, path, body) VALUES ('n3', ?, 'shared', 'other.md', 'x')`).run(uuid(99));
    expect(await t.text('note_list', {})).toBe('owner/plan.md\nshared/team.md');
  });

  test('a note or proposal too large for one Hub frame is refused with a plain reason and nothing is queued', async () => {
    const t = setup();
    const skill = await t.tools.call('skill_propose', { files: [{ path: 'a.md', content: 'x'.repeat(600_000) }] });
    expect(skill.isError).toBe(true);
    expect(skill.content[0].text).toContain('too large');
    const note = await t.tools.call('note_write', { path: 'owner/big.md', content: '€'.repeat(90_000) });
    expect(note.isError).toBe(true);
    expect(note.content[0].text).toContain('too large');
    markTainted(t.db, HIRE, 'chat:owner', 'issue-body');
    const patch = await t.tools.call('note_write', { path: 'shared/team.md', content: '€'.repeat(90_000) });
    expect(patch.isError).toBe(true);
    expect(t.cards).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  test('skill_propose refuses paths outside the bundle and proposals over 1 MB', async () => {
    const t = setup();
    for (const p of ['../x', '/etc/passwd', 'a/../../b', 'a\\b', 'a//b', './a', '']) {
      expect((await t.tools.call('skill_propose', { files: [{ path: p, content: 'x' }] })).isError).toBe(true);
    }
    const big = 'x'.repeat(600 * 1024);
    expect((await t.tools.call('skill_propose', { files: [{ path: 'a.md', content: big }, { path: 'b.md', content: big }] })).isError).toBe(true);
    expect(t.cards).toEqual([]);
    expect(bundlePath('skills/a.md')).toBe('skills/a.md');
  });

});

describe('send to another hire', () => {
  const LEAD = uuid(70);
  const REPORT = uuid(71);
  const PEER = uuid(72);
  const GONE = uuid(73);

  function team(hireSend = true, answer: HubAnswer = { state: 'ack' }) {
    const { raw, db } = crewDb();
    raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    const put = (id: string, body: Record<string, unknown>) => raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(id, JSON.stringify(body));
    put(HIRE, { name: 'Me', state: 'active', leadHireId: LEAD });
    put(LEAD, { name: 'Boss', state: 'active', leadHireId: null });
    put(REPORT, { name: 'Helper', state: 'active', leadHireId: HIRE });
    put(PEER, { name: 'Peer', state: 'active', leadHireId: LEAD });
    put(GONE, { name: 'Gone', state: 'let_go', leadHireId: HIRE });
    const sends: Record<string, unknown>[] = [];
    const tools = crewTools(
      {
        db,
        raiseCard: () => true,
        sendMessage: (_jobId, send) => (sends.push(send as unknown as Record<string, unknown>), true),
        sendAnswer: async () => answer,
        writeNote: () => true,
        hireSend: () => hireSend,
        sendFile: async () => ({ state: 'ack' }),
        fileAccess: () => ({}) as never,
        newId: () => uuid(90),
      },
      { id: uuid(1), hireId: HIRE, scope: 'owner' },
      'chat:owner',
    );
    return { raw, db, tools, sends };
  }

  test('reaches the lead or a direct report by name or id, carrying the run taint', async () => {
    const t = team();
    expect((await t.tools.call('send', { hire: 'boss', text: 'done' })).content[0].text).toBe('Queued for Boss.');
    markTainted(t.db, HIRE, 'chat:owner', 'web_fetch');
    expect((await t.tools.call('send', { hire: REPORT, text: 'go' })).isError).toBeFalsy();
    expect(t.sends).toEqual([
      { id: uuid(90), text: 'done', tainted: false, toHireId: LEAD },
      { id: uuid(90), text: 'go', tainted: true, toHireId: REPORT },
    ]);
  });

  test('a peer, a let-go report, itself or an unknown hire is refused here and audited', async () => {
    const t = team();
    for (const hire of ['Peer', 'Gone', 'Me', 'nobody', '']) {
      const r = await t.tools.call('send', { hire, text: 'x' });
      expect(r.isError).toBe(true);
    }
    expect((await t.tools.call('send', { hire: 'Peer', text: 'x' })).content[0].text).toBe('You can message only your lead and your direct reports: Boss, Helper.');
    expect(t.sends).toEqual([]);
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'hire-send-refused'`).get()).toEqual({ n: 5 });
  });

  test('a send the Hub refuses tells the hire why, or names the reason when the Hub gave none', async () => {
    const capped = await team(true, { state: 'refused', reason: 'rate-limited', why: 'Wait an hour.' }).tools.call('send', { hire: 'Boss', text: 'x' });
    expect(capped).toMatchObject({ isError: true, content: [{ text: 'Wait an hour.' }] });
    const plain = await team(true, { state: 'refused', reason: 'scope' }).tools.call('send', { hire: 'Boss', text: 'x' });
    expect(plain).toMatchObject({ isError: true, content: [{ text: 'The Hub refused the message (scope).' }] });
    const later = await team(true, { state: 'pending' }).tools.call('send', { hire: 'Boss', text: 'x' });
    expect(later.content[0].text).toBe('Queued for Boss.');
  });

  test('a hire and a recipient together are refused', async () => {
    const t = team();
    expect((await t.tools.call('send', { hire: 'Boss', recipient: 'a@b.c', text: 'x' })).isError).toBe(true);
    expect(t.sends).toEqual([]);
  });

  test('a Hub that does not take hire sends refuses it here, before anything is queued', async () => {
    const t = team(false);
    const r = await t.tools.call('send', { hire: 'Boss', text: 'x' });
    expect(r.content[0].text).toBe('Crew Hub needs an update before hires can message each other.');
    expect(r.isError).toBe(true);
    expect(t.sends).toEqual([]);
  });

  test('send_file to a hire is refused', async () => {
    const t = team();
    const r = await t.tools.call('send_file', { path: 'x.txt', hire: 'Boss' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Files cannot go to another hire');
  });
});
