import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';

mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
let userData = '/nonexistent/userData';
mock.module('electron', () => ({
  app: { getPath: () => userData, getAppPath: () => process.cwd(), isPackaged: false },
  Notification: class {
    show() {}
  },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' },
  shell: { openExternal: async () => {} },
}));
const { crewDb, HIRE, MACHINE, PERSON, uuid } = await import('./crew-db');
const { db, raw } = crewDb();
mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../../repositories/accounts', () => ({ getAllAccounts: () => [] }));
mock.module('../../run-engine/machine-config', () => ({ claudePath: () => 'claude', ghPath: () => 'gh' }));
const fakeHub = () => Object.assign(new EventEmitter(), {
  canStart: () => true, sendReply: () => true, sendUsage: () => true, sendEdit: () => 'e',
  audits: [] as unknown[],
  sendAudit(event: string, detail: unknown, hireId?: string) {
    this.audits.push([event, detail, hireId]);
    return 'a';
  },
});
let hub = fakeHub();
let replaced: ((h: unknown) => void) | null = null;
const events: string[] = [];
let interrupt: ((hireId: string) => void) | null = null;
mock.module('../hub-service', () => ({
  startCrewHub: () => (events.push('hub-start'), hub),
  stopCrewHub: () => events.push('hub-stop'),
  getCrewHub: () => hub,
  setCrewInterrupt: (fn: typeof interrupt) => (interrupt = fn),
  setCrewHubReplaced: (fn: typeof replaced) => (replaced = fn),
}));
// Recorded only: the real ones would kill this machine's runs and empty its socket root.
const cleanup: string[] = [];
const swept: string[] = [];
const realReap = { ...(await import('../run/reap')) };
const realSockets = { ...(await import('../run/sockets')) };
const realWslReap = { ...(await import('../wsl-reap')) };
mock.module('../run/reap', () => ({
  ...realReap,
  reapLeftoverRuns: () => (cleanup.push('reap'), 0),
}));
mock.module('../run/sockets', () => ({
  ...realSockets,
  sweepRunDirs: (root: string) => (cleanup.push('sweep'), swept.push(root), Promise.resolve(0)),
}));
mock.module('../wsl-reap', () => ({
  ...realWslReap,
  takeLeftoverRuns: (...a: Parameters<typeof realWslReap.takeLeftoverRuns>) => (cleanup.push('take'), realWslReap.takeLeftoverRuns(...a)),
}));

const realGateway = { ...(await import('../gateway/github-gateway')) };
type GatewayOpts = ConstructorParameters<typeof realGateway.GithubGateway>[0];
const gateways: GatewayOpts[] = [];
const gatewayInstances: InstanceType<typeof realGateway.GithubGateway>[] = [];
const ghStarted: [string, string][] = [];
mock.module('../gateway/github-gateway', () => ({
  ...realGateway,
  GithubGateway: class extends realGateway.GithubGateway {
    constructor(opts: GatewayOpts) {
      gateways.push(opts);
      super(opts);
      gatewayInstances.push(this);
    }
  },
  runGh: (bin: string, pathEnv: string) => (ghStarted.push([bin, pathEnv]), async () => ({ code: 0, stdout: '', stderr: '' })),
}));

const realRuntime = { ...(await import('../crew-runtime')) };
type RuntimeDeps = Parameters<typeof realRuntime.startCrewRuntime>[0];
const runtimeDeps: RuntimeDeps[] = [];
mock.module('../crew-runtime', () => ({
  ...realRuntime,
  startCrewRuntime: (deps: RuntimeDeps) => (runtimeDeps.push(deps), realRuntime.startCrewRuntime(deps)),
}));

const { startCrew, stopCrew, tokenRequester, hireTokenRequester, autonomyToken, forwardRefused, hireGithub, crewPrepareDeps } = await import('../crew-main');
const { runKnowledge } = await import('../run/prepare');
const { KNOWLEDGE_DIR, writeKnowledge } = await import('../knowledge');

async function onPlatform(platform: NodeJS.Platform, fn: () => Promise<void>): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    await fn();
  } finally {
    if (real) Object.defineProperty(process, 'platform', real);
  }
}

