import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
const { deliverReply, isRoutineJob, routineHeading } = await import('../routine-reply');
const { crewDb, HIRE, PERSON, uuid } = await import('./crew-db');
const { derivedUuid } = await import('../hub-client');

function setup(owner: { name: string; upn: string } | null) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'routine', 1, 'owner', ?, 'Triage.')`).run(uuid(1), HIRE, PERSON);
  raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(2), HIRE, PERSON);
  const replies: string[] = [];
  const sends: string[] = [];
  const hub = {
    sendReply: (id: string) => (replies.push(id), true),
    sendMessage: (id: string) => (sends.push(id), true),
    owner: () => owner,
  };
  const audits = () => raw.query(`SELECT event, hire_id, detail FROM crew_audit`).all() as { event: string; hire_id: string; detail: string }[];
  return { db, hub, replies, sends, audits };
}

describe('routineHeading', () => {
  test('is the first line of the task, trimmed', () => {
    expect(routineHeading('Triage the board.\nPost what needs a decision.')).toBe('Routine: Triage the board.');
    expect(routineHeading('Triage the board.\r\nPost what needs a decision.')).toBe('Routine: Triage the board.');
    expect(routineHeading('\n\n  \n  Triage the board.  \nThen post.')).toBe('Routine: Triage the board.');
  });

  test('a first line over 80 characters is cut and marked', () => {
    const long = 'x'.repeat(81);
    expect(routineHeading(`${long}\nmore`)).toBe(`Routine: ${'x'.repeat(80)}…`);
    expect(routineHeading('y'.repeat(80))).toBe(`Routine: ${'y'.repeat(80)}`);
  });
});

describe('deliverReply', () => {
  test('a job that is not a routine is replied to in its conversation', () => {
    const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
    expect(isRoutineJob(t.db, uuid(2))).toBe(false);
    expect(deliverReply(t.db, t.hub, uuid(2), uuid(2), 'ok')).toBe(true);
    expect(t.replies).toEqual([uuid(2)]);
    expect(t.sends).toEqual([]);
  });

  test('an answer to an ask is a send into the asking conversation under its own id, since the asking run already replied', () => {
    const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
    const sent: unknown[] = [];
    const hub = { ...t.hub, sendMessage: (id: string, send: unknown) => (sent.push([id, send]), true) };
    expect(deliverReply(t.db, hub, uuid(2), uuid(3), 'the answer', true)).toBe(true);
    expect(t.replies).toEqual([]);
    expect(sent).toEqual([[uuid(2), { id: derivedUuid(`answer-reply:${uuid(3)}`), text: 'the answer', tainted: true, inboundId: uuid(2) }]]);
    expect(deliverReply(t.db, hub, uuid(1), uuid(3), 'x', true)).toBe(true);
    expect((sent[1] as [string, { recipient?: string }])[1].recipient).toBe('owner@bodhi.test');
  });

  test("an answer's reply whose asking job is stale, dropped or gone goes to the owner's UPN, audited", () => {
    for (const asking of [uuid(2), uuid(9)]) {
      const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
      t.db.prepare(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'owner', ?, 'answer', ?)`).run(uuid(3), HIRE, PERSON, uuid(50));
      const sent: [string, { recipient?: string; inboundId?: string }][] = [];
      const hub = { ...t.hub, sendMessage: (id: string, send: { recipient?: string; inboundId?: string }) => (sent.push([id, send]), id === uuid(3)) };
      expect(deliverReply(t.db, hub, asking, uuid(3), 'the reply', true)).toBe(true);
      expect(sent.map(([id, s]) => [id, s.inboundId, s.recipient])).toEqual([[asking, asking, undefined], [uuid(3), undefined, 'owner@bodhi.test']]);
      expect(t.replies).toEqual([]);
      expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-to-owner', hire_id: HIRE })]);
    }
  });

  test("a card turn's reply whose raising job was dropped goes to the owner, never silently nowhere", () => {
    const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
    t.db.prepare(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(uuid(2));
    t.db.prepare(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'card', 2, 'owner', ?, 'deployed')`).run(uuid(4), HIRE, PERSON);
    const sent: [string, { recipient?: string }][] = [];
    const hub = { ...t.hub, sendMessage: (id: string, send: { recipient?: string }) => (sent.push([id, send]), true) };
    expect(deliverReply(t.db, hub, uuid(2), uuid(4), 'it may be queued')).toBe(true);
    expect(t.replies).toEqual([]);
    expect(sent.map(([id, s]) => [id, s.recipient])).toEqual([[uuid(4), 'owner@bodhi.test']]);
    expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-to-owner' })]);
  });

  test("an answer's reply that reaches no one is audited, never dropped silently", () => {
    const t = setup(null);
    const hub = { ...t.hub, sendMessage: () => false };
    expect(deliverReply(t.db, hub, uuid(2), uuid(3), 'the reply', true)).toBe(false);
    expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-dropped', hire_id: HIRE })]);
  });

  test("a routine's answer whose routine job went stale goes to the owner under the answering job, audited", () => {
    const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
    const sent: [string, { recipient?: string; text: string }][] = [];
    const hub = { ...t.hub, sendMessage: (id: string, send: { recipient?: string; text: string }) => (sent.push([id, send]), id === uuid(3)) };
    expect(deliverReply(t.db, hub, uuid(1), uuid(3), 'the reply', true)).toBe(true);
    expect(sent.map(([id, s]) => [id, s.recipient, s.text])).toEqual([
      [uuid(1), 'owner@bodhi.test', 'Routine: Triage.\n\nthe reply'],
      [uuid(3), 'owner@bodhi.test', 'Routine: Triage.\n\nthe reply'],
    ]);
    expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-to-owner', hire_id: HIRE })]);
  });

  test('a reply its conversation refuses goes to the owner, and one nobody takes is audited as dropped', () => {
    const t = setup({ name: 'Owner', upn: 'owner@bodhi.test' });
    const hub = { ...t.hub, sendReply: (id: string) => (t.replies.push(id), false) };
    expect(deliverReply(t.db, hub, uuid(2), uuid(2), 'ok')).toBe(true);
    expect([t.replies, t.sends]).toEqual([[uuid(2)], [uuid(2)]]);
    expect(deliverReply(t.db, { ...hub, sendMessage: () => false }, uuid(1), uuid(1), 'ok')).toBe(false);
    expect(t.audits().map((a) => a.event)).toEqual(['reply-to-owner', 'reply-dropped']);
  });

  test("with the owner's UPN unknown or empty, a routine's text is not sent and the drop is audited", () => {
    for (const owner of [null, { name: 'Owner', upn: '' }]) {
      const t = setup(owner);
      expect(isRoutineJob(t.db, uuid(1))).toBe(true);
      expect(deliverReply(t.db, t.hub, uuid(1), uuid(1), 'ok')).toBe(false);
      expect(t.sends).toEqual([]);
      expect(t.replies).toEqual([]);
      expect(t.audits()).toEqual([{ event: 'routine-reply-dropped', hire_id: HIRE, detail: JSON.stringify({ jobId: uuid(1) }) }]);
    }
  });
});
