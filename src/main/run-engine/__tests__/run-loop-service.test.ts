/**
 * Service-layer tests for the permission inbox (CO-722 multi-owner, #288).
 *
 * The property that matters: answering ONE owner's permission reaches only that
 * owner's gate and drives only that owner's track. Two repos can be blocked at
 * gate 4 at once (both run the verifier), so a reply that went to the wrong one
 * would unblock a repo nobody looked at.
 *
 * A real in-memory database (so activeGate/ownerState are the shipped queries),
 * with the disk channel and the driver faked -- the wiring under test is which
 * repo those are called with, not the fs or the state machine.
 */
import { afterAll, describe, expect, test, beforeEach, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ghBehindShim } from './gh-behind-shim';

let db: Database;
const advanceCalls: { runId: string; repo: string; kind: string }[] = [];
let pending: (gate: unknown) => { toolUseId: string; toolName: string; input: unknown; askedAt: string }[];
let wrote = true;

const shimmed = ghBehindShim();
mock.module('electron', () => ({ app: { getPath: () => shimmed.appRoot, isPackaged: false, getAppPath: () => shimmed.appRoot } }));
mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));
mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../driver', () => ({
  advance: async (runId: string, repo: string, event: { kind: string }) => {
    advanceCalls.push({ runId, repo, kind: event.kind });
    return { state: 'running', applied: [event], problems: [], notifications: [], released: false, runaway: null };
  },
  // Imported by run-loop-service for the loop's startOwner dep; not exercised
  // by these permission tests, but the export must resolve.
  startOwnerGate: async () => ({ state: 'running', applied: [], problems: [], notifications: [], released: false, runaway: null }),
}));
mock.module('../gate-spawner', () => ({
  agentsForOwner: async () => ({ agents: {}, notes: [] }),
  targetFor: () => ({}),
  spawnGateFor: () => async () => ({ status: 'launched', backgroundId: '1', sessionId: 's', durationMs: 1 }),
  // Imported (transitively, via bootstrap-arch) by run-loop-service; the export
  // must resolve even though these permission tests never launch a gate.
  channelKeyFor: (runId: string, repo: string, gate: number, agent: string, attempt: number) =>
    `${runId}-${repo}-g${gate}-${agent}-a${attempt}`,
}));
const probes: { argv: readonly string[]; env?: Record<string, string> }[] = [];
const realCommandRunner = { ...(await import('../command-runner')) };
const ghLaunched: string[] = [];
mock.module('../command-runner', () => ({
  ...realCommandRunner,
  processDeps: (config: Parameters<typeof realCommandRunner.processDeps>[0]) => (ghLaunched.push(config.ghPath), realCommandRunner.processDeps(config)),
  runCommand: async (_exe: string, argv: readonly string[], opts: { env?: Record<string, string> }) => {
    probes.push({ argv, env: opts.env });
    return { code: 0, stdout: '[]', stderr: '' };
  },
}));
const launchedWhileRefreshing: boolean[] = [];
const realGateLauncher = { ...(await import('../gate-launcher')) };
const { isTokenRefreshing, trackTokenRefresh } = await import('../../token-refresh');
mock.module('../gate-launcher', () => ({
  ...realGateLauncher,
  launchGate: async (launch: { context: { configDir?: string | null } }) => {
    launchedWhileRefreshing.push(isTokenRefreshing(launch.context.configDir));
    return { status: 'launched', backgroundId: '1', sessionId: 's', durationMs: 1 };
  },
}));
mock.module('../permission-inbox', () => ({
  pendingRequests: (_root: string, _runId: string, gate: unknown) => (gate ? pending(gate) : []),
  writeDecision: () => wrote,
}));

