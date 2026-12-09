import { afterEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { RunServiceManager, runGit, gatewayGh, ghCommand, pathWithout } = await import('../services');
const { McpHost, textResult } = await import('../../mcp/host');
const { GithubGateway } = await import('../../gateway/github-gateway');
const { ApproveBroker } = await import('../../approve/broker');
import type { CrewJob } from '../loop';
import type { GatewayRun } from '../../gateway/github-gateway';
import type { SocketFs } from '../sockets';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';

// Runs inside WSL2 on Windows, never natively, so native Windows CI skips it.
const posixOnly = test.skipIf(process.platform === 'win32');

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const job: CrewJob = { id: uuid(1), hireId: HIRE, kind: 'message', epoch: 1, scope: 'owner', requestedBy: PERSON, sender: 'B', text: 'x', attempts: 1 };

/** The real fs, with the socket root moved under a fresh /tmp directory. */
function rootedFs(base: string): SocketFs {
  const at = (p: string) => p.replace(/^\/tmp\/cr-\d+/, base);
  return {
    lstatSync: (p) => fs.lstatSync(at(p)),
    mkdirSync: (p, o) => fs.mkdirSync(at(p), o),
    chmodSync: (p, m) => fs.chmodSync(at(p), m),
    rmSync: (p, o) => fs.rmSync(at(p), o),
  };
}

function setup(products: string[] = [], bodhiApi?: { allowed(hireId: string): boolean; used(job: CrewJob, threadKey: string): void; upstream?: string }) {
  const { db } = crewDb();
  const base = fs.mkdtempSync('/tmp/crs-');
  made.push(base);
  fs.rmSync(base, { recursive: true });
  const host = new McpHost(db, path.join('/tmp', `crs-h-${process.pid}.sock`));
  const gateway = new GithubGateway({ db, requestToken: () => false, run: async () => ({ code: 0, stdout: '', stderr: '' }) });
  const listened: string[] = [];
  const runs: GatewayRun[] = [];
  gateway.listen = async (p, run) => void (listened.push(p), runs.push(run));
  const broker = new ApproveBroker({ db, raiseCard: () => true, park: () => {} });
  const manager = new RunServiceManager({
    host, broker: () => broker, tools: () => ({ tools: () => [], call: async () => textResult('') }), gateway, repos: () => ['acme/app', 'acme/api'],
    github: () => ({ access: 'write' as const, products, roleWrites: { deploys: true }, branchPrefix: 'crew/ann/' }),
    buildClones: (hireId: string, buildId: string) => `/ud/crew/${hireId}/builds/${buildId}/repos`,
    buildRepo: (buildId: string) => (buildId === uuid(2) ? 'acme/api' : null),
    uid: process.getuid!(), execPath: '/app/electron', relayScript: '/app/crew-mcp.js', shimDir: '/app/gh-shim', ...(bodhiApi ? {} : { fsx: rootedFs(base) }), bodhiApi,
  });
  return { host, manager, listened, runs, base, gateway };
}

/** A stand-in for the Bodhi API that records what reached it. */
async function fakeApi(): Promise<{ url: string; seen: Array<{ method?: string; url?: string; host?: string }>; close(): void }> {
  const http = await import('node:http');
  const seen: Array<{ method?: string; url?: string; host?: string }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"sites":["a customer typed this"]}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, seen, close: () => server.close() };
}

async function runIn(cmd: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
}

describe('the Bodhi API proxy', () => {
  posixOnly("an opted-in chat run gets a socket that forwards to the API and taints on each use, from a shell script or a Python file", async () => {
    const api = await fakeApi();
    const used: string[] = [];
    const t = setup([], { allowed: (h) => h === HIRE, used: (j, key) => void used.push(`${j.hireId} ${key}`), upstream: api.url });
    try {
      const run = await t.manager.start(job, 'chat:owner', 'run-1');
      const sock = run.env.CREW_BODHI_API_SOCKET;
      expect(run.sockets).toEqual([expect.stringMatching(/gh/), sock]);
      expect(used).toEqual([]);
      const dir = fs.mkdtempSync('/tmp/crs-api-');
      made.push(dir);
      fs.writeFileSync(path.join(dir, 'sites.sh'), 'curl -s --unix-socket "$CREW_BODHI_API_SOCKET" http://api.gobodhi.com/v1/sites?x=1\n');
      expect(await runIn(['sh', path.join(dir, 'sites.sh')], { CREW_BODHI_API_SOCKET: sock })).toEqual({ code: 0, out: '{"sites":["a customer typed this"]}' });
      expect(used).toEqual([`${HIRE} chat:owner`]);
      fs.writeFileSync(path.join(dir, 'sites.py'), [
        'import os, socket',
        's = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
        's.connect(os.environ["CREW_BODHI_API_SOCKET"])',
        's.sendall(b"GET /v1/residents HTTP/1.1\\r\\nHost: api.gobodhi.com\\r\\nConnection: close\\r\\n\\r\\n")',
        'print(s.makefile("rb").read().decode().split("\\r\\n\\r\\n", 1)[1])',
      ].join('\n'));
      const py = await runIn(['python3', path.join(dir, 'sites.py')], { CREW_BODHI_API_SOCKET: sock });
      expect(py.out).toContain('a customer typed this');
      expect(used).toHaveLength(2);
      expect(api.seen).toEqual([{ method: 'GET', url: '/v1/sites?x=1', host: new URL(api.url).host }, { method: 'GET', url: '/v1/residents', host: new URL(api.url).host }]);
      t.manager.end(job.id);
      expect(fs.existsSync(sock)).toBe(false);
    } finally {
      t.manager.endAll();
      api.close();
    }
  });

  posixOnly('a build, or a hire not opted in, gets no socket', async () => {
    const t = setup([], { allowed: () => false, used: () => {} });
    const run = await t.manager.start(job, 'chat:owner', 'run-1');
    expect(run.env.CREW_BODHI_API_SOCKET).toBeUndefined();
    expect(run.sockets).toHaveLength(1);
    const opted = setup([], { allowed: () => true, used: () => {} });
    const build = await opted.manager.start({ ...job, id: uuid(2), kind: 'build' }, `build:${uuid(2)}`, 'run-2');
    expect(build.env.CREW_BODHI_API_SOCKET).toBeUndefined();
    t.manager.endAll();
    opted.manager.endAll();
  });
});

