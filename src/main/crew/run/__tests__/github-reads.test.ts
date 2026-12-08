import { describe, expect, test } from 'bun:test';
import { githubReads, type GithubFetch } from '../github-reads';

type Answer = { status?: number; body: unknown };

function fake(answers: Record<string, Answer | Answer[]>) {
  const seen: { url: string; method: string; auth: string; body?: string }[] = [];
  const fetchImpl: GithubFetch = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
    const key = url.replace('https://api.github.com/', '');
    const entry = answers[key];
    const a = Array.isArray(entry) ? entry.shift() : entry;
    if (!a) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body };
  };
  return { reads: githubReads(fetchImpl), seen };
}

const item = (number: number, createdAt: string, o: { state?: string; owner?: string; name?: string } = {}) => ({
  content: { number, state: o.state ?? 'OPEN', createdAt, repository: { name: o.name ?? 'App', owner: { login: o.owner ?? 'Software-Development-LLC' } } },
});

describe('githubReads', () => {
  test('a PR: its state, author, head and every page of reviews', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, state: 'COMMENTED', user: { login: 'a' }, submitted_at: null }));
    const { reads, seen } = fake({
      'repos/software-development-llc/app/pulls/4': { body: { state: 'closed', merged: true, user: { login: 'crew[bot]' }, head: { sha: 'abc' } } },
      'repos/software-development-llc/app/pulls/4/reviews?per_page=100&page=1': { body: page1 },
      'repos/software-development-llc/app/pulls/4/reviews?per_page=100&page=2': { body: [{ id: 101, state: 'APPROVED', user: { login: 'b' }, submitted_at: '2026-12-01T00:00:00Z', author_association: 'MEMBER' }, { junk: true }] },
    });
    const pr = await reads.pr('tok', 'software-development-llc/app', 4);
    expect(pr).toMatchObject({ closed: true, merged: true, author: 'crew[bot]', headSha: 'abc' });
    expect(pr.reviews).toHaveLength(101);
    expect(pr.reviews.at(-1)).toEqual({ id: 101, state: 'APPROVED', login: 'b', submittedAt: '2026-12-01T00:00:00Z', association: 'MEMBER' });
    expect(seen.every((s) => s.auth === 'Bearer tok' && s.method === 'GET')).toBe(true);
  });

  test('a GitHub error is thrown, never read as an empty answer', async () => {
    const { reads } = fake({ 'repos/software-development-llc/app/pulls/4': { status: 403, body: {} } });
    await expect(reads.pr('tok', 'app', 4)).rejects.toThrow('GitHub answered 403');
  });

  test('checks are green only when every run completed without failing', async () => {
    const path = 'repos/software-development-llc/app/commits/abc/check-runs?per_page=100&page=1';
    const runs = (...r: { status: string; conclusion: string | null }[]) => ({ body: { check_runs: r } });
    const { reads } = fake({
      'repos/software-development-llc/app/commits/abc/status': { body: { state: 'pending', total_count: 0 } },
      [path]: [
        runs({ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }),
        runs({ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }),
        runs({ status: 'completed', conclusion: 'failure' }),
        runs(),
      ],
    });
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(true);
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(false);
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(false);
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(false);
  });

  test('commit statuses count too: a status-only commit is green when they pass, and a failing status is not', async () => {
    const commit = 'repos/software-development-llc/app/commits/abc';
    const { reads } = fake({
      [`${commit}/check-runs?per_page=100&page=1`]: [{ body: { check_runs: [] } }, { body: { check_runs: [{ status: 'completed', conclusion: 'success' }] } }],
      [`${commit}/status`]: [{ body: { state: 'success', total_count: 2 } }, { body: { state: 'failure', total_count: 1 } }],
    });
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(true);
    expect(await reads.checksGreen('tok', 'app', 'abc')).toBe(false);
  });

  test("a board's open org issues, oldest first, across pages", async () => {
    const { reads, seen } = fake({
      graphql: [
        { body: { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [item(2, '2026-02-01'), item(3, '2026-01-01', { state: 'CLOSED' }), { content: null }] } } } } } },
        { body: { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [item(1, '2026-01-15'), item(9, '2026-01-01', { owner: 'someone-else' })] } } } } } },
      ],
    });
    expect(await reads.boardIssues('tok', 16)).toEqual({
      issues: [
        { repo: 'software-development-llc/app', number: 1 },
        { repo: 'software-development-llc/app', number: 2 },
      ],
      redacted: 0,
    });
    expect(seen.map((s) => JSON.parse(s.body ?? '{}').variables)).toEqual([
      { o: 'software-development-llc', n: 16, after: null },
      { o: 'software-development-llc', n: 16, after: 'c1' },
    ]);
  });

  test('items in repos the boards token cannot read come back redacted: counted, never guessed at', async () => {
    const redactedItem = { type: 'REDACTED', content: null };
    const { reads } = fake({
      graphql: { body: { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ type: 'ISSUE', ...item(4, '2026-01-01', { name: 'Private-Api' }) }, redactedItem, redactedItem, { type: 'DRAFT_ISSUE', content: {} }] } } } } } },
    });
    expect(await reads.boardIssues('tok', 16)).toEqual({ issues: [{ repo: 'software-development-llc/private-api', number: 4 }], redacted: 2 });
  });

  test('a board GraphQL error or a missing board throws', async () => {
    const errored = fake({ graphql: { body: { errors: [{ message: 'no access' }], data: null } } });
    await expect(errored.reads.boardIssues('tok', 16)).rejects.toThrow('board 16 could not be read');
    const missing = fake({ graphql: { body: { data: { organization: { projectV2: null } } } } });
    await expect(missing.reads.boardIssues('tok', 16)).rejects.toThrow('board 16 could not be read');
  });

  test("an issue's field values by name", async () => {
    const { reads } = fake({
      'repos/software-development-llc/app/issues/5/issue-field-values': {
        body: [{ issue_field_name: 'Build By', single_select_option: { name: 'Bot' } }, { issue_field_name: 'Effort', single_select_option: null }],
      },
    });
    expect(await reads.issueFields('tok', 'app', 5)).toEqual([
      { name: 'Build By', option: 'Bot' },
      { name: 'Effort', option: null },
    ]);
  });
});
