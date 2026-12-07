/**
 * Board service tests (board-driven orchestration, Phase 1).
 *
 * The side-effecting orchestration around the pure reader: config refusals,
 * a non-zero `gh` exit, a GraphQL problem mid-pagination, multi-page
 * accumulation, the project-number override, and the page cap — all the branches
 * where pagination + error propagation actually happen. `gh` and config are
 * injected, so no real `gh` or DB is in the room.
 *
 * Run with: bun test src/main/github/__tests__/board-service.test.ts
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { ghBehindShim } from '../../run-engine/__tests__/gh-behind-shim';
import { readProjectBoard, pickEligibleApprovalValues, type BoardDeps } from '../board-service';
import type { OrchestrationConfig } from '../../../shared/types';
import type { CommandResult } from '../../run-engine/reconcile';

const shimmed = ghBehindShim();
const ghLaunched: string[] = [];
mock.module('electron', () => ({ app: { isPackaged: false, getAppPath: () => shimmed.appRoot } }));
mock.module('../../repositories/preferences', () => ({ getPreference: () => null, setPreference: () => {} }));
mock.module('../../run-engine/command-runner', () => ({
  processDeps: (config: { ghPath: string }) => ({ gh: async () => (ghLaunched.push(config.ghPath), { code: 1, stdout: '', stderr: 'offline' }) }),
}));

const issue = (number: number, repo = 'bodhi-code', approval: string | null = 'Approved') => ({
  content: {
    __typename: 'Issue', number, title: `#${number}`, state: 'OPEN', url: 'u',
    repository: { name: repo }, parent: null, assignees: { nodes: [] },
    issueFieldValues: { nodes: approval ? [{ __typename: 'IssueFieldSingleSelectValue', name: approval, field: { name: 'Approved for Development' } }] : [] },
  },
  status: { name: 'Todo' },
});

function page(nodes: unknown[], hasNextPage = false, endCursor = 'C'): string {
  return JSON.stringify({ data: { organization: { projectV2: {
    title: 'Bodhi Pulse', number: 17, items: { pageInfo: { hasNextPage, endCursor }, nodes },
  } } } });
}

const okGh = (stdout: string): BoardDeps['gh'] => async () => ({ code: 0, stdout, stderr: '' });

function deps(gh: BoardDeps['gh'], over: Partial<BoardDeps> = {}): BoardDeps {
  return {
    gh, org: 'Software-Development-LLC', defaultProject: 17,
    gate: { approvalField: 'Approved for Development', eligibleValues: ['Approved'] },
    ...over,
  };
}

describe('readProjectBoard', () => {
  test('no org configured is a fixable problem', async () => {
    const r = await readProjectBoard(deps(okGh(page([])), { org: null }));
    expect(r.status).toBe('problem');
    if (r.status !== 'problem') throw new Error('unreachable');
    expect(r.problem).toContain('org');
  });

  test('no project number is a fixable problem', async () => {
    const r = await readProjectBoard(deps(okGh(page([])), { defaultProject: null }));
    expect(r.status).toBe('problem');
    if (r.status !== 'problem') throw new Error('unreachable');
    expect(r.problem).toContain('project');
  });

  test('a non-zero gh exit is a problem carrying the stderr', async () => {
    const gh: BoardDeps['gh'] = async () => ({ code: 1, stdout: '', stderr: 'gh: not logged in' });
    const r = await readProjectBoard(deps(gh));
    expect(r.status).toBe('problem');
    if (r.status !== 'problem') throw new Error('unreachable');
    expect(r.problem).toContain('not logged in');
  });

  test('a GraphQL problem mid-read propagates (never a partial ok)', async () => {
    const r = await readProjectBoard(deps(okGh(JSON.stringify({ data: null, errors: [{ message: 'Bad credentials' }] }))));
    expect(r.status).toBe('problem');
    if (r.status !== 'problem') throw new Error('unreachable');
    expect(r.problem).toContain('Bad credentials');
  });

  test('accumulates items across pages', async () => {
    let call = 0;
    const gh: BoardDeps['gh'] = async () => {
      call += 1;
      return call === 1
        ? { code: 0, stdout: page([issue(1)], true, 'C1'), stderr: '' } satisfies CommandResult
        : { code: 0, stdout: page([issue(2)], false), stderr: '' };
    };
    const r = await readProjectBoard(deps(gh));
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') throw new Error('unreachable');
    expect(r.project.initiatives.map((i) => i.item.number).sort()).toEqual([1, 2]);
    expect(call).toBe(2);
  });

  test('a project-number argument overrides the configured default', async () => {
    let seen = '';
    const gh: BoardDeps['gh'] = async (argv) => { seen = argv.find((a) => a.startsWith('number=')) ?? ''; return { code: 0, stdout: page([]), stderr: '' }; };
    await readProjectBoard(deps(gh), 42);
    expect(seen).toBe('number=42');
  });

  test('hitting the page cap with more to fetch is a problem, not a short list', async () => {
    // Always another page → the loop stops at the cap with a cursor still set.
    const gh: BoardDeps['gh'] = async () => ({ code: 0, stdout: page([issue(1)], true, 'MORE'), stderr: '' });
    const r = await readProjectBoard(deps(gh));
    expect(r.status).toBe('problem');
    if (r.status !== 'problem') throw new Error('unreachable');
    expect(r.problem).toContain('more than');
  });
});

describe('pickEligibleApprovalValues', () => {
  const config = (projects: OrchestrationConfig['projects']): OrchestrationConfig => ({
    version: 1, repos: {}, owners: {}, projects,
  });
  const DEFAULT = ['Approved'];

  test('uses a per-project override when present', () => {
    const c = config({ '17': { eligibleApprovalValues: ['Approved', 'Auto-approved'] } });
    expect(pickEligibleApprovalValues(c, 17, DEFAULT)).toEqual(['Approved', 'Auto-approved']);
  });

  test('falls back to the global default when the project has no override', () => {
    const c = config({ '17': { context: 'no values here' } });
    expect(pickEligibleApprovalValues(c, 17, DEFAULT)).toEqual(DEFAULT);
  });

  test('falls back to the global default when the project is not in the config', () => {
    const c = config({ '99': { eligibleApprovalValues: ['Auto-approved'] } });
    expect(pickEligibleApprovalValues(c, 17, DEFAULT)).toEqual(DEFAULT);
  });

  test('falls back to the global default when there is no config at all', () => {
    expect(pickEligibleApprovalValues(null, 17, DEFAULT)).toEqual(DEFAULT);
  });

  test('an empty override is ignored in favor of the default', () => {
    const c = config({ '17': { eligibleApprovalValues: [] } });
    expect(pickEligibleApprovalValues(c, 17, DEFAULT)).toEqual(DEFAULT);
  });
});

describe('the gh fetchProjectBoard runs', () => {
  test.skipIf(process.platform === 'win32')('is the absolute gh off PATH, never the Crew shim that comes first', async () => {
    const { fetchProjectBoard } = await import('../board-service');
    const realPath = process.env.PATH;
    process.env.PATH = shimmed.pathEnv;
    process.env.BODHI_GITHUB_ORG = 'Software-Development-LLC';
    try {
      await fetchProjectBoard(17);
      expect(ghLaunched.length).toBeGreaterThan(0);
      expect(new Set(ghLaunched)).toEqual(new Set([shimmed.gh]));
    } finally {
      process.env.PATH = realPath;
      delete process.env.BODHI_GITHUB_ORG;
    }
  });
});

afterAll(() => shimmed.cleanup());
