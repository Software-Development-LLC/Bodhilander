import { afterEach, describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } }));
const { GithubGateway, NO_OWNER_TOKEN, TAINTED_WRITE_MESSAGE } = await import('../github-gateway');
const { githubTrust } = await import('../../github-trust');
const { liveSettings } = await import('../../live-settings');
const { isTainted, markTainted } = await import('../../taint');
const { NO_WORKFLOWS } = await import('../gh-policy');
import type { GatewayRun, GhResult } from '../github-gateway';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';

const ORG = 'software-development-llc';
const CLEAN = `${ORG}/app`;
let trustAt = 0;

function setup(o: { answer?: boolean; gh?: (args: string[]) => GhResult } = {}) {
  const { db } = crewDb();
  const asks: { jobId: string; requestedBy: string; tainted: boolean; buildId?: string }[] = [];
  const ran: { args: string[]; token: string }[] = [];
  const audits: string[] = [];
  let now = 1_000_000;
  let id = 0;
  const gw: InstanceType<typeof GithubGateway> = new GithubGateway({
    db,
    requestOwnerToken: (jobId, rid, requestedBy, tainted, buildId) => {
      asks.push({ jobId, requestedBy, tainted, ...(buildId ? { buildId } : {}) });
      if (o.answer !== false) queueMicrotask(() => gw.onToken({ type: 'token', id: rid, token: `tok-${asks.length}`, expiresAt: now + 3_600_000, repos: [], scope: 'owner', login: 'ann' }));
      return true;
    },
    run: async (args, env) => {
      ran.push({ args, token: env.GH_TOKEN });
      return o.gh?.(args) ?? { code: 0, stdout: 'ok', stderr: '' };
    },
    sendAudit: (event) => void audits.push(event),
    now: () => now,
    newId: () => uuid(100 + (id += 1)),
  });
  const run: GatewayRun = { jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', requestedBy: PERSON, repos: [], token: 'gw' };
  const gh = (args: string[], input?: string) => gw.handle(run, { token: 'gw', args, ...(input === undefined ? {} : { input }) });
  return { db, gw, run, gh, asks, ran, audits, tick: (ms: number) => (now += ms), tainted: () => isTainted(db, HIRE, 'chat:owner') };
}

const trust = (clean: string[]) => githubTrust.applyTrust({ cleanRepos: clean, at: (trustAt += 1) });

afterEach(() => {
  githubTrust.clear();
  liveSettings.clear();
});

describe('pass-through gh', () => {
  test("runs the hire's argv unchanged with the owner's token, including org-wide search", async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (args.includes('repository') ? { code: 0, stdout: `[{"repository":{"nameWithOwner":"${CLEAN}"}}]`, stderr: '' } : { code: 0, stdout: 'hits', stderr: '' }) });
    const r = await t.gh(['search', 'issues', 'login bug', '--owner', ORG]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('hits');
    expect(t.ran[0]).toEqual({ args: ['search', 'issues', 'login bug', '--owner', ORG], token: 'tok-1' });
    expect(t.asks).toEqual([{ jobId: uuid(1), requestedBy: PERSON, tainted: false }]);
    expect(t.tainted()).toBe(false);
  });

  test('the owner token is reused inside the live reuse window and asked again after it', async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['issue', 'list', '-R', CLEAN]);
    await t.gh(['issue', 'list', '-R', CLEAN]);
    expect(t.asks).toHaveLength(1);
    liveSettings.apply({ type: 'settings', at: 1, entries: [{ scope: 'org', key: 'gateway.tokenReuseMs', value: 1000, defaultValue: 300000, updatedBy: 'x', updatedAt: 1 }] });
    t.tick(400_000);
    await t.gh(['issue', 'list', '-R', CLEAN]);
    expect(t.asks).toHaveLength(2);
  });

  test('with no token from the Hub, nothing runs and the hire is told how the owner fixes it', async () => {
    liveSettings.apply({ type: 'settings', at: 1, entries: [{ scope: 'org', key: 'gateway.tokenWaitMs', value: 5, defaultValue: 20000, updatedBy: 'x', updatedAt: 1 }] });
    const t = setup({ answer: false });
    const r = await t.gh(['issue', 'list', '-R', CLEAN]);
    expect(r).toMatchObject({ code: 1, stderr: `${NO_OWNER_TOKEN}\n` });
    expect(t.ran).toEqual([]);
  });

  test('a refused command never reaches the Hub or gh', async () => {
    const t = setup();
    const r = await t.gh(['workflow', 'run', 'deploy.yml', '-R', CLEAN]);
    expect(r.stderr).toBe(`${NO_WORKFLOWS}\n`);
    expect(t.asks).toEqual([]);
    expect(t.ran).toEqual([]);
  });
});

describe('taint', () => {
  test('a read of a clean org repo leaves the thread clean; any other repo taints it', async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['issue', 'view', '7', '-R', CLEAN]);
    expect(t.tainted()).toBe(false);
    await t.gh(['issue', 'view', '7', '-R', 'someone/public']);
    expect(t.tainted()).toBe(true);
  });

  test('before the Hub sends the clean set, no repo is clean', async () => {
    const t = setup();
    await t.gh(['issue', 'view', '7', '-R', CLEAN]);
    expect(t.tainted()).toBe(true);
  });

  test('no bot or app ever taints: who wrote the text is not looked up at all', async () => {
    trust([CLEAN]);
    const t = setup({ gh: () => ({ code: 0, stdout: '[{"author":{"login":"dependabot[bot]","is_bot":true}}]', stderr: '' }) });
    await t.gh(['pr', 'list', '-R', CLEAN, '--json', 'author']);
    expect(t.ran).toHaveLength(1);
    expect(t.tainted()).toBe(false);
  });

  test('an org-wide search is traced by its companion call, and one hit outside the clean set taints', async () => {
    trust([CLEAN]);
    const hits = (repos: string[]) => () => ({ code: 0, stdout: JSON.stringify(repos.map((r) => ({ repository: { nameWithOwner: r } }))), stderr: '' });
    const clean = setup({ gh: hits([CLEAN]) });
    await clean.gh(['search', 'prs', 'fix', '--owner', ORG]);
    expect(clean.ran.map((r) => r.args.at(-1))).toEqual([ORG, 'repository']);
    expect(clean.tainted()).toBe(false);
    const outside = setup({ gh: hits([CLEAN, `${ORG}/public-site`]) });
    await outside.gh(['search', 'prs', 'fix', '--owner', ORG]);
    expect(outside.tainted()).toBe(true);
  });

  test('a write is refused while the thread is tainted, and runs and is audited when clean', async () => {
    trust([CLEAN]);
    const t = setup();
    const ok = await t.gh(['issue', 'comment', '7', '-R', CLEAN, '--body', 'done']);
    expect(ok.code).toBe(0);
    expect(t.audits).toEqual(['gh.write']);
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    const no = await t.gh(['issue', 'comment', '7', '-R', CLEAN, '--body', 'done']);
    expect(no.stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
    expect(t.audits).toEqual(['gh.write', 'gh.write-refused']);
  });

  test("a tainted thread's token request says so, and a build's carries its build id", async () => {
    trust([CLEAN]);
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.gh(['issue', 'list', '-R', CLEAN]);
    await t.gw.handle({ ...t.run, buildId: uuid(9) }, { token: 'gw', args: ['issue', 'list', '-R', CLEAN] });
    expect(t.asks).toEqual([
      { jobId: uuid(1), requestedBy: PERSON, tainted: true },
      { jobId: uuid(1), requestedBy: PERSON, tainted: true, buildId: uuid(9) },
    ]);
  });
});
