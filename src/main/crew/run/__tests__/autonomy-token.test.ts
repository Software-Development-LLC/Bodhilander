import { describe, expect, test } from 'bun:test';
import { HIRE, PERSON, crewDb } from '../../__tests__/crew-db';
import { TOKEN_REUSE_MS, type Grant } from '../../gateway/github-gateway';
import { autonomyTokens } from '../autonomy-token';

const APP = 'software-development-llc/app';

function setup(o: { epoch?: number | null; owner?: string | null; grant?: Partial<Grant> | null } = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 3, ?)`).run(HIRE, JSON.stringify({ ownerId: o.owner === undefined ? PERSON : o.owner }));
  const asked: [string, number, string, string[]][] = [];
  let clock = 1_000;
  let n = 0;
  const tokens = autonomyTokens({
    db,
    epoch: () => (o.epoch === undefined ? 3 : o.epoch),
    grant: async (hireId, epoch, requestedBy, repos) => {
      asked.push([hireId, epoch, requestedBy, repos]);
      n += 1;
      return o.grant === null ? null : { token: `repo-${n}`, repos, access: 'read', boardsToken: `boards-${n}`, ...o.grant };
    },
    now: () => clock,
  });
  return { raw, tokens, asked, advance: (ms: number) => (clock += ms) };
}

describe('autonomyTokens', () => {
  test('after a restart, with no job of the hire on this machine, a token is asked for under its epoch and for its owner', async () => {
    const { raw, tokens, asked } = setup();
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_job`).get()).toEqual({ n: 0 });
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-1');
    expect(asked).toEqual([[HIRE, 3, PERSON, [APP]]]);
  });

  test("boards is the grant's boards token, never its repo token", async () => {
    expect(await setup().tokens.boards(HIRE, [APP])).toBe('boards-1');
    expect(await setup({ grant: { boardsToken: undefined } }).tokens.boards(HIRE, [APP])).toBeNull();
    expect(await setup({ grant: null }).tokens.boards(HIRE, [APP])).toBeNull();
  });

  test('nothing is asked when the hire is not this machine\'s to run, has no owner, or no repo is named', async () => {
    for (const t of [setup({ epoch: null }), setup({ owner: null })]) {
      expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
      expect(await t.tokens.boards(HIRE, [APP])).toBeNull();
      expect(t.asked).toEqual([]);
    }
    const none = setup();
    expect(await none.tokens.repo(HIRE, [])).toBeNull();
    expect(none.asked).toEqual([]);
  });

  test('a repo token is reused for the same repos for a while; a boards token is asked for each time', async () => {
    const { tokens, asked, advance } = setup();
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-1');
    expect(await tokens.repo(HIRE, [APP.toUpperCase()])).toBe('repo-1');
    advance(TOKEN_REUSE_MS);
    expect(await tokens.repo(HIRE, [APP])).toBe('repo-2');
    expect(await tokens.boards(HIRE, [APP])).toBe('boards-3');
    expect(await tokens.boards(HIRE, [APP])).toBe('boards-4');
    expect(asked).toHaveLength(4);
  });

  test('a refused repo token is not kept', async () => {
    const t = setup({ grant: null });
    expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
    expect(await t.tokens.repo(HIRE, [APP])).toBeNull();
    expect(t.asked).toHaveLength(2);
  });
});