const armedWith: { ghPath: string }[] = [];
const realArmRun = { ...(await import('../arm-run')) };
mock.module('../arm-run', () => ({
  ...realArmRun,
  armInitiative: async (_dir: string, _io: unknown, _arm: unknown, tools: { ghPath: string }) => (armedWith.push(tools), { status: 'refused', problems: [] }),
}));
let loopWith: { discoverPr: (run: unknown, owner: unknown) => Promise<unknown> } | null = null;
const realRunLoop = { ...(await import('../run-loop')) };
mock.module('../run-loop', () => ({
  ...realRunLoop,
  createRunLoop: (deps: typeof loopWith) => ((loopWith = deps), { start() {}, stop() {} }),
}));

const runs = await import('../../repositories/runs');
const { RUN_TABLES_SQL } = await import('../../run-tables-sql');
const { SCOPE_REPO } = await import('../bootstrap');
const service = await import('../run-loop-service');

function seedTwoBlockedOwners(): void {
  db = new Database(':memory:');
  db.exec('CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
  db.exec(RUN_TABLES_SQL);
  runs.createRun({
    id: 'run-1', initiativeKey: 'BDH-239', initiativeDir: 'C:/i',
    harnessPath: 'C:/h', bodhiRoot: 'C:/r', pythonPath: null, permissionPosture: 'manual',
  });
  for (const repo of ['repo-a', 'repo-b']) {
    runs.upsertOwner({
      runId: 'run-1', repo, worktree: `C:/wt-${repo}`, branch: 'b', base: 'origin/development',
      scratch: null, agent: 'verifier', status: 'pending', prNumber: null, prUrl: null,
    });
    db.prepare('UPDATE run_owners SET state = ? WHERE run_id = ? AND repo = ?').run('waitingPermission', 'run-1', repo);
    // Each owner has its own gate 4 in flight (both the verifier).
    runs.startGate({ id: `g4-${repo}`, runId: 'run-1', repo, gate: 4, agent: 'verifier', posture: 'manual' });
  }
}

beforeEach(() => {
  advanceCalls.length = 0;
  wrote = true;
  pending = () => [{ toolUseId: 't1', toolName: 'Bash', input: { command: 'x' }, askedAt: '2026-09-15T00:00:00Z' }];
  seedTwoBlockedOwners();
});

describe('listing every owner\u2019s pending permission', () => {
  test('tags each request with the repo it belongs to', () => {
    const list = service.listRunPermissions('C:/ud', 'run-1');
    expect(list.map((r) => r.repo).sort()).toEqual(['repo-a', 'repo-b']);
  });
});

describe('a cross-repo run driving arch surfaces its gate-1 permission', () => {
  function seedArchitecting(): void {
    db = new Database(':memory:');
    db.exec('CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
    db.exec(RUN_TABLES_SQL);
    runs.createRun({
      id: 'run-2', initiativeKey: 'BWA-1', initiativeDir: 'C:/i',
      harnessPath: 'C:/h', bodhiRoot: 'C:/r', pythonPath: null, permissionPosture: 'manual',
      kind: 'multi', bootstrapState: 'architecting', scopeRepos: ['a', 'b'],
    });
    // The arch gate row: no owner, keyed on the scope sentinel.
    runs.startGate({ id: 'g1', runId: 'run-2', repo: SCOPE_REPO, gate: 1, agent: 'arch', posture: 'manual' });
  }

  test('lists the arch request tagged with the scope sentinel', () => {
    seedArchitecting();
    const list = service.listRunPermissions('C:/ud', 'run-2');
    // No owners yet, so the arch channel is the only source -- and if it were
    // not read here, a person would have no way to unblock the blocked lane.
    expect(list.map((r) => r.repo)).toEqual([SCOPE_REPO]);
  });

  test('answering it writes the reply and advances no owner (arch is not per-owner-driven)', async () => {
    seedArchitecting();
    const ok = await service.answerRunPermission('C:/ud', 'run-2', SCOPE_REPO, 't1', 'allow', '');
    expect(ok).toBe(true);
    expect(advanceCalls).toEqual([]);
  });
});

describe('approving or rejecting a manifest', () => {
  function seedAwaiting(): void {
    db = new Database(':memory:');
    db.exec('CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
    db.exec(RUN_TABLES_SQL);
    runs.createRun({
      id: 'run-3', initiativeKey: 'BWA-2', initiativeDir: 'C:/i',
      harnessPath: 'C:/h', bodhiRoot: 'C:/r', pythonPath: null, permissionPosture: 'manual',
      kind: 'multi', bootstrapState: 'awaitingManifest', scopeRepos: ['a', 'b'],
    });
    db.prepare("UPDATE runs SET state = 'waitingHumanGate' WHERE id = 'run-3'").run();
  }

  test('approve releases the run to spawn: spawning + preparing, event recorded', () => {
    seedAwaiting();
    expect(service.approveRunManifest('run-3')).toBe(true);
    const run = runs.getRun('run-3')!;
    expect(run.bootstrapState).toBe('spawning');
    expect(run.state).toBe('preparing');
    expect(runs.listEvents('run-3').map((e) => e.kind)).toContain('humanApprovedGate');
  });

  test('approve is guarded: a second approve does nothing', () => {
    seedAwaiting();
    expect(service.approveRunManifest('run-3')).toBe(true);
    // bootstrap_state is now 'spawning', not 'awaitingManifest'.
    expect(service.approveRunManifest('run-3')).toBe(false);
  });

  test('reject parks the run inconclusive with the reason', () => {
    seedAwaiting();
    expect(service.rejectRunManifest('run-3', 'the nameplate seam has no producer')).toBe(true);
    const run = runs.getRun('run-3')!;
    expect(run.state).toBe('inconclusive');
    expect(run.blockedReason).toBe('the nameplate seam has no producer');
  });

  test('a blank reject reason still records why', () => {
    seedAwaiting();
    service.rejectRunManifest('run-3', '   ');
    expect(runs.getRun('run-3')!.blockedReason).toBe('the seam manifest was rejected');
  });
});

describe('answering one owner\u2019s permission', () => {
  test('advances only that owner\u2019s track, not the other', async () => {
    const ok = await service.answerRunPermission('C:/ud', 'run-1', 'repo-a', 't1', 'allow', '');
    expect(ok).toBe(true);
    // The whole point: repo-a advanced, repo-b untouched.
    expect(advanceCalls).toEqual([{ runId: 'run-1', repo: 'repo-a', kind: 'permissionAnswered' }]);
  });

  test('a request that was not there to answer advances nobody', async () => {
    wrote = false;
    const ok = await service.answerRunPermission('C:/ud', 'run-1', 'repo-a', 'gone', 'allow', '');
    expect(ok).toBe(false);
    expect(advanceCalls).toEqual([]);
  });

  test('an owner not waiting on permission is not advanced, even if the reply is written', async () => {
    db.prepare('UPDATE run_owners SET state = ? WHERE run_id = ? AND repo = ?').run('running', 'run-1', 'repo-a');
    await service.answerRunPermission('C:/ud', 'run-1', 'repo-a', 't1', 'allow', '');
    expect(advanceCalls).toEqual([]);
  });
});

describe('the account an open gate is checked under', () => {
  function accounts() {
    db.exec(`CREATE TABLE claude_accounts (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, config_dir TEXT NOT NULL, email TEXT, color TEXT,
      is_default INTEGER DEFAULT 0, created_at TEXT, last_used_at TEXT, fallback_rank INTEGER,
      limited_until TEXT, limited_at TEXT)`);
    db.exec(`INSERT INTO claude_accounts (id, label, config_dir, is_default) VALUES ('b', 'b', '/cfg/b', 1)`);
  }

  test('a gate launched on A is still checked on A after the run resolves to B', () => {
    accounts();
    runs.setGateConfigDir('g4-repo-a', '/cfg/a');
    const run = runs.getRun('run-1')!;
    const gate = runs.activeGate('run-1', 'repo-a')!;
    expect(service.accountConfigDirFor(run)).toBe('/cfg/b');
    expect(service.configDirForGate(run, gate)).toBe('/cfg/a');
  });

  test('the loop probes a gate under the dir it launched with, not the run’s current one', async () => {
    accounts();
    runs.setGateConfigDir('g4-repo-a', '/cfg/a');
    db.prepare('UPDATE run_gates SET bg_session_id = ? WHERE id = ?').run('bg-a', 'g4-repo-a');
    probes.length = 0;
    const config = { claudePath: 'claude', permissionsRoot: 'C:/perm' } as Parameters<typeof service.loopDeps>[0];
    await service.loopDeps(config, 'gh').look(runs.getRun('run-1')!, runs.activeGate('run-1', 'repo-a')!);
    expect(probes).toEqual([{ argv: ['agents', '--json'], env: { CLAUDE_CONFIG_DIR: '/cfg/a' } }]);
  });

  test('a gate row with no recorded dir falls back to the run’s current account', () => {
    accounts();
    const run = runs.getRun('run-1')!;
    expect(service.configDirForGate(run, runs.activeGate('run-1', 'repo-b')!)).toBe('/cfg/b');
  });

  test('only running gates of the given runs are counted as holding a dir', () => {
    runs.setGateConfigDir('g4-repo-a', '/cfg/a');
    runs.setGateConfigDir('g4-repo-b', '/cfg/b');
    runs.finishGate('g4-repo-b', 'done', { verdict: 'pass' });
    expect(runs.runningGateConfigDirs(['run-1'])).toEqual(['/cfg/a']);
    expect(runs.runningGateConfigDirs(['other'])).toEqual([]);
    expect(runs.runningGateConfigDirs([])).toEqual([]);
  });
});

test('a gate launch waits for a token refresh in flight on its account', async () => {
  let finish: (token: string) => void = () => undefined;
  const refresh = trackTokenRefresh('/cfg/a', new Promise<string>(resolve => { finish = resolve; }));
  launchedWhileRefreshing.length = 0;
  const launch = { context: { configDir: '/cfg/a', sessionId: 's' } } as Parameters<typeof service.resilientLaunch>[0];
  const outcome = service.resilientLaunch(launch);
  await Bun.sleep(5);
  expect(launchedWhileRefreshing).toEqual([]);
  finish('rotated');
  await refresh;
  expect(await outcome).toMatchObject({ status: 'launched' });
  expect(launchedWhileRefreshing).toEqual([false]);
});

describe('the gh the run engine launches', () => {
  async function underShimmedPath(fn: () => Promise<unknown>): Promise<void> {
    const realPath = process.env.PATH;
    process.env.PATH = shimmed.pathEnv;
    ghLaunched.length = 0;
    try {
      await fn();
    } finally {
      process.env.PATH = realPath;
    }
  }

  test.skipIf(process.platform === 'win32')('answering a permission drives the owner with the gh off PATH, not the Crew shim', async () => {
    await underShimmedPath(() => service.answerRunPermission('C:/ud', 'run-1', 'repo-a', 't1', 'allow', ''));
    expect(ghLaunched).toEqual([shimmed.gh]);
  });

  test.skipIf(process.platform === 'win32')('arming an initiative checks the gh off PATH, not the Crew shim', async () => {
    await underShimmedPath(() => service.armInitiativeDir('C:/i'));
    expect(armedWith.at(-1)?.ghPath).toBe(shimmed.gh);
  });

  test.skipIf(process.platform === 'win32')('the loop it starts reads PRs with the gh off PATH, not the Crew shim', async () => {
    await underShimmedPath(async () => {
      service.startRunLoopService();
      await loopWith!.discoverPr(runs.getRun('run-1'), runs.listOwners('run-1')[0]).catch(() => null);
    });
    service.stopRunLoopService();
    expect(ghLaunched).toEqual([shimmed.gh]);
  });
});

afterAll(() => shimmed.cleanup());
