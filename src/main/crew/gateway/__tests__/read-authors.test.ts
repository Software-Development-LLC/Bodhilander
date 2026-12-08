import { describe, expect, test } from 'bun:test';
import { authorCheck, checkRunsVerdict, ciRunVerdict, headRunsVerdict, listVerdict, MAX_ITEM_CHECKS, postedCalls, postedVerdict, pullHead, restVerdict, RUN_SLACK, runCalls, statusesVerdict } from '../read-authors';

const R = 'software-development-llc/app';
const item = (author: unknown, repo = R) => ({ author, url: `https://github.com/${repo}/pull/1` });

describe('authorCheck', () => {
  test('a list re-run drops inline and spaced output flags and keeps every filter', () => {
    expect(authorCheck(['pr', 'list', '--json=title,body', '--jq=.[]', '-H', 'feat/x', '-t', '{{.}}', '-R', R], R)).toEqual({
      kind: 'list',
      args: ['pr', 'list', '-H', 'feat/x', '-R', R, '--json', 'author,url'],
      authors: true,
      bots: 'none',
      viaApp: true,
    });
  });

  test('a list asks for text unless every field is a number, state, url or author', () => {
    const list = (args: string[]) => {
      const c = authorCheck(args, R);
      return c.kind === 'list' ? [c.bots, c.viaApp] : c.kind;
    };
    expect(list(['issue', 'list'])).toEqual(['none', true]);
    expect(list(['pr', 'list'])).toEqual(['templated', true]);
    expect(list(['pr', 'list', '--json', 'title,headRefName,labels'])).toEqual(['templated', true]);
    expect(list(['pr', 'list', '--json', 'number,url'])).toEqual(['any', false]);
    expect(list(['issue', 'list', '--json', 'state,author'])).toEqual(['any', false]);
    expect(list(['pr', 'list', '--json', 'title,body'])).toEqual(['none', true]);
    expect(list(['search', 'prs', 'x', '--json', 'number'])).toEqual(['none', false]);
    expect(list(['search', 'commits', 'x'])).toEqual(['none', false]);
    expect(list(['search', 'code', 'x'])).toEqual(['any', false]);
  });

  test('an api re-run drops what reshapes its answer, inline or spaced', () => {
    expect(authorCheck(['api', '--jq=.body', '-H', 'Accept: text/plain', '-i', `repos/${R}/issues/3`, '--template', '{{.}}'], R)).toEqual({ kind: 'rest', calls: [['api', `repos/${R}/issues/3`]] });
  });

  test('a view names its item by number, #number or repo#number, and anything else taints', () => {
    const calls = (sel: string) => authorCheck(['issue', 'view', sel], R);
    for (const sel of ['3', '#3', `${R}#3`]) expect(calls(sel)).toEqual({ kind: 'rest', calls: [['api', `repos/${R}/issues/3`], ['api', '--paginate', `repos/${R}/issues/3/comments`]] });
    for (const sel of ['feat/x', '#', `${R}#`, '3a', 'a b#3', 'x#3#4']) expect([sel, calls(sel).kind]).toEqual([sel, 'taint']);
    expect(authorCheck(['issue', 'view', '3', '4'], R).kind).toBe('taint');
    expect(authorCheck(['issue', 'view', '3'], null).kind).toBe('taint');
  });

  test('a command it does not know taints', () => {
    expect(authorCheck(['gist', 'view', '1'], R).kind).toBe('taint');
    expect(authorCheck(['api', 'graphql'], R).kind).toBe('taint');
  });
});

