import { afterAll, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-main-tools-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const userData = path.join(base, 'userData');
const configDir = path.join(base, 'claude-accounts', 'a1', '.claude');
fs.mkdirSync(configDir, { recursive: true });

mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
mock.module('electron', () => ({
  app: { getPath: () => userData, getAppPath: () => process.cwd(), isPackaged: false },
  Notification: class {
    show() {}
  },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' },
  shell: { openExternal: async () => {} },
}));
const { crewDb, HIRE } = await import('./crew-db');
const { db, raw } = crewDb();
mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../../repositories/accounts', () => ({ getAllAccounts: () => [{ id: 'a1', label: 'Work', email: 'crew@example.com', configDir }] }));
mock.module('../../run-engine/machine-config', () => ({ claudePath: () => 'claude', ghPath: () => 'gh' }));

const sentFiles: { jobId: string; name: string }[] = [];
const edits: Record<string, unknown>[] = [];
const MADE_ROUTINE = '99999999-9999-4999-8999-999999999999';
const features: string[] = [];
const cardsSent: Record<string, unknown>[] = [];
const messagesSent: Record<string, unknown>[] = [];
const tokenAsks: { id: string; repos: string[]; extra: unknown }[] = [];
const boardAsks: unknown[][] = [];
const hub = Object.assign(new EventEmitter(), {
  canStart: () => true, sendReply: () => true, sendUsage: () => true, sendAudit: () => 'a',
  has: (f: string) => features.includes(f),
  products: () => null,
  directory: () => null,
  owner: () => null,
  sendCard: (_jobId: string, raise: Record<string, unknown>) => (cardsSent.push(raise), true),
  sendMessage: (_jobId: string, send: Record<string, unknown>) => (messagesSent.push(send), true),
  sendTokenRequest: (_jobId: string, id: string, _by: string, repos: string[], _access: string, _tainted: boolean, extra: unknown) => (tokenAsks.push({ id, repos, extra }), true),
  requestBoard: async (...a: unknown[]) => (boardAsks.push(a), { state: 'no-answer' }),
  getStatus: () => 'online',
  sendEdit: (edit: Record<string, unknown>) => {
    edits.push(edit);
    setTimeout(() => hub.emit('edit-result', { type: 'edit_result', id: edit.id, result: 'applied', objectId: MADE_ROUTINE }), 0);
    return String(edit.id);
  },
  sendFile: async (jobId: string, file: { name: string }) => (sentFiles.push({ jobId, name: file.name }), { state: 'ack' }),
});
mock.module('../hub-service', () => ({
  startCrewHub: () => hub,
  stopCrewHub: () => {},
  getCrewHub: () => hub,
  setCrewInterrupt: () => {},
  setCrewHubReplaced: () => {},
}));
const realHost = { ...(await import('../mcp/host')) };
mock.module('../mcp/host', () => ({
  ...realHost,
  hostSocketPath: () => path.join(base, 'host.sock'),
  McpHost: class {
    ready = async () => true;
    close() {}
  },
}));
type ToolsFactory = (job: { id: string; hireId: string; scope: 'owner' | 'circle' }, threadKey: string) => {
  call(name: string, args: Record<string, unknown>): Promise<{ content: { text: string }[]; isError?: boolean }>;
};
let tools: ToolsFactory | null = null;
let servicesDeps: Record<string, (...a: string[]) => unknown> | null = null;
class ServicesNotReady extends Error {}
mock.module('../run/services', () => ({
  ServicesNotReady,
  RunServiceManager: class {
    constructor(deps: { tools: ToolsFactory }) {
      tools = deps.tools;
      servicesDeps = deps as unknown as Record<string, (...a: string[]) => unknown>;
    }
    start = async () => ({});
    endAll() {}
  },
}));

// The real ones would kill this machine's runs and empty its socket root.
const realReap = { ...(await import('../run/reap')) };
const realSockets = { ...(await import('../run/sockets')) };
mock.module('../run/reap', () => ({ ...realReap, reapLeftoverRuns: () => 0 }));
mock.module('../run/sockets', () => ({ ...realSockets, sweepRunDirs: async () => 0 }));

const { startCrew, stopCrew, crewPrepareDeps, checkLogFor } = await import('../crew-main');
const { isTainted } = await import('../taint');
const { hirePaths } = await import('../run/scope');
const { markTainted } = await import('../taint');

const ROLE_MD = '---\nrole: researcher\nfetchHosts:\n  - docs.github.com\n---\n# Researcher\n';

describe('Crew tools as the main process builds them', () => {
  test('send_file and web_fetch reach a run with their production deps', async () => {
    raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ roleId: 'researcher', accountRef: { label: 'Work', email: 'crew@example.com' } }));
    raw.query(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('researcher', 1, ?)`).run(JSON.stringify({ role: 'researcher', roleMd: ROLE_MD }));
    const paths = hirePaths(userData, HIRE);
    fs.mkdirSync(paths.owner, { recursive: true });
    fs.writeFileSync(path.join(paths.owner, 'report.md'), 'the report');

    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    startCrew();
    try {
      const job = { id: 'job-1', hireId: HIRE, scope: 'owner' as const };
      await crewPrepareDeps({} as never).services(job as never, 'thread-1', 'run-1');
      expect(tools).not.toBeNull();
      const server = (tools as ToolsFactory)(job, 'thread-1');

      const sent = await server.call('send_file', { path: 'report.md', recipient: 'someone@example.com' });
      expect(sent.content[0].text).toStartWith('Sent report.md.');
      expect(sentFiles).toEqual([{ jobId: 'job-1', name: 'report.md' }]);

      const fetched = await server.call('web_fetch', { url: 'https://10.0.0.1/' });
      expect(fetched).toMatchObject({ isError: true, content: [{ text: '10.0.0.1 is not a public address.' }] });

      markTainted(db, HIRE, 'thread-1', 'message');
      const held = await server.call('web_fetch', { url: 'https://example.com/' });
      expect(held.content[0].text).toBe('This run has read untrusted content, so it can only fetch from docs.github.com.');
    } finally {
      stopCrew();
      if (real) Object.defineProperty(process, 'platform', real);
    }
  });

  test("routines add reaches the Hub through the Routines panel's edit, and names the routine the Hub made", async () => {
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ ownerId: 'owner-1', ownerTimezone: 'America/Chicago' }));
    raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES ('job-2', ?, 1, 'owner', 'owner-1', 'hi')`).run(HIRE);
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    startCrew();
    try {
      const job = { id: 'job-2', hireId: HIRE, scope: 'owner' as const };
      await crewPrepareDeps({} as never).services(job as never, 'thread-2', 'run-2');
      const added = await (tools as ToolsFactory)(job, 'thread-2').call('routines', { action: 'add', cron: '0 7 * * 1-5', task: 'Triage the board.' });
      expect(edits).toEqual([
        { id: expect.any(String), op: 'create', kind: 'routine', hireId: HIRE, fields: { cron: '0 7 * * 1-5', timezone: 'America/Chicago', prompt: 'Triage the board.' } },
      ]);
      expect(added.isError).toBeUndefined();
      expect(added.content[0].text).toStartWith(`Routine ${MADE_ROUTINE} added: "Triage the board.".`);
    } finally {
      stopCrew();
      if (real) Object.defineProperty(process, 'platform', real);
    }
  });
});

