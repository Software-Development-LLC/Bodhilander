import { describe, expect, it } from 'bun:test';
import type { CommandResult } from '../../run-engine/reconcile';
import { lookupPrWith, type GhRunner } from '../pr-lookup';

const res = (stdout: string, code = 0): CommandResult => ({ code, stdout, stderr: '' });
function gh(answer: CommandResult): { run: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args) => {
      calls.push([...args]);
      return answer;
    },
  };
}
const pr = (state: string, extra: Record<string, unknown> = {}) => ({ state, head: { sha: `sha-${state}` }, ...extra });

describe('lookupPrWith', () => {
  it('is unknown without a slug, and when there is neither a number nor a branch', async () => {
    const g = gh(res('[]'));
    expect(await lookupPrWith(g.run, null, 'feat/x', 5)).toEqual({ state: 'unknown', headSha: null });
    expect(await lookupPrWith(g.run, 'acme/api', '', null)).toEqual({ state: 'unknown', headSha: null });
    expect(g.calls).toEqual([]);
  });

  it('asks for a PR by number (REST) and reads merged vs closed from merged_at', async () => {
    const merged = gh(res(JSON.stringify(pr('closed', { merged_at: '2026-12-01T00:00:00Z' }))));
    expect(await lookupPrWith(merged.run, 'acme/api', 'feat/x', 5)).toEqual({ state: 'merged', headSha: 'sha-closed', viaBranch: false });
    expect(merged.calls).toEqual([['api', 'repos/acme/api/pulls/5']]);
    const closed = gh(res(JSON.stringify(pr('closed', { merged_at: null }))));
    expect((await lookupPrWith(closed.run, 'acme/api', 'feat/x', 5)).state).toBe('closed');
  });

  it('looks a branch up newest first, over REST, and marks the answer as found by branch', async () => {
    const g = gh(res(JSON.stringify([pr('closed', { merged_at: 'x' })])));
    const out = await lookupPrWith(g.run, 'acme/api', 'feat/x y', null);
    expect(g.calls[0][1]).toBe('repos/acme/api/pulls?state=all&head=acme:feat%2Fx%20y&sort=created&direction=desc&per_page=5');
    expect(out).toEqual({ state: 'merged', headSha: 'sha-closed', viaBranch: true });
  });

  it('prefers an open PR to a newer-listed closed one', async () => {
    const g = gh(res(JSON.stringify([pr('closed'), pr('open')])));
    expect(await lookupPrWith(g.run, 'acme/api', 'feat/x', null)).toEqual({ state: 'open', headSha: 'sha-open', viaBranch: true });
  });

  it('takes the first (newest) of several closed PRs', async () => {
    const g = gh(res(JSON.stringify([pr('closed', { merged_at: null }), pr('closed', { merged_at: 'x' })])));
    expect((await lookupPrWith(g.run, 'acme/api', 'feat/x', null)).state).toBe('closed');
  });

  it('reads an empty list as none', async () => {
    expect(await lookupPrWith(gh(res('[]')).run, 'acme/api', 'feat/x', null)).toEqual({ state: 'none', headSha: null });
  });

  it('reads a failed gh call, and output that is not JSON, as unknown', async () => {
    expect((await lookupPrWith(gh(res('', 1)).run, 'acme/api', 'feat/x', 5)).state).toBe('unknown');
    expect((await lookupPrWith(gh(res('', 124)).run, 'acme/api', 'feat/x', null)).state).toBe('unknown');
    expect((await lookupPrWith(gh(res('<html>')).run, 'acme/api', 'feat/x', 5)).state).toBe('unknown');
  });
});
