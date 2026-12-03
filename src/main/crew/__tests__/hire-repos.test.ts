import { describe, expect, mock, test } from 'bun:test';

const warned: unknown[][] = [];
mock.module('electron-log', () => ({ default: { warn: (...a: unknown[]) => void warned.push(a), info: () => {}, error: () => {} } }));

const { HIRE_REPOS_ARGS, MAX_HIRE_REPOS, listHireRepos, parseHireRepos } = await import('../hire-repos');

const row = (full_name: string) => ({ full_name });
const ok = (rows: unknown) => async () => ({ code: 0, stdout: JSON.stringify(rows) });

describe('the repos a new hire starts with', () => {
  test('asks gh once for the most recently pushed repos', async () => {
    const asked: string[][] = [];
    await listHireRepos(async (args) => (asked.push(args), { code: 0, stdout: '[]' }));
    expect(asked).toEqual([['api', 'user/repos?sort=pushed&per_page=50&affiliation=owner,collaborator,organization_member']]);
    expect(HIRE_REPOS_ARGS).not.toContain('repo');
  });

  test('keeps the push order, lowercased and distinct, and only repos in the org', async () => {
    const rows = [row('Software-Development-LLC/Bodhilander'), row('someone/fork'), row('software-development-llc/bodhilander'), row('software-development-llc/bodhi-code'), { name: 'x' }];
    expect(await listHireRepos(ok(rows))).toEqual(['software-development-llc/bodhilander', 'software-development-llc/bodhi-code']);
  });

  test('a list over 50 is cut to the 50 pushed most recently', () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(`software-development-llc/r${i}`));
    const repos = parseHireRepos(JSON.stringify(rows))!;
    expect(MAX_HIRE_REPOS).toBe(50);
    expect(repos).toHaveLength(50);
    expect(repos[49]).toBe('software-development-llc/r49');
  });

  test('a failed, unreadable, thrown or stalled listing gives no repos and says why in the log', async () => {
    for (const run of [
      async () => ({ code: 1, stdout: '' }),
      async () => ({ code: 0, stdout: 'not json' }),
      async () => ({ code: 0, stdout: '{"message":"Bad credentials"}' }),
      async () => Promise.reject(new Error('ENOENT')),
      () => new Promise<never>(() => {}),
    ]) {
      warned.length = 0;
      expect(await listHireRepos(run as never, 5)).toEqual([]);
      expect(warned).toHaveLength(1);
    }
  });
});
