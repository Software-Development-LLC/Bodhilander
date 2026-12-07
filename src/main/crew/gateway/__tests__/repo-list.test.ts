import { describe, expect, mock, test } from 'bun:test';
import type { GatewayRun } from '../github-gateway';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } }));
const { GithubGateway, REPO_LIST_WAIT_MS, TOKEN_WAIT_MS } = await import('../github-gateway');
const { listPlan } = await import('../repo-list');
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { isTainted } from '../../taint';

const ORG = 'software-development-llc';
const NAMES = Array.from({ length: 45 }, (_, i) => `Software-Development-LLC/repo-${String(i).padStart(2, '0')}`);

function setup(o: { lists?: boolean; answer?: 'page' | 'refused' | 'none' | 'unsent' | 'throws'; repos?: string[]; waitMs?: number } = {}) {
  const { db } = crewDb();
  const asked: [string, string, string][] = [];
  const ran: string[][] = [];
  let n = 0;
  const gw: InstanceType<typeof GithubGateway> = new GithubGateway({
    db,
    requestToken: () => false,
    run: async (args) => (ran.push(args), { code: 0, stdout: '', stderr: '' }),
    newId: () => uuid(100 + n++),
    listWaitMs: 'waitMs' in o ? o.waitMs : 20,
    listsRepos: () => o.lists ?? true,
    requestRepos: (jobId, id, requestedBy) => {
      asked.push([jobId, id, requestedBy]);
      const answer = o.answer ?? 'page';
      if (answer === 'unsent') return false;
      if (answer === 'throws') throw new Error('socket closing');
      if (answer === 'page') setTimeout(() => gw.onReposPage({ type: 'repos_page', id, hireId: HIRE, repos: o.repos ?? NAMES }), 0);
      if (answer === 'refused') setTimeout(() => gw.onRefused(id, "the owner can't read GitHub right now", 'scope'), 0);
      return true;
    },
  });
  const run = (over: Partial<GatewayRun> = {}): GatewayRun => ({ jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', requestedBy: PERSON, repos: [], products: ['all'], token: 'a'.repeat(64), ...over });
  const gh = (args: string[], r = run()) => gw.handle(r, { token: 'a'.repeat(64), args });
  return { db, gw, asked, ran, run, gh };
}

describe('listPlan', () => {
  test('repo list takes the org, --limit and --json; anything else is refused', () => {
    expect(listPlan(['repo', 'list'])).toEqual({ kind: 'cli', limit: 30, json: null });
    expect(listPlan(['repo', 'list', ORG, '-L', '5'])).toEqual({ kind: 'cli', limit: 5, json: null });
    expect(listPlan(['repo', 'list', '--limit=1000', '--json', 'name,nameWithOwner'])).toEqual({ kind: 'cli', limit: 1000, json: ['name', 'nameWithOwner'] });
    for (const argv of [['repo', 'list', 'someone'], ['repo', 'list', '--limit', 'x'], ['repo', 'list', '--json', 'description'], ['repo', 'list', '--visibility', 'public'], ['repo', 'list', '-q', '.[]'], ['repo', 'list', ORG, ORG]]) {
      expect([argv, listPlan(argv)?.kind]).toEqual([argv, 'refused']);
    }
  });

  test('the org and user listings follow GitHub paging, and only GET', () => {
    expect(listPlan(['api', `orgs/${ORG}/repos`])).toEqual({ kind: 'api', perPage: 30, page: 1, paginate: false });
    expect(listPlan(['api', '/user/repos?per_page=500&page=2'])).toEqual({ kind: 'api', perPage: 100, page: 2, paginate: false });
    expect(listPlan(['api', '--paginate', 'user/repos', '-X', 'GET'])).toEqual({ kind: 'api', perPage: 30, page: 1, paginate: true });
    for (const argv of [['api', 'orgs/other/repos'], ['api', 'user/repos', '-X', 'POST'], ['api', 'user/repos', '--jq', '.[].full_name'], ['api', 'user/repos?type=all']]) {
      expect([argv, listPlan(argv)?.kind]).toEqual([argv, 'refused']);
    }
    expect(listPlan(['api', `repos/${ORG}/app/issues`])).toBeNull();
    expect(listPlan(['issue', 'list'])).toBeNull();
  });
});

describe('the gateway answers a listing from the Hub', () => {
  test('gh repo list prints one owner/name per line, 30 by default, with no token, no GitHub call and no taint', async () => {
    const t = setup();
    const out = await t.gh(['repo', 'list']);
    expect(out).toEqual({ code: 0, stdout: NAMES.slice(0, 30).map((r) => `${r}\n`).join(''), stderr: '' });
    expect((await t.gh(['repo', 'list', '-L', '1000'])).stdout.trim().split('\n')).toEqual(NAMES);
    expect(t.asked.map(([jobId, , by]) => [jobId, by])).toEqual([[uuid(1), PERSON], [uuid(1), PERSON]]);
    expect(t.ran).toEqual([]);
    expect(isTainted(t.db, HIRE, 'chat:owner')).toBe(false);
  });

  test('a hire with explicit repos gets only what the Hub lists for it', async () => {
    const t = setup({ repos: [`${ORG}/app`] });
    expect((await t.gh(['repo', 'list'], t.run({ products: [], repos: [`${ORG}/app`] }))).stdout).toBe(`${ORG}/app\n`);
  });

  test('gh api pages the list as GitHub does, and --paginate gives all of it', async () => {
    const t = setup();
    const page = JSON.parse((await t.gh(['api', `orgs/${ORG}/repos?per_page=10&page=2`])).stdout) as { full_name: string; name: string; owner: { login: string } }[];
    expect(page.map((r) => r.full_name)).toEqual(NAMES.slice(10, 20));
    expect(page[0]).toEqual({ name: 'repo-10', full_name: NAMES[10], owner: { login: 'Software-Development-LLC' } });
    expect(JSON.parse((await t.gh(['api', 'user/repos', '--paginate'])).stdout)).toHaveLength(45);
    expect(JSON.parse((await t.gh(['api', 'user/repos?page=3'])).stdout)).toEqual([]);
  });

  test('--json carries only the fields asked for', async () => {
    const t = setup({ repos: [`${ORG}/app`] });
    expect(JSON.parse((await t.gh(['repo', 'list', '--json', 'nameWithOwner,url'])).stdout)).toEqual([{ nameWithOwner: `${ORG}/app`, url: `https://github.com/${ORG}/app` }]);
  });

  test('an empty list is an answer, and a malformed, repeated or other-owner name is dropped', async () => {
    expect(await setup({ repos: [] }).gh(['repo', 'list'])).toEqual({ code: 0, stdout: '', stderr: '' });
    const t = setup({ repos: [`${ORG}/app`, `${ORG}/APP`, 'not a repo', `${ORG}/..`, 'evil\n/x', 'torvalds/linux'] });
    expect((await t.gh(['repo', 'list'])).stdout).toBe(`${ORG}/app\n`);
  });

  test("the Hub's refusal is said, and no answer in time is said plainly", async () => {
    expect(await setup({ answer: 'refused' }).gh(['repo', 'list'])).toEqual({ code: 1, stdout: '', stderr: "the owner can't read GitHub right now\n" });
    expect(await setup({ answer: 'none' }).gh(['repo', 'list'])).toEqual({ code: 1, stdout: '', stderr: 'No answer from Crew Hub; try again.\n' });
    expect(await setup({ answer: 'unsent' }).gh(['repo', 'list'])).toEqual({ code: 1, stdout: '', stderr: 'No answer from Crew Hub; try again.\n' });
    const thrown = setup({ answer: 'throws', waitMs: 60_000 });
    expect(await thrown.gh(['repo', 'list'])).toEqual({ code: 1, stdout: '', stderr: 'No answer from Crew Hub; try again.\n' });
  });

  test('a Hub without repo-list is sent nothing, and the hire is told to name the repo', async () => {
    const t = setup({ lists: false });
    expect(await t.gh(['repo', 'list'])).toEqual({ code: 1, stdout: '', stderr: 'Name the repo.\n' });
    expect(await t.gh(['api', 'user/repos'], t.run({ products: [], repos: [`${ORG}/app`, `${ORG}/api`] }))).toEqual({ code: 1, stdout: '', stderr: `Name the repo: one of ${ORG}/app, ${ORG}/api.\n` });
    expect(t.asked).toEqual([]);
  });

  test('a refused shape and another org are answered here, never asked of the Hub', async () => {
    const t = setup();
    expect((await t.gh(['repo', 'list', 'torvalds'])).stderr).toBe(`Only ${ORG} repos are listed.\n`);
    expect((await t.gh(['api', 'orgs/other/repos'])).stderr).toBe(`Only ${ORG} repos are listed.\n`);
    expect((await t.gh(['api', 'user/repos', '-q', '.[].full_name'])).code).toBe(1);
    expect(t.asked).toEqual([]);
  });

  test('listings asked at once share one request', async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.gh(['repo', 'list']), t.gh(['api', 'user/repos'])]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(t.asked).toHaveLength(1);
    await t.gh(['repo', 'list']);
    expect(t.asked).toHaveLength(2);
  });

  test('the listing wait outlasts a token wait, and is what a listing waits by default', async () => {
    expect(REPO_LIST_WAIT_MS).toBeGreaterThan(TOKEN_WAIT_MS);
    const real = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => (delays.push(ms ?? 0), real(fn, 0))) as typeof setTimeout;
    try {
      await setup({ waitMs: undefined, answer: 'none' }).gh(['repo', 'list']);
    } finally {
      globalThis.setTimeout = real;
    }
    expect(delays).toContain(REPO_LIST_WAIT_MS);
  });
});
