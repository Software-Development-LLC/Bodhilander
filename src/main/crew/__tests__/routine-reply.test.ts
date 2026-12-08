import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
const { deliverHoldNotice, deliverReply, isRoutineJob, routineHeading, undeliveredHeading } = await import('../routine-reply');
const { MAX_TEXT } = await import('../protocol');
const { EpochFence } = await import('../epoch');
const { markTainted } = await import('../taint');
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

/** A hub that stamps the way the real one does: a dropped job, or one older than the hire's epoch, is refused; `queued` ids are duplicates. */
function fencedHub(db: Parameters<typeof deliverReply>[0], owner: { name: string; upn: string } | null, queued: string[] = []) {
  const fence = new EpochFence(db);
  const sent: [string, { recipient?: string; inboundId?: string; text: string }][] = [];
  const takes = (id: string) => fence.stampFor(id) !== null && !queued.includes(id);
  return {
    sent,
    replies: [] as string[],
    sendReply(id: string) {
      this.replies.push(id);
      return takes(id);
    },
    sendMessage: (id: string, send: { recipient?: string; inboundId?: string; text: string }) => (sent.push([id, send]), takes(id)),
    owner: () => owner,
  };
}
const OWNER = { name: 'Owner', upn: 'owner@bodhi.test' };
const fenceAt = (db: Parameters<typeof deliverReply>[0], epoch: number) =>
  db.prepare(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, ?, '{}')`).run(HIRE, epoch);
const answerJob = (db: Parameters<typeof deliverReply>[0], epoch: number) =>
  db.prepare(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, ?, 'owner', ?, 'answer', ?)`).run(uuid(3), HIRE, epoch, PERSON, uuid(50));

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

  test("a reply carries its run's taint: clean when the run's thread is clean, tainted when it is not or no run is on record", () => {
    const t = setup(OWNER);
    const taints: boolean[] = [];
    const hub = { ...t.hub, sendReply: (_id: string, _text: string, tainted: boolean) => (taints.push(tainted), true) };
    t.db.prepare(`INSERT INTO crew_run (id, job_id, hire_id, thread_key) VALUES ('r2', ?, ?, 'chat:owner')`).run(uuid(2), HIRE);
    expect(deliverReply(t.db, hub, uuid(2), uuid(2), 'ok')).toBe(true);
    markTainted(t.db, HIRE, 'chat:owner', 'github:outside-org');
    expect(deliverReply(t.db, hub, uuid(2), uuid(2), 'ok')).toBe(true);
    expect(deliverReply(t.db, hub, uuid(9), uuid(9), 'ok')).toBe(true);
    expect(taints).toEqual([false, true, true]);
  });

  test('a turn given the conversation that asked for its build is answered there, unheaded', () => {
    const t = setup(OWNER);
    t.db.prepare(`INSERT INTO crew_turn_inbound (job_id, inbound_id) VALUES (?, ?)`).run(uuid(1), uuid(30));
    const sent: [string, { recipient?: string; inboundId?: string; text: string }][] = [];
    const hub = { ...t.hub, sendMessage: (id: string, send: { recipient?: string; inboundId?: string; text: string }) => (sent.push([id, send]), true) };
    expect(deliverReply(t.db, hub, uuid(1), uuid(1), 'It merged.')).toBe(true);
    expect(sent).toEqual([[uuid(1), { id: derivedUuid(`turn-reply:${uuid(1)}`), text: 'It merged.', tainted: true, inboundId: uuid(30) }]]);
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

  test("an answer's reply whose asking job is fenced or gone goes to the owner's UPN, headed and audited", () => {
    for (const asking of [uuid(2), uuid(9)]) {
      const t = setup(OWNER);
      fenceAt(t.db, 2);
      answerJob(t.db, 2);
      const hub = fencedHub(t.db, OWNER);
      expect(deliverReply(t.db, hub, asking, uuid(3), 'the reply', true)).toBe(true);
      expect(hub.sent.map(([id, s]) => [id, s.inboundId, s.recipient])).toEqual([[asking, asking, undefined], [uuid(3), undefined, 'owner@bodhi.test']]);
      const meant = asking === uuid(2) ? `the owner conversation with ${PERSON}` : 'a conversation this machine no longer has';
      expect(hub.sent[1][1].text).toBe(`${undeliveredHeading(meant)}\n\nthe reply`);
      expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-to-owner', hire_id: HIRE })]);
    }
  });

  test("an answer's reply that reaches no one is audited, never dropped silently", () => {
    const t = setup(null);
    fenceAt(t.db, 2);
    expect(deliverReply(t.db, fencedHub(t.db, null), uuid(2), uuid(3), 'the reply', true)).toBe(false);
    expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-dropped', hire_id: HIRE })]);
  });

  test("a routine's answer whose routine job is fenced goes to the owner under the answering job, headed and audited", () => {
    const t = setup(OWNER);
    fenceAt(t.db, 2);
    answerJob(t.db, 2);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, hub, uuid(1), uuid(3), 'the reply', true)).toBe(true);
    expect(hub.sent.map(([id, s]) => [id, s.recipient, s.text])).toEqual([
      [uuid(1), 'owner@bodhi.test', 'Routine: Triage.\n\nthe reply'],
      [uuid(3), 'owner@bodhi.test', `${undeliveredHeading('you, from Routine: Triage.')}\n\nRoutine: Triage.\n\nthe reply`],
    ]);
    expect(t.audits()).toEqual([expect.objectContaining({ event: 'reply-to-owner', hire_id: HIRE })]);
  });

  test('a reply already queued is not sent again to the owner; one whose job is fenced is tried there and audited', () => {
    const t = setup(OWNER);
    const dup = fencedHub(t.db, OWNER, [uuid(2), uuid(1)]);
    expect(deliverReply(t.db, dup, uuid(2), uuid(2), 'ok')).toBe(false);
    expect(deliverReply(t.db, dup, uuid(1), uuid(1), 'ok')).toBe(false);
    expect(deliverReply(t.db, dup, uuid(2), uuid(3), 'ok', true)).toBe(false);
    expect(dup.sent.map(([id]) => id)).toEqual([uuid(1), uuid(2)]);
    expect(t.audits()).toEqual([]);
    fenceAt(t.db, 2);
    const fenced = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, fenced, uuid(2), uuid(2), 'ok')).toBe(false);
    expect(fenced.sent.map(([id, s]) => [id, s.recipient])).toEqual([[uuid(2), 'owner@bodhi.test']]);
    expect(t.audits().map((a) => a.event)).toEqual(['reply-dropped']);
  });

  test("an owner fallback carries the answering run's taint, from a refused conversation or a fenced routine", () => {
    for (const tainted of [false, true]) {
      const t = setup(OWNER);
      fenceAt(t.db, 2);
      answerJob(t.db, 2);
      t.db.prepare(`INSERT INTO crew_run (id, job_id, hire_id, thread_key) VALUES ('r3', ?, ?, 'thread-3')`).run(uuid(3), HIRE);
      if (tainted) markTainted(t.db, HIRE, 'thread-3', 'web');
      const hub = fencedHub(t.db, OWNER);
      expect(deliverReply(t.db, hub, uuid(2), uuid(3), 'from a chat')).toBe(true);
      expect(deliverReply(t.db, hub, uuid(1), uuid(3), 'from a routine')).toBe(true);
      const toOwner = hub.sent.filter(([id]) => id === uuid(3)) as [string, { tainted?: boolean }][];
      expect(toOwner.map(([, s]) => s.tainted)).toEqual([tainted, tainted]);
    }
  });

  test('a reply for a job this machine no longer has is audited as dropped', () => {
    const t = setup(OWNER);
    answerJob(t.db, 1);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, hub, uuid(9), uuid(3), 'the reply')).toBe(false);
    expect(hub.replies).toEqual([uuid(9)]);
    expect(t.audits()).toEqual([{ event: 'reply-dropped', hire_id: HIRE, detail: JSON.stringify({ jobId: uuid(3), replyTo: uuid(9) }) }]);
  });

  test('a conversation with no asker is named by its scope alone in the owner heading', () => {
    const t = setup(OWNER);
    t.db.prepare(`UPDATE crew_job SET requested_by = '' WHERE id = ?`).run(uuid(2));
    fenceAt(t.db, 2);
    answerJob(t.db, 2);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, hub, uuid(2), uuid(3), 'the reply', true)).toBe(true);
    expect(hub.sent[1][1].text).toBe(`${undeliveredHeading('the owner conversation')}\n\nthe reply`);
  });

  test('a reply too long for one message is cut beneath its heading, which stays whole', () => {
    const long = 'x'.repeat(MAX_TEXT);
    const t = setup(OWNER);
    const routine = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, routine, uuid(1), uuid(1), long)).toBe(true);
    fenceAt(t.db, 2);
    answerJob(t.db, 2);
    const fenced = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, fenced, uuid(2), uuid(3), long, true)).toBe(true);
    const heading = undeliveredHeading(`the owner conversation with ${PERSON}`);
    for (const [prefix, text] of [['Routine: Triage.\n\n', routine.sent[0][1].text], [`${heading}\n\n`, fenced.sent[1][1].text]]) {
      expect(text.startsWith(prefix)).toBe(true);
      expect(text.length).toBeLessThanOrEqual(MAX_TEXT);
      expect(text).toContain('… (cut at');
    }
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