const ORG = 'software-development-llc';
const ENGINEER_MD = '---\nrole: engineer\n---\n# Engineer\n';

describe('the work tools as the main process wires them', () => {
  const BUILD = '77777777-7777-4777-8777-777777777777';
  async function engineer(jobId: string) {
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ann Lee', roleId: 'engineer', repos: [`${ORG}/app`], ownerId: 'owner-1' }));
    raw.query(`INSERT OR REPLACE INTO crew_role_cache (role_id, rev, data) VALUES ('engineer', 1, ?)`).run(JSON.stringify({ role: 'engineer', roleMd: ENGINEER_MD, githubAccess: 'write', approvesPrs: true, deploys: true }));
    raw.query(`INSERT OR IGNORE INTO crew_job (id, hire_id, epoch, scope, requested_by, text) VALUES (?, ?, 1, 'owner', 'owner-1', 'hi')`).run(jobId, HIRE);
    const job = { id: jobId, hireId: HIRE, scope: 'owner' as const };
    await crewPrepareDeps({} as never).services(job as never, `t-${jobId}`, `r-${jobId}`);
    return (tools as ToolsFactory)(job, `t-${jobId}`);
  }
  async function withCrew(fn: () => Promise<void>) {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    features.splice(0, features.length, 'repo-grant', 'people', 'needs-you', 'build', 'check-logs');
    startCrew();
    try {
      await fn();
    } finally {
      stopCrew();
      if (real) Object.defineProperty(process, 'platform', real);
    }
  }

  test('request_repos, ask_person and raise_needs_you reach the Hub once it has the feature', () =>
    withCrew(async () => {
      const server = await engineer('job-w1');
      expect((await server.call('request_repos', { repos: ['lib'], why: 'the fix spans it' })).isError).toBeUndefined();
      expect(cardsSent.at(-1)).toMatchObject({ kind: 'grant', payload: { repos: [`${ORG}/lib`], why: 'the fix spans it' } });
      expect((await server.call('ask_person', { person: 'Bo Diaz', ask: 'Which env?' })).isError).toBeUndefined();
      expect(messagesSent.at(-1)).toMatchObject({ recipient: 'Bo Diaz', ask: true, text: 'Which env?' });
      expect((await server.call('raise_needs_you', { title: 'Sign the vendor form' })).isError).toBeUndefined();
      expect(cardsSent.at(-1)).toMatchObject({ kind: 'needs_you', payload: { title: 'Sign the vendor form', detail: '' } });
    }));

  test("start_build reads the role's write access and repos, and raises a build card", () =>
    withCrew(async () => {
      const server = await engineer('job-w2');
      const out = await server.call('start_build', { repo: 'app', issue: 12, why: 'the owner asked' });
      expect(out.isError).toBeUndefined();
      expect(cardsSent.at(-1)).toMatchObject({ kind: 'build', payload: { repo: `${ORG}/app`, issue: 12, why: 'the owner asked' } });
    }));

  test("read_check_log asks the Hub for a logs token through the gateway and passes on the Hub's refusal", () =>
    withCrew(async () => {
      const server = await engineer('job-w3');
      const asked = server.call('read_check_log', { repo: 'app', prNumber: 4 });
      for (let i = 0; i < 20 && tokenAsks.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
      expect(tokenAsks.at(-1)).toMatchObject({ repos: [`${ORG}/app`], extra: { logs: true } });
      hub.emit('refused', { type: 'refused', id: tokenAsks.at(-1)?.id, reason: 'scope', why: 'The Crew GitHub App does not have Actions: read' });
      expect(await asked).toMatchObject({ isError: true, content: [{ text: 'The Crew GitHub App does not have Actions: read' }] });
      const outside = await server.call('read_check_log', { repo: 'other', prNumber: 4 });
      expect(outside.content[0].text).toBe(`${ORG}/other is not one of your repos.`);
    }));

  test("a run's gateway asks the live Hub for board pages under the run's job", () =>
    withCrew(async () => {
      await engineer('job-w5');
      const gw = (servicesDeps as Record<string, unknown>).gateway as { deps: { requestBoard?: (...a: unknown[]) => Promise<unknown> } };
      const request = { op: 'item-list', board: 16 };
      expect(await gw.deps.requestBoard?.('job-w5', 'owner-1', false, request)).toEqual({ state: 'no-answer' });
      expect(boardAsks).toEqual([[{ jobId: 'job-w5' }, 'owner-1', false, request]]);
    }));

  test("a run's gateway gets the role's writes and the hire's branch prefix; a build gets its own clones and handbook", () =>
    withCrew(async () => {
      await engineer('job-w4');
      const deps = servicesDeps as Record<string, (...a: string[]) => unknown>;
      expect(deps.github(HIRE)).toEqual({ products: [], boards: [], access: 'write', roleWrites: { deploys: true }, branchPrefix: 'crew/ann-lee-11111111/' });
      expect(deps.buildClones(HIRE, BUILD)).toBe(path.join(hirePaths(userData, HIRE).root, 'builds', BUILD, 'repos'));
      expect(deps.buildRepo(BUILD)).toBeNull();
      raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by) VALUES (?, ?, ?, 12, 'owner-1')`).run(BUILD, HIRE, `${ORG}/app`);
      expect(deps.buildRepo(BUILD)).toBe(`${ORG}/app`);
      const handbook = crewPrepareDeps({} as never).buildHandbook?.(HIRE, BUILD) ?? '';
      expect(handbook).toStartWith(`# Build of ${ORG}/app#12`);
      expect(handbook).toContain('crew/ann-lee-11111111/12-<slug>');
      expect(handbook).toContain('/bodhi:team-up');
      expect(crewPrepareDeps({} as never).buildPlugin).toBeFunction();
      const md = crewPrepareDeps({} as never).handbook(HIRE);
      expect(md).toContain('`start_build`');
      expect(md).toContain('`crew/ann-lee-11111111/<issue>-<slug>`');
    }));
});