describe('run services', () => {
  posixOnly("a run's gateway gets the role's writes and branch prefix; a build's also its id and own clones", async () => {
    const t = setup();
    await t.manager.start(job, 'chat:owner', 'run-1');
    await t.manager.start({ ...job, id: uuid(2), kind: 'build' }, `build:${uuid(2)}`, 'run-2');
    expect(t.runs[0]).toMatchObject({ roleWrites: { deploys: true }, branchPrefix: 'crew/ann/' });
    expect(t.runs[0].buildId).toBeUndefined();
    expect(t.runs[0].clonesRoot).toBeUndefined();
    expect(t.runs[1]).toMatchObject({ buildId: uuid(2), clonesRoot: `/ud/crew/${HIRE}/builds/${uuid(2)}/repos`, branchPrefix: 'crew/ann/' });
    t.manager.endAll();
  });

  posixOnly("a build's gateway run names its own repo only, even for a products hire", async () => {
    const t = setup(['care']);
    await t.manager.start(job, 'chat:owner', 'run-1');
    await t.manager.start({ ...job, id: uuid(2), kind: 'build' }, `build:${uuid(2)}`, 'run-2');
    await t.manager.start({ ...job, id: uuid(3), kind: 'build' }, `build:${uuid(3)}`, 'run-3');
    expect(t.runs[0]).toMatchObject({ repos: ['acme/app', 'acme/api'], products: ['care'] });
    expect(t.runs[1].repos).toEqual(['acme/api']);
    expect(t.runs[1].products).toBeUndefined();
    expect(t.runs[2].repos).toEqual([]);
    t.manager.endAll();
  });

  posixOnly('a run gets a private 0700 directory, its gateway socket, the MCP relay and the shim env; all of it ends with the run', async () => {
    const t = setup();
    const s = await t.manager.start(job, 'chat:owner', 'run-1');
    const uid = process.getuid!();
    expect(s.sockets).toHaveLength(1);
    expect(s.sockets[0]).toMatch(new RegExp(`^/tmp/cr-${uid}/[a-z2-7]{8}/gh.sock$`));
    expect(t.listened).toEqual(s.sockets);
    const dir = path.join(t.base, path.basename(path.dirname(s.sockets[0])));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(t.base).mode & 0o777).toBe(0o700);
    const approve = s.mcpServers('/run/mcp-owner.token').crew_approve as { command: string; args: string[]; env: Record<string, string> };
    expect(approve.args.slice(2)).toEqual(['/app/electron', '/app/crew-mcp.js', 'approve', '/run/mcp-owner.token']);
    expect(approve.env.CREW_MCP_SOCKET).toBe(t.host.socketPath);
    expect(s.mcpToken).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(approve)).not.toContain(s.mcpToken);
    expect(s.env).toMatchObject({ CREW_GH_SOCKET: s.sockets[0], CREW_NODE: '/app/electron', CREW_GH_SHIM_JS: '/app/gh-shim/gh-shim.js', CREW_REAL_GIT: '/usr/bin/git' });
    expect(s.env.CREW_GH_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(s.env.CREW_GH_TOKEN).not.toBe(s.mcpToken);
    expect(t.host.registered(job.id)).toBe(true);
    t.manager.end(job.id);
    expect(t.host.registered(job.id)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(t.base)).toBe(true);
  });

  posixOnly("the approve broker sees the run's writable roots only once they are handed over", async () => {
    const t = setup();
    const seen: { writable?: () => unknown }[] = [];
    const broker = (t.manager as unknown as { deps: { broker: () => { handler: (run: unknown) => unknown } } }).deps.broker();
    const handler = broker.handler.bind(broker);
    broker.handler = (run) => (seen.push(run as { writable?: () => unknown }), handler(run));
    const s = await t.manager.start(job, 'chat:owner', 'run-1');
    expect(seen[0].writable?.()).toBeNull();
    s.setWritable?.({ allow: ['/hire/owner'], deny: ['/hire/owner/.claude'] });
    expect(seen[0].writable?.()).toEqual({ allow: ['/hire/owner'], denyFolded: ['/hire/owner/.claude'] });
    t.manager.endAll();
  });

  posixOnly('two runs of one job in a row get different directories', async () => {
    const t = setup();
    const a = await t.manager.start(job, 'chat:owner', 'run-1');
    const b = await t.manager.start({ ...job, id: uuid(2) }, 'chat:owner', 'run-2');
    expect(path.dirname(a.sockets[0])).not.toBe(path.dirname(b.sockets[0]));
    t.manager.endAll();
  });
});

