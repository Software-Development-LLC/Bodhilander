import { describe, expect, test } from 'bun:test';
import { askAnswered, recordAsk } from '../asks';
import { EpochFence } from '../epoch';
import { HIRE, HIRE_B, PERSON, crewDb, uuid } from './crew-db';

const answer = (n: number, askId?: string, hireId = HIRE) => ({
  type: 'deliver' as const, id: uuid(n), hireId, epoch: 1, scope: 'owner' as const, requestedBy: PERSON, text: 'yes', from: 'Bo', ...(askId ? { askId } : {}),
});

describe('asks', () => {
  test('an answer resumes the thread that asked, and counts as outside content', () => {
    const { raw, db } = crewDb();
    recordAsk(db, { id: uuid(50), hireId: HIRE, jobId: uuid(1), threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON });
    new EpochFence(db).recordDelivery(answer(2, uuid(50)));
    expect(askAnswered(db, uuid(2))).toEqual({ threadKey: 'chat:owner', jobId: uuid(1) });
    expect(raw.query(`SELECT ask_id, tainted FROM crew_job WHERE id = ?`).get(uuid(2))).toEqual({ ask_id: uuid(50), tainted: 1 });
  });

  test('an unknown askId, or one another hire asked, is an ordinary new message', () => {
    const { db } = crewDb();
    recordAsk(db, { id: uuid(50), hireId: HIRE_B, jobId: uuid(1), threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON });
    const fence = new EpochFence(db);
    fence.recordDelivery(answer(2, uuid(50)));
    fence.recordDelivery(answer(3, uuid(51)));
    fence.recordDelivery(answer(4));
    expect(askAnswered(db, uuid(2))).toBeNull();
    expect(askAnswered(db, uuid(3))).toBeNull();
    expect(askAnswered(db, uuid(4))).toBeNull();
  });

  test('an answer in another scope does not resume the thread that asked', () => {
    const { db } = crewDb();
    recordAsk(db, { id: uuid(50), hireId: HIRE, jobId: uuid(1), threadKey: 'chat:owner', scope: 'owner', requestedBy: PERSON });
    new EpochFence(db).recordDelivery({ ...answer(2, uuid(50)), scope: 'circle' });
    expect(askAnswered(db, uuid(2))).toBeNull();
  });
});