describe('restVerdict', () => {
  test('people and the Crew App read clean', () => {
    expect(restVerdict(JSON.stringify([{ user: { login: 'alice', type: 'User' } }, { user: { login: 'bodhi-crew[bot]', type: 'Bot' } }]))).toBeNull();
  });

  test("our review bot's reviews and comments read clean, as a person's do", () => {
    const sonar = { login: 'bodhi-sonarqube[bot]', type: 'Bot' };
    expect(restVerdict(JSON.stringify([{ user: { login: 'William-Long-II', type: 'User' }, body: 'Changes requested' }, { user: sonar, body: 'Quality Gate passed', performed_via_github_app: { slug: 'bodhi-sonarqube' } }]))).toBeNull();
    expect(restVerdict(JSON.stringify([{ user: { login: 'app/bodhi-sonarqube', is_bot: true } }]))).toBeNull();
    expect(restVerdict(JSON.stringify([{ user: { login: 'alice', type: 'User' }, performed_via_github_app: { slug: 'bodhi-sonarqube' } }]))).toBeNull();
    expect(restVerdict(JSON.stringify([{ user: { login: 'bodhi-sonarqube-fork[bot]', type: 'Bot' } }]))).toBe('bot');
    expect(restVerdict(JSON.stringify([{ user: { login: 'alice', type: 'User' }, performed_via_github_app: { slug: 'sonarqubecloud' } }]))).toBe('bot');
  });

  test('a workflow run our review bot started is not a run a person or the Crew App started', () => {
    const run = JSON.stringify({ actor: { login: 'bodhi-sonarqube[bot]', type: 'Bot' }, triggering_actor: { login: 'alice', type: 'User' }, head_repository: { full_name: R } });
    expect(ciRunVerdict(run, R)).toBe('bot');
  });

  test('any other bot, at any depth, is named', () => {
    expect(restVerdict(JSON.stringify({ pull: { merged_by: { login: 'mergify[bot]' } } }))).toBe('bot');
    expect(restVerdict(JSON.stringify({ user: { login: 'x', is_bot: true } }))).toBe('bot');
  });

  test('an author GitHub cannot name is not a person; a git author with no login is not a GitHub author', () => {
    expect(restVerdict(JSON.stringify([{ user: null, body: 'x' }]))).toBe('unnamed-author');
    expect(restVerdict(JSON.stringify([{ sha: 'a', author: null, commit: { author: { name: 'A', email: 'a@x' } } }]))).toBe('unlinked-commit');
    expect(restVerdict(JSON.stringify([{ sha: 'a', author: null, commit: {} }, { user: null }]))).toBe('unnamed-author');
    expect(restVerdict(JSON.stringify([{ user: null }, { user: { login: 'renovate[bot]' } }]))).toBe('bot');
    expect(restVerdict(JSON.stringify([{ sha: 'a', author: { login: 'alice', type: 'User' }, commit: { author: { name: 'A', email: 'a@x' } } }]))).toBeNull();
    expect(restVerdict(JSON.stringify({ user: { login: 'alice' }, merged_by: null, closed_by: null }))).toBeNull();
  });

  test("on this repo's own commits, only a commit's missing account is let through", () => {
    const unlinked = { sha: 'a', author: null, committer: null, commit: { author: { name: 'A', email: 'a@x' } } };
    expect(restVerdict(JSON.stringify({ base_commit: unlinked, commits: [unlinked] }), true)).toBeNull();
    expect(restVerdict(JSON.stringify({ name: 'main', commit: unlinked }), true)).toBeNull();
    expect(restVerdict(JSON.stringify([{ sha: 'a', author: null, commit: null }]), true)).toBe('unnamed-author');
    expect(restVerdict(JSON.stringify([{ author: null, commit: { message: 'x' } }]), true)).toBe('unnamed-author');
    expect(restVerdict(JSON.stringify([{ user: null, body: 'x' }]), true)).toBe('unnamed-author');
    expect(restVerdict(JSON.stringify([unlinked, { sha: 'b', author: { login: 'renovate[bot]' }, commit: {} }]), true)).toBe('bot');
  });

  test("only reads of this repo's own refs, or of a pull's commits once its head is checked, treat commits as the repo's own", () => {
    const own = (path: string, ...more: string[]) => (authorCheck(['api', `repos/${R}/${path}`, ...more], R) as { ownCommits?: unknown }).ownCommits ?? null;
    expect(own('compare/main..feat/x')).toEqual({ repo: R });
    expect(own('branches')).toEqual({ repo: R });
    expect(own('commits')).toEqual({ repo: R });
    expect(own('commits?sha=release/v1.2_rc-1&path=src')).toEqual({ repo: R });
    expect(own('pulls/3/commits')).toEqual({ repo: R, pull: ['api', `repos/${R}/pulls/3`] });
    for (const path of ['compare/main...someone:feat', 'compare/main...', 'commits/abcdef1', 'commits/main~0', 'commits/main^0', 'compare/main...feat@{1}', 'commits?sha=main&sha=feat', 'commits?sha=main&sha=abcdef1', 'commits?sha=', 'compare/main...feat x', 'compare/main...refs/pull/5/head', 'commits?sha=Pull/5/head', 'commits?sha=ABCDEF1', 'issues/3', 'git/commits/abcdef1']) expect([path, own(path)]).toEqual([path, null]);
    expect(own('commits', '-F', 'sha=main')).toBeNull();
    expect((authorCheck(['pr', 'view', '3'], R) as { ownCommits?: unknown }).ownCommits).toBeUndefined();
    expect((authorCheck(['pr', 'diff', '3'], R) as { ownCommits?: unknown }).ownCommits).toEqual({ repo: R, pull: ['api', `repos/${R}/pulls/3`] });
  });

  test('a run whose actor or triggering actor GitHub cannot name taints', () => {
    const run = (actor: unknown, triggering: unknown) => JSON.stringify({ actor, triggering_actor: triggering, head_repository: { full_name: R } });
    const alice = { login: 'alice', type: 'User' };
    expect(ciRunVerdict(run(alice, alice), R)).toBeNull();
    expect(ciRunVerdict(run(null, alice), R)).toBe('unnamed-author');
    expect(ciRunVerdict(run(alice, null), R)).toBe('unnamed-author');
  });

  test('an answer that is not one or more JSON values is unreadable', () => {
    for (const out of ['', 'diff --git', '"x"', '[1] x', '[1]]', '[{"a":"]"}', '{"a":1}{']) expect([out, restVerdict(out)]).toEqual([out, 'unreadable']);
  });
});

