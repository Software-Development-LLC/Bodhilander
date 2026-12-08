/**
 * What the machine does on a hire's behalf between runs: following its build PRs with a repo token and
 * reading its boards through the Hub. Asked for under the hire's epoch while it is at home here, so no job is needed.
 */
import type Database from 'better-sqlite3';
import { TOKEN_REUSE_MS, type Grant } from '../gateway/github-gateway';
import type { BoardAnswer, BoardRequestKeys } from '../hub-client';
import { ownerPersonId } from '../schedule/scheduler';

export interface AutonomyTokens {
  repo(hireId: string, repos: string[]): Promise<string | null>;
  /** One item-list page of a board, read by the Hub for the hire's owner. */
  board(hireId: string, board: number, after?: string): Promise<BoardAnswer>;
}

export interface AutonomyTokenDeps {
  db: Database.Database;
  /** The epoch to ask under, or null when the hire is not this machine's to run now. */
  epoch(hireId: string): number | null;
  grant(hireId: string, epoch: number, requestedBy: string, repos: string[]): Promise<Grant | null>;
  requestBoard(hireId: string, epoch: number, requestedBy: string, request: BoardRequestKeys): Promise<BoardAnswer>;
  now?(): number;
}

export function autonomyTokens(deps: AutonomyTokenDeps): AutonomyTokens {
  const now = deps.now ?? Date.now;
  const kept = new Map<string, { token: string; at: number }>();
  const ask = (hireId: string): { epoch: number; requestedBy: string } | null => {
    const epoch = deps.epoch(hireId);
    const requestedBy = ownerPersonId(deps.db, hireId);
    return epoch === null || !requestedBy ? null : { epoch, requestedBy };
  };
  return {
    async repo(hireId, repos) {
      const who = repos.length === 0 ? null : ask(hireId);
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
    async board(hireId, board, after) {
      const who = ask(hireId);
      if (!who) return { state: 'unavailable' };
      return deps.requestBoard(hireId, who.epoch, who.requestedBy, { op: 'item-list', board, ...(after === undefined ? {} : { after }) });
    },
  };
}
