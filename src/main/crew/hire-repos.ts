/** The repos Hire offers: what this machine's own gh login can see in the Hub's org. The Hub still checks each one. */
import log from 'electron-log';
import type { CrewHireRepos } from '../../shared/types';
import { REPO } from './hire';

export const HIRE_REPO_ORG = 'Software-Development-LLC';
export const HIRE_REPOS_CACHE_MS = 10 * 60_000;
export const HIRE_REPOS_ARGS = ['repo', 'list', HIRE_REPO_ORG, '--limit', '1000', '--no-archived', '--json', 'nameWithOwner'];

export type GhList = (args: string[]) => Promise<{ code: number; stdout: string }>;

function parseRepos(stdout: string): string[] | null {
  try {
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) return null;
    const names = rows.map((r) => (r as { nameWithOwner?: unknown } | null)?.nameWithOwner).filter((n): n is string => typeof n === 'string' && REPO.test(n));
    return [...new Set(names)].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  } catch {
    return null;
  }
}

/** Only a list is cached, so signing in to gh shows repos on the next open. */
export function hireRepoLister(run: GhList, now: () => number = Date.now): () => Promise<CrewHireRepos> {
  let cached: { at: number; repos: string[] } | null = null;
  let pending: Promise<CrewHireRepos> | null = null;
  const read = async (): Promise<CrewHireRepos> => {
    const result = await run(HIRE_REPOS_ARGS).catch(() => null);
    const repos = result?.code === 0 ? parseRepos(result.stdout) : null;
    if (!repos) {
      log.warn(`[Crew] gh gave no repo list for Hire (exit ${result?.code ?? 'none'}); repos are typed instead`);
      return { ok: false };
    }
    cached = { at: now(), repos };
    return { ok: true, repos };
  };
  return () => {
    if (cached && now() - cached.at < HIRE_REPOS_CACHE_MS) return Promise.resolve({ ok: true, repos: cached.repos });
    pending ??= read().finally(() => {
      pending = null;
    });
    return pending;
  };
}