describe('listVerdict', () => {
  const check = { authors: true, bots: 'none' } as const;

  test('every item must be in the repos read', () => {
    expect(listVerdict(JSON.stringify([item({ login: 'alice' })]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'alice' }), item({ login: 'alice' }, 'cli/cli')]), [R], check)).toBe('outside-item');
    expect(listVerdict(JSON.stringify([{ author: { login: 'alice' }, url: `https://api.github.com/repos/${R}/issues/1` }]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([{ author: { login: 'alice' } }]), [R], check)).toBe('outside-item');
  });

  test('a bot author is named unless its fields are harmless; a missing author is never a person', () => {
    expect(listVerdict(JSON.stringify([item({ login: 'app/renovate', is_bot: true })]), [R], check)).toBe('bot');
    expect(listVerdict(JSON.stringify([item({ login: 'app/renovate', is_bot: true })]), [R], { authors: true, bots: 'any' })).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'app/renovate', is_bot: true })]), [R], { authors: true, bots: 'templated' })).toBe('bot');
    expect(listVerdict(JSON.stringify([item({ login: 'App/Dependabot', is_bot: true })]), [R], { authors: true, bots: 'templated' })).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'app/dependabot', is_bot: true })]), [R], check)).toBe('bot');
    expect(listVerdict(JSON.stringify([item(null)]), [R], check)).toBe('unnamed-author');
    expect(listVerdict(JSON.stringify([item({ id: 1 })]), [R], check)).toBe('unnamed-author');
    expect(listVerdict(JSON.stringify([item(null)]), [R], { authors: true, bots: 'any' })).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'app/bodhi-crew', is_bot: true })]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'app/bodhi-sonarqube', is_bot: true })]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'bodhi-sonarqube[bot]', type: 'Bot' })]), [R], { authors: true, bots: 'none' })).toBeNull();
  });

  test('an answer that is not a JSON array is unreadable', () => {
    for (const out of ['', '{}', 'x']) expect(listVerdict(out, [R], check)).toBe('unreadable');
  });
});

