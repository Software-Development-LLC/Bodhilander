/** The repos a new hire starts with: those in the Hub's org the owner pushed to most recently, as this machine's gh login sees them. */
import log from 'electron-log';

export const HIRE_REPO_ORG = 'software-development-llc';
export const MAX_HIRE_REPOS = 50;
export const HIRE_REPOS_TIMEOUT_MS = 10_000;
export const HIRE_REPOS_ARGS = ['api', 'user/repos?sort=pushed&per_page=50&affiliation=owner,collaborator,organization_member'];
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/;

export type GhList = (args: string[]) => Promise<{ code: number; stdout: string }>;

/** The org's repos in the order gh gave them, lowercased, distinct and capped; null when the output is not a repo list. */
export function parseHireRepos(stdout: string): string[] | null {
  try {
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) return null;
    const names = rows
      .map((r) => (r as { full_name?: unknown } | null)?.full_name)
      .filter((n): n is string => typeof n === 'string')
      .map((n) => n.toLowerCase())
      .filter((n) => REPO.test(n) && n.startsWith(`${HIRE_REPO_ORG}/`));
    return [...new Set(names)].slice(0, MAX_HIRE_REPOS);
  } catch {
    return null;
  }
}

/** Never rejects: a listing that fails or stalls gives an empty list, and says why in the log. */
export async function listHireRepos(run: GhList, timeoutMs = HIRE_REPOS_TIMEOUT_MS): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const result = await Promise.race([run(HIRE_REPOS_ARGS), timedOut]);
    if (result === 'timeout') {
      log.warn(`[Crew] gh took over ${timeoutMs} ms to list repos; the hire starts with none`);
      return [];
    }
    const repos = result.code === 0 ? parseHireRepos(result.stdout) : null;
    if (!repos) log.warn(`[Crew] gh gave no repo list (exit ${result.code}); the hire starts with none`);
    return repos ?? [];
  } catch (err) {
    log.warn('[Crew] could not run gh to list repos; the hire starts with none', err);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