describe('a check-in or wrap-up', () => {
  const checkIn = (db: Parameters<typeof deliverReply>[0]) =>
    db.prepare(`INSERT INTO crew_check_in (job_id, hire_id, kind, at, shift_date) VALUES (?, ?, 'check-in', 1, '2026-12-07')`).run(uuid(1), HIRE);

  test("answers the owner as the hire would in chat, with no routine heading, cut to one message", () => {
    const t = setup(OWNER);
    checkIn(t.db);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, hub, uuid(1), uuid(1), "I'm free. Want me to take #12 next?")).toBe(true);
    expect(hub.sent).toEqual([[uuid(1), expect.objectContaining({ recipient: OWNER.upn, text: "I'm free. Want me to take #12 next?" })]]);
    expect(deliverReply(t.db, hub, uuid(1), uuid(1), 'x'.repeat(MAX_TEXT + 10))).toBe(true);
    expect(hub.sent[1][1].text.length).toBeLessThanOrEqual(MAX_TEXT);
  });

  test('is never told the owner about as held, and is named as a check-in when its reply goes astray', () => {
    const t = setup(OWNER);
    checkIn(t.db);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverHoldNotice(t.db, hub, uuid(1), 'held')).toBe('not-applicable');
    expect(hub.sent).toEqual([]);
    fenceAt(t.db, 2);
    answerJob(t.db, 2);
    const fenced = fencedHub(t.db, OWNER);
    expect(deliverReply(t.db, fenced, uuid(1), uuid(3), 'hi')).toBe(true);
    expect(fenced.sent.at(-1)?.[1].text).toBe(`${undeliveredHeading('you, from a check-in')}\n\nhi`);
  });
});