describe('Crew in the main process', () => {
  test('starts the Hub and the runtime once, prepares runs for real, and stops both', () => onPlatform('linux', async () => {
    const rt = startCrew();
    expect(startCrew()).toBe(rt);
    expect(events).toEqual(['hub-start', 'hub-start']);
    expect(typeof interrupt).toBe('function');
    raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(1), HIRE, PERSON);
    hub.emit('job', {});
    await new Promise((r) => setTimeout(r, 0));
    expect(raw.query(`SELECT state, attempts FROM crew_job`).get()).toEqual({ state: 'queued', attempts: 0 });
    expect(raw.query(`SELECT detail FROM crew_audit WHERE event = 'run-held'`).all()).toEqual([{ detail: JSON.stringify({ jobId: uuid(1), hold: 'held:missing' }) }]);
    expect(hub.audits).toEqual([['hold', { state: 'held:missing' }, HIRE]]);
    expect(hub.listenerCount('token')).toBe(1);
    expect(hub.listenerCount('card-decision')).toBe(1);
    stopCrew();
    expect(events).toEqual(['hub-start', 'hub-start', 'hub-stop']);
    expect(interrupt).toBeNull();
    expect(hub.listenerCount('job')).toBe(0);
    expect(hub.listenerCount('token')).toBe(0);
    expect(hub.listenerCount('refused')).toBe(0);
    expect(replaced).toBeNull();
  }));

  test('on Windows a run is held for setup until BodhiCrew passes its check, and the Hub is told', () => onPlatform('win32', async () => {
    hub = fakeHub();
    raw.query(`DELETE FROM crew_job`).run();
    raw.query(`DELETE FROM crew_audit`).run();
    startCrew();
    raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', ?, 'hi')`).run(uuid(2), HIRE, PERSON);
    hub.emit('job', {});
    await new Promise((r) => setTimeout(r, 50));
    expect(raw.query(`SELECT state FROM crew_job`).get()).toEqual({ state: 'queued' });
    expect(hub.audits).toContainEqual(['hold', { state: 'held:setup' }, HIRE]);
    expect(raw.query(`SELECT event FROM crew_audit WHERE event = 'held:setup'`).all()).toEqual([{ event: 'held:setup' }]);
    stopCrew();
  }));

  test('on Windows startup only collects leftover WSL runs; elsewhere it reaps and sweeps', async () => {
    raw.query(`DELETE FROM crew_run`).run();
    raw.query(`INSERT INTO crew_run (id, job_id, hire_id, pid) VALUES ('r1', 'j1', ?, 900)`).run(HIRE);
    cleanup.length = 0;
    await onPlatform('win32', async () => {
      startCrew();
      stopCrew();
    });
    expect(cleanup).toEqual(['take']);
    expect(raw.query(`SELECT outcome, pid FROM crew_run WHERE id = 'r1'`).get()).toEqual({ outcome: 'interrupted', pid: null });
    cleanup.length = 0;
    await onPlatform('linux', async () => {
      startCrew();
      stopCrew();
    });
    expect(cleanup).toEqual(['reap', 'sweep']);
    expect(swept.at(-1)).toBe(realSockets.socketRoot(process.getuid?.() ?? 0));
  });

  test('a replaced Hub client moves the runtime onto it', () => {
    startCrew();
    const first = hub;
    hub = fakeHub();
    replaced?.(hub);
    expect(first.listenerCount('job')).toBe(0);
    expect(hub.listenerCount('job')).toBe(1);
    stopCrew();
  });

  test('a Hub interrupt stops the hire\'s builds as well as its runs', () => onPlatform('linux', async () => {
    const rt = startCrew();
    const calls: unknown[][] = [];
    rt.interrupt = (...a) => void calls.push(a);
    interrupt?.(HIRE);
    expect(calls).toEqual([[HIRE, { builds: true }]]);
    stopCrew();
  }));
});

describe("a run's product knowledge", () => {
  test("reads the hire's products through the running Hub and lands read-only in the run's knowledge folder", async () => {
    stopCrew();
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ud-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cwd-'));
    const asked: unknown[][] = [];
    hub = Object.assign(fakeHub(), {
      knowledgeRead: async (hireId: string, epoch: number, product: string, after?: string) => {
        asked.push([hireId, epoch, product, after]);
        return { type: 'knowledge_page', id: 'k1', hireId, product, ref: 'r1', files: [{ path: 'overview.md', text: 'Care tracks residents.', truncated: false }], more: false };
      },
    });
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ann Lee', products: ['care'] }));
    startCrew();
    try {
      const snaps = await runKnowledge(crewPrepareDeps({} as never), { hireId: HIRE, epoch: 3 } as never);
      writeKnowledge(path.join(cwd, KNOWLEDGE_DIR), snaps);
      expect(asked).toEqual([[HIRE, 3, 'care', undefined]]);
      expect(fs.readFileSync(path.join(cwd, KNOWLEDGE_DIR, 'care', 'overview.md'), 'utf8')).toContain('Care tracks residents.');
    } finally {
      stopCrew();
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
      userData = '/nonexistent/userData';
    }
  });
});