describe.skipIf(process.platform === 'win32')('runGit', () => {
  const found = (...files: string[]) => (f: string) => files.includes(f);

  test("the run's git is the first one on PATH past the shim, not always the system stub", () => {
    expect(runGit('/app/gh-shim:/opt/homebrew/bin:/usr/bin', ['/app/gh-shim'], found('/app/gh-shim/git', '/opt/homebrew/bin/git', '/usr/bin/git'))).toBe('/opt/homebrew/bin/git');
  });

  test('a git under a skipped folder or a relative PATH entry is passed over', () => {
    expect(runGit('bin:/Users/me/.local/bin:/usr/local/bin', ['/Users/me'], found('bin/git', '/Users/me/.local/bin/git', '/usr/local/bin/git'))).toBe('/usr/local/bin/git');
  });

  test('with no git on PATH the system one is used', () => {
    expect(runGit(undefined, [], found())).toBe('/usr/bin/git');
    expect(runGit('/nowhere', [], found())).toBe('/usr/bin/git');
  });
});

describe.skipIf(process.platform === 'win32')('gatewayGh', () => {
  const found = (...files: string[]) => (f: string) => files.includes(f);
  const SHIM = '/Applications/Bodhilander.app/Contents/Resources/crew/gh-shim';

  test('the gateway never runs the shim it serves, even first on PATH', () => {
    expect(gatewayGh('gh', `${SHIM}:/usr/local/bin:/usr/bin`, [SHIM], found(`${SHIM}/gh`, '/usr/local/bin/gh'))).toBe('/usr/local/bin/gh');
  });

  test('with only the shim and system folders on PATH, the Homebrew gh is found', () => {
    expect(gatewayGh('gh', `${SHIM}:/usr/bin:/bin:/usr/sbin:/sbin`, [SHIM], found(`${SHIM}/gh`, '/opt/homebrew/bin/gh', '/usr/local/bin/gh'))).toBe('/opt/homebrew/bin/gh');
    expect(gatewayGh('gh', `${SHIM}:/usr/bin`, [SHIM], found(`${SHIM}/gh`, '/usr/local/bin/gh'))).toBe('/usr/local/bin/gh');
  });

  test('a configured path is used as given, unless it is the shim', () => {
    expect(gatewayGh('/custom/gh', SHIM, [SHIM], found())).toBe('/custom/gh');
    expect(gatewayGh(`${SHIM}/gh`, SHIM, [SHIM], found(`${SHIM}/gh`, '/opt/homebrew/bin/gh'))).toBe('/opt/homebrew/bin/gh');
  });

  test('with no gh anywhere there is no answer', () => {
    expect(gatewayGh('gh', `${SHIM}:/usr/bin`, [SHIM], found(`${SHIM}/gh`))).toBeNull();
  });

  test("the PATH gh runs under leaves out the shim's folder", () => {
    expect(pathWithout(`${SHIM}:/usr/bin:${SHIM}/:/bin`, [SHIM])).toBe('/usr/bin:/bin');
    expect(pathWithout(undefined, [SHIM])).toBe('');
    expect(pathWithout(`.:bin:${SHIM}:/usr/bin`, [SHIM])).toBe('/usr/bin');
  });
});

describe.skipIf(process.platform === 'win32')('ghCommand', () => {
  const SHIM = '/app/gh-shim';
  const found = (...files: string[]) => (f: string) => files.includes(f);

  test('on a Mac the gateway runs the gh outside the shim, under a PATH without it', () => {
    expect(ghCommand('gh', `${SHIM}:/usr/bin`, SHIM, 'darwin', found(`${SHIM}/gh`, '/opt/homebrew/bin/gh'))).toEqual({ bin: '/opt/homebrew/bin/gh', path: '/usr/bin' });
  });

  test('with no gh found it runs the configured name, which fails loudly rather than finding the shim', () => {
    expect(ghCommand('gh', `${SHIM}:/usr/bin`, SHIM, 'darwin', found(`${SHIM}/gh`))).toEqual({ bin: 'gh', path: '/usr/bin' });
  });

  test('on Windows the shim is never on PATH, so gh and PATH are as configured', () => {
    expect(ghCommand('gh', 'C:\\bin', SHIM, 'win32', found())).toEqual({ bin: 'gh', path: 'C:\\bin' });
  });
});
