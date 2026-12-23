/**
 * Reading a PR's state for the reaper (#483), over REST: GraphQL's budget is
 * shared with the whole app. The runner is injected so a test feeds it `gh`'s
 * answers.
 */
import type { CommandResult } from '../run-engine/reconcile';
import type { PrLookup } from './worktree-cleanup';

export type GhRunner = (args: readonly string[]) => Promise<CommandResult>;

/** The PR for a number, or for a branch when the owner has no number. */
export async function lookupPrWith(gh: GhRunner, slug: string | null, branch: string, prNumber: number | null): Promise<PrLookup> {
  const unknown: PrLookup = { state: 'unknown', headSha: null };
  if (!slug) return unknown;
  const viaBranch = !prNumber;
  let endpoint: string | null = null;
  if (prNumber) endpoint = `repos/${slug}/pulls/${prNumber}`;
  else if (branch) endpoint = `repos/${slug}/pulls?state=all&head=${slug.split('/')[0]}:${encodeURIComponent(branch)}&sort=created&direction=desc&per_page=5`;
  if (!endpoint) return unknown;
  const res = await gh(['api', endpoint]);
  if (res.code !== 0) return unknown;
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
    if (rows.length === 0) return { state: 'none', headSha: null };
    // An open PR decides; otherwise the newest one (the list is newest first).
    const row = rows.find((r) => r.state === 'open') ?? rows[0];
    const head = (row.head as { sha?: string } | undefined)?.sha ?? null;
    if (row.state === 'open') return { state: 'open', headSha: head, viaBranch };
    return { state: row.merged_at ? 'merged' : 'closed', headSha: head, viaBranch };
  } catch {
    return unknown;
  }
}
