import { afterEach, describe, expect, test } from 'bun:test';
import { HIRE, PERSON, crewDb } from '../../__tests__/crew-db';
import type { Grant } from '../../gateway/github-gateway';
import { MACHINE_SETTING_DEFAULTS, liveSettings } from '../../live-settings';
import { autonomyTokens } from '../autonomy-token';

const APP = 'software-development-llc/app';

function setup(o: { epoch?: number | null; owner?: string | null; grant?: Partial<Grant> | null } = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 3, ?)`).run(HIRE, JSON.stringify({ ownerId: o.owner === undefined ? PERSON : o.owner }));
  const asked: [string, number, string][] = [];
  const boards: unknown[][] = [];
  let clock = 1_000;
  let n = 0;
  const tokens = autonomyTokens({
    db,
    epoch: () => (o.epoch === undefined ? 3 : o.epoch),
    grant: async (hireId, epoch, requestedBy) => {
      asked.push([hireId, epoch, requestedBy]);
      n += 1;
      return o.grant === null ? null : { token: `repo-${n}`, login: 'ann', ...o.grant };
    },
    requestBoard: async (...a) => (boards.push(a), { state: 'no-answer' }),
    now: () => clock,
  });
  return { raw, tokens, asked, boards, advance: (ms: number) => (clock += ms) };
}

afterEach(() => liveSettings.clear());

describe('autonomyTokens', () => {
  test('after a restart, with no job of the hire on this machine, a token is asked for under its epoch and for its owner', async () => {
    const { raw, tokens, asked } = setup();
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_job`).get()).toEqual({ n: 0 });
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-1');
    expect(asked).toEqual([[HIRE, 3, PERSON]]);
  });

  test('a board page is an item-list the Hub reads for the owner under the epoch, with no token asked for', async () => {
    const t = setup();
    expect(await t.tokens.board(HIRE, 16)).toEqual({ state: 'no-answer' });
    expect(await t.tokens.board(HIRE, 16, 'c1')).toEqual({ state: 'no-answer' });
    expect(t.boards).toEqual([[HIRE, 3, PERSON, { op: 'item-list', board: 16 }], [HIRE, 3, PERSON, { op: 'item-list', board: 16, after: 'c1' }]]);
    expect(t.asked).toEqual([]);
  });

  test('nothing is asked when the hire is not this machine\'s to run, has no owner, or no repo is named', async () => {
    for (const t of [setup({ epoch: null }), setup({ owner: null })]) {
      expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
      expect(await t.tokens.board(HIRE, 16)).toEqual({ state: 'unavailable' });
      expect([t.asked, t.boards]).toEqual([[], []]);
    }
    const none = setup();
    expect(await none.tokens.repo(HIRE, [])).toBeNull();
    expect(none.asked).toEqual([]);
  });

  test('a repo token is reused for the same repos for a while', async () => {
    const { tokens, asked, advance } = setup();
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-1');
    expect(await tokens.repo(HIRE, [APP.toUpperCase()])).toBe('repo-1');
    advance(MACHINE_SETTING_DEFAULTS['gateway.tokenReuseMs'] as number);
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-2');
    expect(asked).toHaveLength(2);
  });

  test("a repo token is reused for the hire's own tokenReuseMs, over the org's", async () => {
    const setting = (scope: string, value: number) => ({ scope, key: 'gateway.tokenReuseMs', value, defaultValue: 0, updatedBy: 'x', updatedAt: 1 });
    liveSettings.apply({ at: 1, entries: [setting('org', 3_600_000), setting(HIRE, 1000)] as never });
    const short = setup();
    await short.tokens.repo(HIRE, [APP]);
    short.advance(2000);
    expect(await short.tokens.repo(HIRE, [APP])).toBe('repo-2');
    liveSettings.apply({ at: 2, entries: [setting('org', 1000), setting(HIRE, 3_600_000)] as never });
    const long = setup();
    await long.tokens.repo(HIRE, [APP]);
    long.advance(2000);
    expect(await long.tokens.repo(HIRE, [APP])).toBe('repo-1');
  });

  test('a refused repo token is not kept', async () => {
    const t = setup({ grant: null });
    expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
    expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
    expect(t.asked).toHaveLength(2);
  });
});