describe("the scheduler's working hours", () => {
  test('come from the running Hub directory, read when asked', () => onPlatform('linux', async () => {
    const hours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
    let people = [{ id: PERSON, workingHours: hours, timezone: 'America/Chicago' }];
    hub = Object.assign(fakeHub(), { directory: () => people });
    startCrew();
    try {
      const lookup = runtimeDeps.at(-1)!.schedule!.directory!;
      expect(lookup(PERSON)).toEqual({ workingHours: hours, timezone: 'America/Chicago' });
      expect(lookup('someone-else')).toBeUndefined();
      people = [];
      expect(lookup(PERSON)).toBeUndefined();
    } finally {
      stopCrew();
    }
  }));
});

describe('the gateway token request', () => {
  test('carries the thread taint to the Hub as given, and is false with no Hub', () => {
    const sent: unknown[][] = [];
    const live = { sendTokenRequest: (...a: unknown[]) => (sent.push(a), true) };
    const request = tokenRequester(() => live as never);
    expect(request('j', 'i', 'p', ['o/r'], 'write', true)).toBe(true);
    expect(request('j', 'i2', 'p', ['o/r'], 'write', false)).toBe(true);
    expect(sent).toEqual([['j', 'i', 'p', ['o/r'], 'write', true], ['j', 'i2', 'p', ['o/r'], 'write', false]]);
    expect(tokenRequester(() => null)('j', 'i', 'p', [], 'read', true)).toBe(false);
  });
});

describe('machine-side tokens', () => {
  test('a hire token request reaches the Hub as given, and is false with no Hub', () => {
    const sent: unknown[][] = [];
    const live = { sendHireTokenRequest: (...a: unknown[]) => (sent.push(a), true) };
    expect(hireTokenRequester(() => live as never)(HIRE, 3, 'i', 'p', ['o/r'])).toBe(true);
    expect(sent).toEqual([[HIRE, 3, 'i', 'p', ['o/r']]]);
    expect(hireTokenRequester(() => null)(HIRE, 3, 'i', 'p', ['o/r'])).toBe(false);
  });

  test('need no job: after a restart they are asked for under the epoch of a hire at home here, for its owner', async () => {
    const hireId = uuid(77);
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 3, ?)`).run(hireId, JSON.stringify({ state: 'active', homeMachineId: MACHINE, ownerId: PERSON, epoch: 3 }));
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_job WHERE hire_id = ?`).get(hireId)).toEqual({ n: 0 });
    const asked: unknown[][] = [];
    const gw = { hireGrant: async (...a: unknown[]) => (asked.push(a), { token: 'repo-tok', repos: ['o/r'], access: 'read' as const }) };
    const boards: unknown[][] = [];
    const hub = { canStart: () => true, knownEpoch: () => 3, requestBoard: async (...a: unknown[]) => (boards.push(a), { state: 'no-answer' as const }) };
    const tokens = autonomyToken(db, hub, () => MACHINE, () => gw);
    expect(await tokens.repo(hireId, ['o/r'])).toBe('repo-tok');
    expect(await tokens.board(hireId, 16, 'c1')).toEqual({ state: 'no-answer' });
    expect(asked).toEqual([[hireId, 3, PERSON, ['o/r']]]);
    expect(boards).toEqual([[{ hireId, epoch: 3 }, PERSON, false, { op: 'item-list', board: 16, after: 'c1' }]]);
    expect(await autonomyToken(db, hub, () => uuid(9), () => gw).repo(hireId, ['o/r'])).toBeNull();
    expect(await autonomyToken(db, hub, () => MACHINE, () => null).repo(hireId, ['o/r'])).toBeNull();
  });
});

describe('a Hub refusal', () => {
  test('reaches the gateway with its id, why and reason', () => {
    const got: unknown[][] = [];
    forwardRefused({ onRefused: (...a: unknown[]) => void got.push(a) } as never, { type: 'refused', id: 'r1', reason: 'denied', why: 'tainted' });
    expect(got).toEqual([['r1', 'tainted', 'denied']]);
  });
});

describe("a hire's GitHub reach, from the cached hire and role", () => {
  test('carries the role level as given and turns deploys on only when the role says true', () => {
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ann Lee', roleId: 'role-1', products: ['care', 7] }));
    const cases: [Record<string, unknown>, string, boolean][] = [
      [{ githubAccess: 'issues', deploys: true }, 'issues', true],
      [{ githubAccess: 'issues' }, 'issues', false],
      [{ githubAccess: 'write', deploys: true }, 'write', true],
      [{ githubAccess: 'write' }, 'write', false],
      [{ githubAccess: 'write', deploys: 'yes' }, 'write', false],
    ];
    for (const [role, access, deploys] of cases) {
      raw.query(`INSERT OR REPLACE INTO crew_role_cache (role_id, rev, data) VALUES ('role-1', 1, ?)`).run(JSON.stringify(role));
      const got = hireGithub(HIRE);
      expect({ access: got.access, roleWrites: got.roleWrites, products: got.products }).toEqual({ access, roleWrites: { deploys }, products: ['care'] });
      expect(got.branchPrefix).toBe('crew/ann-lee-11111111/');
    }
  });
});

