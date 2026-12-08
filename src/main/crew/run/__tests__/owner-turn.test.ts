import { describe, expect, test } from 'bun:test';
import { HIRE, MACHINE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { hireRunsHere, queueOwnerTurn, turnInbound } from '../owner-turn';

function setup(o: { home?: string | null; state?: string; lease?: boolean; owner?: string | null } = {}) {
  const { raw, db } = crewDb();
  const hire = { state: o.state ?? 'active', homeMachineId: o.home === undefined ? MACHINE : o.home, epoch: 3, ownerId: o.owner === undefined ? PERSON : o.owner };
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 3, ?)`).run(HIRE, JSON.stringify(hire));
  const hub = { canStart: () => o.lease ?? true, knownEpoch: () => 3 };
  return { raw, db, hub };
}

describe('hireRunsHere', () => {
  test('the epoch for an active hire at home with a lease', () => {
    const { db, hub } = setup();
    expect(hireRunsHere(db, hub, MACHINE, HIRE)).toBe(3);
  });

  test('null on another machine, without a lease, or when paused', () => {
    expect(hireRunsHere(setup().db, setup().hub, uuid(9), HIRE)).toBeNull();
    const noLease = setup({ lease: false });
    expect(hireRunsHere(noLease.db, noLease.hub, MACHINE, HIRE)).toBeNull();
    const paused = setup({ state: 'paused' });
    expect(hireRunsHere(paused.db, paused.hub, MACHINE, HIRE)).toBeNull();
    const nowhere = setup();
    expect(hireRunsHere(nowhere.db, nowhere.hub, null, HIRE)).toBeNull();
  });
});

describe('queueOwnerTurn', () => {
  test('queues an owner-scope turn once per key, requested by the owner', () => {
    const { raw, db, hub } = setup();
    const first = queueOwnerTurn(db, hub, MACHINE, HIRE, 'k', 'Do it');
    const again = queueOwnerTurn(db, hub, MACHINE, HIRE, 'k', 'Do it again');
    expect(first).not.toBeNull();
    expect(again).toBe(first);
    expect(raw.query(`SELECT kind, scope, requested_by, text, state, epoch FROM crew_job`).all()).toEqual([
      { kind: 'routine', scope: 'owner', requested_by: PERSON, text: 'Do it', state: 'queued', epoch: 3 },
    ]);
  });

  test('nothing when the hire cannot run here or has no owner yet', () => {
    const away = setup({ home: uuid(9) });
    expect(queueOwnerTurn(away.db, away.hub, MACHINE, HIRE, 'k', 'x')).toBeNull();
    const ownerless = setup({ owner: null });
    expect(queueOwnerTurn(ownerless.db, ownerless.hub, MACHINE, HIRE, 'k', 'x')).toBeNull();
    expect(away.raw.query(`SELECT COUNT(*) AS n FROM crew_job`).get()).toEqual({ n: 0 });
  });
});

describe('where an owner turn is answered', () => {
  test('a turn given a conversation is answered there; without one, to the owner', () => {
    const { db } = setup();
    const inChat = queueOwnerTurn(db, setup().hub, MACHINE, HIRE, 'chat', 'x', uuid(30)) as string;
    const toOwner = queueOwnerTurn(db, setup().hub, MACHINE, HIRE, 'owner', 'x', null) as string;
    expect(turnInbound(db, inChat)).toEqual({ inboundId: uuid(30) });
    expect(turnInbound(db, toOwner)).toEqual({});
  });

  test("a message job is answered in its own conversation, and an unknown job nowhere", () => {
    const { raw, db } = setup();
    raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, 'message', 3, 'owner', ?, 't', 'queued')`).run(uuid(40), HIRE, PERSON);
    expect(turnInbound(db, uuid(40))).toEqual({ inboundId: uuid(40) });
    expect(turnInbound(db, uuid(41))).toEqual({});
  });
});
