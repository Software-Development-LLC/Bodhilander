import { describe, expect, test } from 'bun:test';
import { HIRE_REPO_ORG, HIRE_REPOS_ARGS, HIRE_REPOS_CACHE_MS, hireRepoLister, type GhList } from '../hire-repos';

const listed = (names: unknown[]) => JSON.stringify(names.map((n) => ({ nameWithOwner: n })));

function gh(answers: Array<{ code: number; stdout: string } | Error>): GhList & { calls: string[][] } {
  const calls: string[][] = [];
  const run = (async (args: string[]) => {
    calls.push(args);
    const next = answers.shift() ?? { code: 0, stdout: '[]' };
    if (next instanceof Error) throw next;
    return next;
  }) as GhList & { calls: string[][] };
  run.calls = calls;
  return run;
}

describe('the repos Hire offers', () => {
  test("are the org's unarchived repos this gh login can see, sorted, deduplicated and well formed", async () => {
    const run = gh([{ code: 0, stdout: listed(['Org/web', 'Org/api', 'Org/api', 'not a repo', 42, 'Org/App']) }]);
    expect(await hireRepoLister(run)()).toEqual({ ok: true, repos: ['Org/api', 'Org/App', 'Org/web'] });
    expect(run.calls).toEqual([HIRE_REPOS_ARGS]);
    expect(HIRE_REPOS_ARGS.slice(0, 3)).toEqual(['repo', 'list', HIRE_REPO_ORG]);
    expect(HIRE_REPOS_ARGS).toContain('--no-archived');
  });

  test('a list is reused for ten minutes, then read again', async () => {
    let now = 1_000;
    const run = gh([{ code: 0, stdout: listed(['Org/a']) }, { code: 0, stdout: listed(['Org/b']) }]);
    const list = hireRepoLister(run, () => now);
    expect(await list()).toEqual({ ok: true, repos: ['Org/a'] });
    now += HIRE_REPOS_CACHE_MS - 1;
    expect(await list()).toEqual({ ok: true, repos: ['Org/a'] });
    expect(run.calls).toHaveLength(1);
    now += 1;
    expect(await list()).toEqual({ ok: true, repos: ['Org/b'] });
    expect(run.calls).toHaveLength(2);
  });

  test('gh missing, signed out or talking nonsense gives no list, and that is not cached', async () => {
    const run = gh([new Error('spawn gh ENOENT'), { code: 4, stdout: '' }, { code: 0, stdout: 'not json' }, { code: 0, stdout: '{}' }, { code: 0, stdout: listed(['Org/a']) }]);
    const list = hireRepoLister(run, () => 0);
    for (let i = 0; i < 4; i++) expect(await list()).toEqual({ ok: false });
    expect(await list()).toEqual({ ok: true, repos: ['Org/a'] });
  });

  test('two opens at once share one gh run', async () => {
    let finish: (v: { code: number; stdout: string }) => void = () => {};
    const calls: string[][] = [];
    const list = hireRepoLister((args) => (calls.push(args), new Promise((r) => (finish = r))), () => 0);
    const both = Promise.all([list(), list()]);
    finish({ code: 0, stdout: listed(['Org/a']) });
    expect(await both).toEqual([{ ok: true, repos: ['Org/a'] }, { ok: true, repos: ['Org/a'] }]);
    expect(calls).toHaveLength(1);
  });
});
