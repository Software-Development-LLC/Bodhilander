/**
 * Tokens for what the machine does on a hire's behalf between runs: following its build PRs and
 * reading its boards. Asked for under the hire's epoch while it is at home here, so no job is needed.
 */
import type Database from 'better-sqlite3';
import { TOKEN_REUSE_MS, type Grant } from '../gateway/github-gateway';
import { ownerPersonId } from '../schedule/scheduler';

export interface AutonomyTokens {
  repo(hireId: string, repos: string[]): Promise<string | null>;
  /** The org boards token the Hub mints beside a repo token; repo tokens carry no project access. */
  boards(hireId: string, repos: string[]): Promise<string | null>;
}

export interface AutonomyTokenDeps {
  db: Database.Database;
  /** The epoch to ask under, or null when the hire is not this machine's to run now. */
  epoch(hireId: string): number | null;
  grant(hireId: string, epoch: number, requestedBy: string, repos: string[]): Promise<Grant | null>;
  now?(): number;
}

export function autonomyTokens(deps: AutonomyTokenDeps): AutonomyTokens {
  const now = deps.now ?? Date.now;
  const kept = new Map<string, { token: string; at: number }>();
  const ask = (hireId: string, repos: string[]): { epoch: number; requestedBy: string } | null => {
    if (repos.length === 0) return null;
    const epoch = deps.epoch(hireId);
    const requestedBy = ownerPersonId(deps.db, hireId);
    return epoch === null || !requestedBy ? null : { epoch, requestedBy };
  };
  return {
    async repo(hireId, repos) {
      const who = ask(hireId, repos);
      if (!who) return null;
      const key = [hireId, who.epoch, ...repos.map((r) => r.toLowerCase()).sort((a, b) => a.localeCompare(b))].join('\n');
      const hit = kept.get(key);
      if (hit && now() - hit.at < TOKEN_REUSE_MS) return hit.token;
      kept.delete(key);
      const grant = await deps.grant(hireId, who.epoch, who.requestedBy, repos);
      if (!grant) return null;
      kept.set(key, { token: grant.token, at: now() });
      return grant.token;
    },
    async boards(hireId, repos) {
      const who = ask(hireId, repos);
      if (!who) return null;
      return (await deps.grant(hireId, who.epoch, who.requestedBy, repos))?.boardsToken ?? null;
    },
  };
}
