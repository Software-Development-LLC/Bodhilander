import { describe, expect, test } from 'bun:test';
import { HIRE, PERSON, crewDb, uuid } from './crew-db';
import { listCards, markCardAcked, recordCardDecision, recordCardRaise, recordSkillBase, dropRefusedCard } from '../card-log';
import type { CardRaiseFrame } from '../protocol';

const raise = (n: number, over: Partial<CardRaiseFrame> = {}): CardRaiseFrame => ({
  type: 'card_raise', id: uuid(n), hireId: HIRE, epoch: 1, kind: 'permission', tainted: false, payload: { tool: 'Bash', summary: 'Bash {"command":"ls"}' }, ...over,
});

function setup() {
  const t = crewDb();
  t.raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ada' }));
  return t;
}

describe('card log', () => {
  test('a raised card shows as sending until the Hub acks it, then waiting, then decided', () => {
    const { db } = setup();
    recordCardRaise(db, raise(1), 1000);
    expect(listCards(db)).toEqual([
      { raiseId: uuid(1), hireId: HIRE, hireName: 'Ada', kind: 'permission', summary: 'Bash {"command":"ls"}', raisedAt: 1000, decision: null, decidedBy: null, state: 'sending' },
    ]);
    markCardAcked(db, uuid(1));
    expect(listCards(db)?.[0].state).toBe('waiting');
    recordCardDecision(db, uuid(1), 'denied', PERSON);
    expect(listCards(db)?.[0]).toMatchObject({ decision: 'denied', decidedBy: PERSON, state: 'decided' });
  });

  test('a card whose run ended without a decision shows as closed', () => {
    const { raw, db } = setup();
    raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, state) VALUES (?, ?, ?, 'chat:owner', 'owner', ?, 'permission', 'closed')`).run(uuid(1), uuid(9), HIRE, PERSON);
    recordCardRaise(db, raise(1), 1000);
    markCardAcked(db, uuid(1));
    expect(listCards(db)?.[0].state).toBe('closed');
  });

  test('a card whose run waited out the hold shows as parked', () => {
    const { raw, db } = setup();
    raw.query(`INSERT INTO crew_card (raise_id, job_id, hire_id, thread_key, scope, requested_by, kind, state) VALUES (?, ?, ?, 'chat:owner', 'owner', ?, 'permission', 'parked')`).run(uuid(1), uuid(9), HIRE, PERSON);
    recordCardRaise(db, raise(1), 1000);
    markCardAcked(db, uuid(1));
    expect(listCards(db)?.[0].state).toBe('parked');
  });

  test('a refused raise leaves the list and is audited; an ack for any other frame changes nothing', () => {
    const { raw, db } = setup();
    recordCardRaise(db, raise(1), 1000);
    recordCardRaise(db, raise(2, { kind: 'note_patch', payload: { path: 'team.md', rev: 1, baseContent: '', newContent: 'x' } }), 2000);
    markCardAcked(db, uuid(77));
    dropRefusedCard(db, uuid(1), 'scope');
    expect(listCards(db)?.map((c) => [c.raiseId, c.summary, c.state])).toEqual([[uuid(2), 'team.md', 'sending']]);
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'card-raise-refused'`).get()).toEqual({ n: 1 });
  });

  test("only the hire's latest applied skill change offers an undo, back to the pin it was made against", () => {
    const { raw, db } = setup();
    const skill = (n: number) => raise(n, { kind: 'skill_change', payload: { baseBundle: 'a'.repeat(64), files: [{ path: 'a.md', content: 'x' }] } });
    const pin = (id: string) => raw.query(`UPDATE crew_hire_cache SET data = ? WHERE hire_id = ?`).run(JSON.stringify({ name: 'Ada', skillBundleId: id }), HIRE);
    recordCardRaise(db, skill(1), 1000);
    recordSkillBase(db, uuid(1), 'role:po');
    recordCardRaise(db, skill(2), 2000);
    recordSkillBase(db, uuid(2), 'b1');
    recordCardRaise(db, skill(3), 3000);
    recordSkillBase(db, uuid(3), 'b2');
    pin('b2');
    const undo = () => Object.fromEntries((listCards(db) ?? []).map((c) => [c.raiseId, c.undoBundleId]));
    recordCardDecision(db, uuid(1), 'approved', PERSON);
    recordCardDecision(db, uuid(2), 'approved', PERSON);
    expect(undo()).toEqual({ [uuid(1)]: undefined, [uuid(2)]: 'b1', [uuid(3)]: undefined });
    recordCardDecision(db, uuid(3), 'denied', PERSON);
    expect(undo()[uuid(2)]).toBe('b1');
    pin('b1');
    expect(undo()[uuid(2)]).toBeUndefined();
  });

  test('two applied skill changes raised in the same millisecond offer one undo, the later one', () => {
    const { db } = setup();
    const skill = (n: number) => raise(n, { kind: 'skill_change', payload: { baseBundle: 'a'.repeat(64), files: [{ path: 'a.md', content: 'x' }] } });
    for (const n of [1, 2]) {
      recordCardRaise(db, skill(n), 1000);
      recordSkillBase(db, uuid(n), `b${n}`);
      recordCardDecision(db, uuid(n), 'approved', PERSON);
    }
    expect((listCards(db) ?? []).filter((c) => c.undoBundleId).map((c) => c.undoBundleId)).toEqual(['b2']);
  });

  test('a permission card never offers an undo', () => {
    const { db } = setup();
    recordCardRaise(db, raise(1), 1000);
    recordSkillBase(db, uuid(1), 'role:po');
    recordCardDecision(db, uuid(1), 'approved', PERSON);
    expect(listCards(db)?.[0].undoBundleId).toBeUndefined();
  });

  test('a decision for a card this machine never raised adds nothing', () => {
    const { db } = setup();
    recordCardDecision(db, uuid(5), 'approved', PERSON);
    expect(listCards(db)).toEqual([]);
  });
});