describe('postedCalls', () => {
  test("asks for each item but Dependabot's, by its issue number, in either url form", () => {
    const items = [item({ login: 'alice' }), { author: { login: 'bob' }, url: `https://api.github.com/repos/${R}/issues/4` }, { author: { login: 'app/dependabot' }, url: `https://github.com/${R}/pull/9` }];
    expect(postedCalls(JSON.stringify(items))).toEqual([['api', `repos/${R}/issues/1`], ['api', `repos/${R}/issues/4`]]);
  });

  test('more than 30 items, or one that is not an issue or pull, cannot be asked', () => {
    expect(postedCalls(JSON.stringify(Array.from({ length: 31 }, () => item({ login: 'alice' }))))).toBe('too-many-items');
    expect(postedCalls(JSON.stringify(Array.from({ length: 30 }, () => item({ login: 'alice' }))))).toHaveLength(30);
    expect(postedCalls(JSON.stringify([{ author: { login: 'alice' }, url: `https://github.com/${R}/commit/abc` }]))).toBe('unchecked-item');
  });
});

describe('postedVerdict', () => {
  test('only one JSON object, posted by no app or by the Crew App, reads clean', () => {
    expect(postedVerdict(JSON.stringify({ user: { login: 'alice' }, performed_via_github_app: null }))).toBeNull();
    expect(postedVerdict(JSON.stringify({ performed_via_github_app: { slug: 'bodhi-crew' } }))).toBeNull();
    expect(postedVerdict(JSON.stringify({ performed_via_github_app: { slug: 'bodhi-sonarqube' } }))).toBeNull();
    expect(postedVerdict(JSON.stringify({ performed_via_github_app: { slug: 'jira-sync' } }))).toBe('via-app');
    for (const out of ['', 'x', '[]', '{}{}', 'null']) expect([out, postedVerdict(out)]).toEqual([out, 'unreadable']);
  });
});