describe('read_check_log taint', () => {
  const API = `https://api.github.com/repos/${ORG}/app/actions/jobs/5`;
  const fetchLog = async (url: string) =>
    url === API ? new Response(JSON.stringify({ id: 5, name: 'test', conclusion: 'failure' })) : url === `${API}/logs` ? new Response('##[error]boom') : new Response('', { status: 404 });
  const seedHire = () => {
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ann Lee', roleId: 'engineer', repos: [`${ORG}/app`], ownerId: 'owner-1' }));
    raw.query(`INSERT OR REPLACE INTO crew_role_cache (role_id, rev, data) VALUES ('engineer', 1, ?)`).run(JSON.stringify({ role: 'engineer', roleMd: ENGINEER_MD, githubAccess: 'write' }));
  };
  const job = { id: 'job-cl', hireId: HIRE, scope: 'owner' as const };
  const asked: [string, number, string][] = [];
  const read = (own: boolean, thread: string, verdict: () => Promise<string | null> = async () => null) => {
    const gw = {
      logsToken: async () => 'tok',
      isOwnRepo: async (_r: string, t: string) => own && t === 'tok',
      ciJobVerdict: (r: string, j: number, t: string) => (asked.push([r, j, t]), verdict()),
    };
    return checkLogFor(db, job as never, thread, { repo: `${ORG}/app`, jobId: 5 }, gw as never, fetchLog);
  };

  test("a log from a private org repo leaves the thread clean; any other repo's taints it before the text is returned", async () => {
    seedHire();
    expect((await read(true, 'chat:clean')).ok).toBe(true);
    expect(isTainted(db, HIRE, 'chat:clean')).toBe(false);
    expect((await read(false, 'chat:outside')).ok).toBe(true);
    expect(isTainted(db, HIRE, 'chat:outside')).toBe(true);
  });

  test("a build reads logs from its own repo only, never the hire's other repos or products", async () => {
    raw.query(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, ?)`).run(HIRE, JSON.stringify({ name: 'Ann Lee', roleId: 'engineer', repos: [`${ORG}/app`, `${ORG}/other`], products: ['care'] }));
    raw.query(`INSERT OR REPLACE INTO crew_role_cache (role_id, rev, data) VALUES ('engineer', 1, ?)`).run(JSON.stringify({ role: 'engineer', roleMd: ENGINEER_MD, githubAccess: 'write' }));
    raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES ('job-bl', ?, 'build', 1, 'owner', 'owner-1', 'b')`).run(HIRE);
    raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by) VALUES ('job-bl', ?, ?, 12, 'owner-1')`).run(HIRE, `${ORG}/App`);
    const gw = { logsToken: async () => 'tok', isOwnRepo: async () => true, ciJobVerdict: async () => null };
    const ask = (j: string, repo: string) => checkLogFor(db, { id: j, hireId: HIRE, scope: 'owner' } as never, 'chat:b', { repo, jobId: 5 }, gw as never, fetchLog);
    for (const repo of [`${ORG}/other`, `${ORG}/elsewhere`]) expect(await ask('job-bl', repo)).toEqual({ ok: false, reason: `${repo} is not one of your repos.` });
    expect((await ask('job-bl', `${ORG}/app`)).ok).toBe(true);
    expect(JSON.stringify(await ask('job-cl', `${ORG}/elsewhere`))).not.toContain('not one of your repos');
  });

  test('a log from a run a bot started, or whose run cannot be checked, taints though the repo is the org own', async () => {
    seedHire();
    asked.length = 0;
    expect((await read(true, 'chat:bot', async () => 'bot')).ok).toBe(true);
    expect(asked).toEqual([[`${ORG}/app`, 5, 'tok']]);
    expect(isTainted(db, HIRE, 'chat:bot')).toBe(true);
    expect((await read(true, 'chat:fail', () => Promise.reject(new Error('down')))).ok).toBe(true);
    expect(isTainted(db, HIRE, 'chat:fail')).toBe(true);
    expect((await read(true, 'chat:person', async () => null)).ok).toBe(true);
    expect(isTainted(db, HIRE, 'chat:person')).toBe(false);
  });
});