describe('deliverHoldNotice', () => {
  const NOTICE = "I can't start yet: the tools host is down. I'll pick this up as soon as it clears.";

  test("a message job's notice goes into its own conversation as a send, leaving the reply to the run", () => {
    const t = setup(OWNER);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverHoldNotice(t.db, hub, uuid(2), NOTICE)).toBe('sent');
    expect(hub.replies).toEqual([]);
    expect(hub.sent).toEqual([[uuid(2), expect.objectContaining({ inboundId: uuid(2), text: NOTICE, tainted: false })]]);
    expect(deliverReply(t.db, hub, uuid(2), uuid(2), 'the real answer')).toBe(true);
    expect(hub.replies).toEqual([uuid(2)]);
  });

  test("a routine's notice goes to the owner under the routine's heading, and waits while the owner is unknown", () => {
    const t = setup(OWNER);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverHoldNotice(t.db, hub, uuid(1), NOTICE)).toBe('sent');
    expect(hub.sent).toEqual([[uuid(1), expect.objectContaining({ recipient: OWNER.upn, text: `Routine: Triage.\n\n${NOTICE}` })]]);
    const nobody = fencedHub(t.db, null);
    expect(deliverHoldNotice(t.db, nobody, uuid(1), NOTICE)).toBe('retry');
    expect(nobody.sent).toEqual([]);
  });

  test('a notice for another reason on the same job is a new frame, and both are queued', () => {
    const t = setup(OWNER);
    const hub = fencedHub(t.db, OWNER);
    const later = "I can't start yet: the broker is missing. I'll pick this up as soon as it clears.";
    expect(deliverHoldNotice(t.db, hub, uuid(2), NOTICE)).toBe('sent');
    expect(deliverHoldNotice(t.db, hub, uuid(2), later)).toBe('sent');
    const ids = hub.sent.map(([, send]) => (send as { id?: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  test.each([
    ['a hire-to-hire message', `INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, from_hire_id) VALUES (?, ?, 1, 'owner', ?, 'x', '${uuid(60)}')`],
    ['an answer to an ask', `INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text, ask_id) VALUES (?, ?, 1, 'owner', ?, 'x', '${uuid(61)}')`],
    ['a circle message', `INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'circle', ?, 'x')`],
    ['a card', `INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'card', 1, 'owner', ?, 'x')`],
    ['a build', `INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, 'build', 1, 'owner', ?, 'x')`],
  ])('%s is not told', (_name, insert) => {
    const t = setup(OWNER);
    t.db.prepare(insert).run(uuid(5), HIRE, PERSON);
    const hub = fencedHub(t.db, OWNER);
    expect(deliverHoldNotice(t.db, hub, uuid(5), NOTICE)).toBe('not-applicable');
    expect(hub.sent).toEqual([]);
  });

  test('a notice already queued under its id counts as sent', () => {
    const t = setup(OWNER);
    const hub = fencedHub(t.db, OWNER, [uuid(2)]);
    expect(deliverHoldNotice(t.db, hub, uuid(2), NOTICE)).toBe('sent');
  });

  test('a conversation that can no longer be sent into is not told, and is not tried again', () => {
    const t = setup(OWNER);
    t.db.prepare(`UPDATE crew_job SET state = 'dropped' WHERE id = ?`).run(uuid(2));
    const hub = fencedHub(t.db, OWNER);
    expect(deliverHoldNotice(t.db, hub, uuid(2), NOTICE)).toBe('not-applicable');
    expect(deliverHoldNotice(t.db, hub, uuid(9), NOTICE)).toBe('not-applicable');
  });
});