describe('pull and check reads', () => {
  const SHA = 'a'.repeat(40);
  const alice = { login: 'alice', type: 'User' };
  const pull = (over: Record<string, unknown> = {}) => JSON.stringify({ user: alice, head: { sha: SHA, repo: { full_name: 'Software-Development-LLC/App' } }, ...over });

  test('pullHead gives the head sha only for a 40-hex head a person pushed to this repo', () => {
    expect(pullHead(pull(), R)).toEqual({ sha: SHA });
    expect(pullHead(pull({ user: { login: 'bodhi-sonarqube[bot]', type: 'Bot' } }), R)).toEqual({ why: 'bot' });
    expect(pullHead(pull({ head: { sha: 'A'.repeat(40), repo: { full_name: R } } }), R)).toEqual({ why: 'unreadable' });
    expect(pullHead(pull({ head: { sha: SHA.slice(1), repo: { full_name: R } } }), R)).toEqual({ why: 'unreadable' });
    expect(pullHead(pull({ head: null }), R)).toEqual({ why: 'unreadable' });
    expect(pullHead('not json', R)).toEqual({ why: 'unreadable' });
    expect(pullHead(pull() + pull(), R)).toEqual({ why: 'unreadable' });
    expect(pullHead(pull({ user: null }), R)).toEqual({ why: 'unnamed-author' });
    expect(pullHead(pull({ user: { login: 'renovate[bot]', type: 'Bot' } }), R)).toEqual({ why: 'bot' });
    expect(pullHead(pull({ user: { login: 'bodhi-crew[bot]', type: 'Bot' } }), R)).toEqual({ sha: SHA });
    expect(pullHead(pull({ head: { sha: SHA, repo: null } }), R)).toEqual({ why: 'outside-run' });
    expect(pullHead(pull({ head: { sha: SHA, repo: { full_name: 'someone/app' } } }), R)).toEqual({ why: 'outside-run' });
  });

  test('checkRunsVerdict trusts only Actions and the Crew App, on every page', () => {
    const page = (...apps: unknown[]) => JSON.stringify({ check_runs: apps.map((app) => ({ app })) });
    expect(checkRunsVerdict(page({ slug: 'github-actions' }, { slug: 'bodhi-crew' }))).toBeNull();
    expect(checkRunsVerdict(page())).toBeNull();
    expect(checkRunsVerdict(page({ slug: 'github-actions' }) + page())).toBeNull();
    expect(checkRunsVerdict(page(null))).toBe('check-app');
    expect(checkRunsVerdict(page({}))).toBe('check-app');
    expect(checkRunsVerdict(page({ slug: 'github-actions' }) + page({ slug: 'sonarqube' }))).toBe('check-app');
    expect(checkRunsVerdict(JSON.stringify({ total_count: 0 }))).toBe('unreadable');
    expect(checkRunsVerdict('[]')).toBe('unreadable');
    expect(checkRunsVerdict('')).toBe('unreadable');
  });

  test('statusesVerdict reads clean only when every page is empty', () => {
    expect(statusesVerdict('[]')).toBeNull();
    expect(statusesVerdict('[][]')).toBeNull();
    expect(statusesVerdict('[]\n[{"state":"success"}]')).toBe('commit-status');
    expect(statusesVerdict('{}')).toBe('unreadable');
    expect(statusesVerdict('')).toBe('unreadable');
  });

  test('runCalls reads each run by its integer id, up to the cap and its slack', () => {
    expect(runCalls(JSON.stringify([{ databaseId: 11 }, { databaseId: 12 }]), R)).toEqual([['api', `repos/${R}/actions/runs/11`], ['api', `repos/${R}/actions/runs/12`]]);
    expect(runCalls('[]', R)).toEqual([]);
    expect(runCalls(JSON.stringify([{ databaseId: 1.5 }]), R)).toBe('unreadable');
    expect(runCalls(JSON.stringify([{ databaseId: '12' }]), R)).toBe('unreadable');
    expect(runCalls(JSON.stringify([null]), R)).toBe('unreadable');
    expect(runCalls('{}', R)).toBe('unreadable');
    expect(runCalls('nope', R)).toBe('unreadable');
    const ids = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ databaseId: i })));
    expect(runCalls(ids(MAX_ITEM_CHECKS + RUN_SLACK), R)).toHaveLength(MAX_ITEM_CHECKS + RUN_SLACK);
    expect(runCalls(ids(MAX_ITEM_CHECKS + RUN_SLACK + 1), R)).toBe('too-many-items');
  });

  test('headRunsVerdict judges every run on every page as ciRunVerdict judges one', () => {
    const run = (actor: unknown, triggering: unknown = actor, head = R) => ({ actor, triggering_actor: triggering, head_repository: { full_name: head } });
    const page = (...runs: unknown[]) => JSON.stringify({ workflow_runs: runs });
    expect(headRunsVerdict(page(run(alice)) + page(), R)).toBeNull();
    expect(headRunsVerdict(page(run(alice), run(alice, { login: 'renovate[bot]', type: 'Bot' })), R)).toBe('bot');
    expect(headRunsVerdict(page(run(alice)) + page(run(null)), R)).toBe('unnamed-author');
    expect(headRunsVerdict(page(run(alice, alice, 'someone/app')), R)).toBe('outside-run');
    expect(headRunsVerdict(page(null), R)).toBe('unreadable');
    expect(headRunsVerdict(page([run(alice)]), R)).toBe('unreadable');
    expect(headRunsVerdict('{}', R)).toBe('unreadable');
    expect(headRunsVerdict(JSON.stringify({ workflow_runs: {} }), R)).toBe('unreadable');
    for (const one of [run(alice), run(null), run(alice, alice, 'someone/app')]) expect(ciRunVerdict(JSON.stringify(one), R)).toBe(headRunsVerdict(page(one), R));
  });
});