describe("the gateway's gh", () => {
  test.skipIf(process.platform === 'win32')('is the absolute gh off PATH, never the shim that comes first', () => onPlatform('darwin', async () => {
    const shim = path.join(process.cwd(), 'resources', 'crew', 'gh-shim');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-gh-'));
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\n', { mode: 0o755 });
    const realPath = process.env.PATH;
    process.env.PATH = `${shim}${path.delimiter}${bin}`;
    try {
      await crewPrepareDeps({} as never).services({ id: uuid(9), hireId: HIRE } as never, 't', 'r').catch(() => null);
      await gateways.at(-1)!.run(['api', 'user'], {});
      expect(ghStarted.at(-1)).toEqual([path.join(bin, 'gh'), bin]);
    } finally {
      process.env.PATH = realPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }));
});

describe("the gateway's tainted upkeep", () => {
  test.skipIf(process.platform === 'win32')('is on only while a running Hub advertises it', () => onPlatform('darwin', async () => {
    stopCrew();
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ud-'));
    let advertised = true;
    hub = Object.assign(fakeHub(), { has: (feature: string) => advertised && feature === 'tainted-upkeep' });
    startCrew();
    try {
      await crewPrepareDeps({} as never).services({ id: uuid(9), hireId: HIRE } as never, 't', 'r').catch(() => null);
      const upkeep = gateways.at(-1)!.taintedUpkeep!;
      expect(upkeep()).toBe(true);
      advertised = false;
      expect(upkeep()).toBe(false);
      advertised = true;
      stopCrew();
      expect(upkeep()).toBe(false);
    } finally {
      stopCrew();
      fs.rmSync(userData, { recursive: true, force: true });
      userData = '/nonexistent/userData';
    }
  }));
});

describe("the gateway's machine-side token requests", () => {
  test.skipIf(process.platform === 'win32')('reach the running Hub stamped with the epoch given', () => onPlatform('darwin', async () => {
    stopCrew();
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ud-'));
    const sent: unknown[][] = [];
    hub = Object.assign(fakeHub(), { has: () => false, sendHireTokenRequest: (...a: unknown[]) => (sent.push(a), true) });
    startCrew();
    try {
      await crewPrepareDeps({} as never).services({ id: uuid(9), hireId: HIRE } as never, 't', 'r').catch(() => null);
      expect(gateways.at(-1)!.requestHireToken!(HIRE, 3, 'i', PERSON, ['o/r'])).toBe(true);
      expect(sent).toEqual([[HIRE, 3, 'i', PERSON, ['o/r']]]);
    } finally {
      stopCrew();
      fs.rmSync(userData, { recursive: true, force: true });
      userData = '/nonexistent/userData';
    }
  }));
});

describe('gh repo list through the running Crew', () => {
  test.skipIf(process.platform === 'win32')('asks a Hub that lists repos, and its page reaches the hire', () => onPlatform('darwin', async () => {
    const org = 'software-development-llc';
    const asked: unknown[][] = [];
    stopCrew();
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ud-'));
    hub = Object.assign(fakeHub(), {
      has: (feature: string) => feature === 'repo-list',
      sendReposRead(jobId: string, id: string, requestedBy: string) {
        asked.push([jobId, id, requestedBy]);
        setTimeout(() => hub.emit('repos-page', { type: 'repos_page', id, hireId: HIRE, repos: [`${org}/app`, `${org}/api`] }), 0);
        return true;
      },
    });
    const before = gatewayInstances.length;
    startCrew();
    try {
      await crewPrepareDeps({} as never).services({ id: uuid(9), hireId: HIRE } as never, 't', 'r').catch(() => null);
      expect(gatewayInstances.length).toBe(before + 1);
      const token = 'a'.repeat(64);
      const run = { jobId: uuid(9), hireId: HIRE, threadKey: 'chat:owner', requestedBy: PERSON, repos: [], products: ['all'], token };
      const got = await gatewayInstances.at(-1)!.handle(run, { token, args: ['repo', 'list', org] });
      expect(got).toEqual({ code: 0, stdout: `${org}/app\n${org}/api\n`, stderr: '' });
      expect(asked).toEqual([[uuid(9), expect.any(String), PERSON]]);
    } finally {
      stopCrew();
      fs.rmSync(userData, { recursive: true, force: true });
      userData = '/nonexistent/userData';
    }
  }));
});
