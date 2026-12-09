import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } }));
const { MERGE_MOVED, NO_DEPLOY_BASE } = await import('../gh-policy');
const { CLONE_TAINTED_MESSAGE, FAILED_OUTSIDE_READ, NAME_THE_REPO, WRITE_OUTPUT_WITHHELD, GithubGateway, ISSUES_ONLY_MESSAGE, runGh, NO_OWNER_TOKEN, TAINTED_WRITE_MESSAGE, TOKEN_NOT_ASKED, WRITE_MESSAGE } = await import('../github-gateway');
const { githubTrust } = await import('../../github-trust');
const { liveSettings } = await import('../../live-settings');
const { clonePushTainted, isTainted, markClonesWritten, markTainted } = await import('../../taint');
const { NO_ADMIN_MERGE, NO_DOT_PATH, NO_WORKFLOWS, THREAD_QUERY } = await import('../gh-policy');
import type { GatewayRun, GhResult } from '../github-gateway';
import type { GitDeps } from '../git-relay';
import { hostGit } from '../git-exec';
import { hirePaths } from '../../run/scope';
import { HIRE, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import type { RoleGithubAccess, TokenFrame } from '../../protocol';

const ORG = 'software-development-llc';
const CLEAN = `${ORG}/app`;
let trustAt = 0;

function setup(o: { answer?: boolean; gh?: (args: string[]) => GhResult; thread?: (args: string[]) => GhResult; git?: GitDeps; access?: RoleGithubAccess | null; expiresIn?: number; scope?: 'owner' | null } = {}) {
  const { db } = crewDb();
  const asks: { jobId: string; requestedBy: string; buildId?: string }[] = [];
  const ran: { args: string[]; token: string; hireId?: string }[] = [];
  const envs: Record<string, string>[] = [];
  const audits: string[] = [];
  let now = 1_000_000;
  let id = 0;
  const gw: InstanceType<typeof GithubGateway> = new GithubGateway({
    db,
    requestOwnerToken: (jobId, rid, requestedBy, buildId) => {
      asks.push({ jobId, requestedBy, ...(buildId ? { buildId } : {}) });
      const n = asks.length;
      const scope = o.scope === null ? {} : { scope: 'owner' as const };
      if (o.answer !== false) queueMicrotask(() => gw.onToken({ type: 'token', id: rid, token: `tok-${n}`, expiresAt: now + (o.expiresIn ?? 3_600_000), repos: [], ...scope, login: 'ann' } as TokenFrame));
      return true;
    },
    run: async (args, env, _input, hireId) => {
      ran.push({ args, token: env.GH_TOKEN, ...(hireId ? { hireId } : {}) });
      envs.push({ ...env });
      if (isTrace(args)) return o.thread?.(args) ?? thread();
      return o.gh?.(args) ?? { code: 0, stdout: 'ok', stderr: '' };
    },
    sendAudit: (event) => void audits.push(event),
    ...(o.git ? { git: o.git } : {}),
    now: () => now,
    newId: () => uuid(100 + (id += 1)),
  });
  const access = o.access === null ? {} : { access: o.access ?? 'write' };
  const run: GatewayRun = { jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', requestedBy: PERSON, repos: [], token: 'gw', ...access };
  const gh = (args: string[], input?: string) => gw.handle(run, { token: 'gw', args, ...(input === undefined ? {} : { input }) });
  return { db, gw, run, gh, asks, ran, envs, audits, tick: (ms: number) => (now += ms), tainted: () => isTainted(db, HIRE, 'chat:owner') };
}

const isTrace = (args: string[]) => args.includes(`query=${THREAD_QUERY}`);
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });
const isCompanion = (args: string[]) => args.some((a) => a.split(',').includes('repository'));
const hit = (repo: string, role = 'MEMBER', author: Record<string, unknown> = { login: 'ann', type: 'User' }) => ({ repository: { nameWithOwner: repo }, authorAssociation: role, author });
const thread = (o: { role?: string; ref?: string } = {}): GhResult => ({
  code: 0,
  stderr: '',
  stdout: JSON.stringify({
    data: {
      repository: {
        issueOrPullRequest: {
          __typename: 'Issue',
          authorAssociation: 'MEMBER',
          author: { __typename: 'User' },
          comments: page([{ authorAssociation: o.role ?? 'MEMBER', author: { __typename: 'User' } }]),
          timelineItems: page(o.ref ? [{ __typename: 'CrossReferencedEvent', source: { __typename: 'Issue', repository: { nameWithOwner: o.ref } } }] : []),
        },
      },
    },
  }),
});

const trust = (clean: string[]) => githubTrust.applyTrust({ cleanRepos: clean, at: (trustAt += 1) });

afterEach(() => {
  githubTrust.clear();
  liveSettings.clear();
});

describe('pass-through gh', () => {
  test("runs the hire's argv unchanged with the owner's token, including org-wide search", async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (isCompanion(args) ? { code: 0, stdout: JSON.stringify([hit(CLEAN)]), stderr: '' } : { code: 0, stdout: 'hits', stderr: '' }) });
    const r = await t.gh(['search', 'issues', 'login bug', '--owner', ORG]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('hits');
    expect(t.ran[0]).toEqual({ args: ['search', 'issues', 'login bug', '--owner', ORG], token: 'tok-1', hireId: HIRE });
    expect(t.asks).toEqual([{ jobId: uuid(1), requestedBy: PERSON }]);
    expect(t.tainted()).toBe(false);
  });

  test("gh gets the token, a throwaway config dir that is gone afterwards, no prompts, and nothing of the app's env", async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    const [env] = t.envs;
    expect(Object.keys(env).sort()).toEqual(['GH_CONFIG_DIR', 'GH_PROMPT_DISABLED', 'GH_TOKEN', 'NO_COLOR']);
    expect(env.GH_PROMPT_DISABLED).toBe('1');
    expect(fs.existsSync(env.GH_CONFIG_DIR)).toBe(false);
  });

  test('the owner token is reused inside the live reuse window and asked again after it', async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.asks).toHaveLength(1);
    liveSettings.apply({ type: 'settings', at: 1, entries: [{ scope: 'org', key: 'gateway.tokenReuseMs', value: 1000, defaultValue: 300000, updatedBy: 'x', updatedAt: 1 }] });
    t.tick(400_000);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.asks).toHaveLength(2);
  });

  test('with no token from the Hub, nothing runs and the hire is told how the owner fixes it', async () => {
    liveSettings.apply({ type: 'settings', at: 1, entries: [{ scope: 'org', key: 'gateway.tokenWaitMs', value: 5, defaultValue: 20000, updatedBy: 'x', updatedAt: 1 }] });
    const t = setup({ answer: false });
    const r = await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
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
    await t.gh(['pr', 'list', '-R', CLEAN, '--json', 'number,labels']);
    expect(t.ran).toHaveLength(1);
    expect(t.tainted()).toBe(false);
  });

  test('an org-wide search is traced by its companion call, and one hit outside the clean set taints', async () => {
    trust([CLEAN]);
    const hits = (repos: string[]) => () => ({ code: 0, stdout: JSON.stringify(repos.map((r) => hit(r))), stderr: '' });
    const clean = setup({ gh: hits([CLEAN]) });
    await clean.gh(['search', 'prs', 'fix', '--owner', ORG]);
    expect(clean.ran.map((r) => r.args.at(-1))).toEqual([ORG, 'repository,authorAssociation,author']);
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

  test('a thread tainted while its write waits for the grant is refused, and gh never runs', async () => {
    trust([CLEAN]);
    const t = setup({ answer: false });
    const pending = t.gh(['issue', 'comment', '7', '-R', CLEAN, '--body', 'done']);
    while (t.asks.length === 0) await new Promise((r) => setTimeout(r, 0));
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    t.gw.onToken({ type: 'token', id: uuid(101), token: 'late', expiresAt: 1_000_000 + 3_600_000, repos: [], scope: 'owner', login: 'ann' });
    expect((await pending).stderr).toBe(`${TAINTED_WRITE_MESSAGE}\n`);
    expect(t.ran).toEqual([]);
    expect(t.audits).toEqual(['gh.write-refused']);
  });

  test('a token that arrives inside its expiry margin is refused, never used once', async () => {
    trust([CLEAN]);
    for (const expiresIn of [-1, 30_000]) {
      const t = setup({ expiresIn });
      const r = await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
      expect(r.stderr).toBe(`${NO_OWNER_TOKEN}\n`);
      expect(t.ran).toEqual([]);
    }
  });

  test("a tainted thread asks for the owner token like a clean one, and a build's carries its build id", async () => {
    trust([CLEAN]);
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    await t.gw.handle({ ...t.run, buildId: uuid(9) }, { token: 'gw', args: ['issue', 'list', '-R', CLEAN, '--json', 'number'] });
    expect(t.asks).toEqual([
      { jobId: uuid(1), requestedBy: PERSON },
      { jobId: uuid(1), requestedBy: PERSON, buildId: uuid(9) },
    ]);
  });
});

describe('owner token', () => {
  test('one token serves a requester until the expiry margin, and another requester or a build asks again; a taint does not', async () => {
    trust([CLEAN]);
    const t = setup({ expiresIn: 90_000 });
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    t.tick(20_000);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.ran.map((r) => r.token)).toEqual(['tok-1', 'tok-1']);
    t.tick(15_000);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.ran.at(-1)?.token).toBe('tok-2');
    await t.gw.handle({ ...t.run, requestedBy: uuid(77) }, { token: 'gw', args: ['issue', 'list', '-R', CLEAN, '--json', 'number'] });
    await t.gw.handle({ ...t.run, buildId: uuid(9) }, { token: 'gw', args: ['issue', 'list', '-R', CLEAN, '--json', 'number'] });
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.asks).toHaveLength(4);
    expect(t.ran.map((r) => r.token)).toEqual(['tok-1', 'tok-1', 'tok-2', 'tok-3', 'tok-4', 'tok-2']);
  });

  const BAD_CREDENTIALS: GhResult = { code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)\n' };

  test('a revoked token is dropped, a fresh one asked for once, and the read run once more with it', async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (t.ran.at(-1)?.token === 'tok-1' ? BAD_CREDENTIALS : { code: 0, stdout: 'ok', stderr: '' }) });
    const r = await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(r.code).toBe(0);
    expect(t.ran.map((x) => x.token)).toEqual(['tok-1', 'tok-2']);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.asks).toHaveLength(2);
    expect(t.ran.at(-1)?.token).toBe('tok-2');
  });

  test('a write and its merge-base lookup retry a revoked token the same way', async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (t.ran.at(-1)?.token === 'tok-1' ? BAD_CREDENTIALS : args.includes('baseRefName,headRefOid') ? { code: 0, stdout: JSON.stringify({ baseRefName: 'feat/x', headRefOid: 'a'.repeat(40) }), stderr: '' } : { code: 0, stdout: 'merged', stderr: '' }) });
    const r = await t.gh(['pr', 'merge', '5', '-R', CLEAN, '--squash']);
    expect(r.code).toBe(0);
    expect(t.ran.map((x) => x.token)).toEqual(['tok-1', 'tok-2', 'tok-2', 'tok-2']);
    expect(t.asks).toHaveLength(2);
  });

  test('bad credentials twice is retried only once, and any other failure not at all', async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (args.includes('view') ? BAD_CREDENTIALS : { code: 1, stdout: '', stderr: 'HTTP 404: Not Found\n' }) });
    const r = await t.gh(['issue', 'view', '7', '-R', CLEAN]);
    expect(r.code).toBe(1);
    expect(t.ran.map((x) => x.token)).toEqual(['tok-1', 'tok-2']);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.ran.map((x) => x.token)).toEqual(['tok-1', 'tok-2', 'tok-2']);
    expect(t.asks).toHaveLength(2);
  });

  test("a token frame without scope 'owner' is dropped at once, and the run gets no token", async () => {
    const t = setup({ scope: null });
    const r = await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(r).toMatchObject({ code: 1, stderr: `${NO_OWNER_TOKEN}\n` });
    expect(t.asks).toHaveLength(1);
    expect(t.ran).toEqual([]);
  });

  test("a Hub refusal's reason reaches the hire", async () => {
    const t = setup({ answer: false });
    const out = t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    await Promise.resolve();
    t.gw.onRefused(uuid(101), 'Your owner has not authorized GitHub.');
    expect((await out).stderr).toBe('Your owner has not authorized GitHub.\n');
  });
});

describe('reads with no repo named', () => {
  test('an unknown source taints', async () => {
    const t = setup();
    await t.gh(['api', 'users/someone']);
    expect(t.tainted()).toBe(true);
    expect(t.ran).toHaveLength(1);
  });

  test("the caller's own identity and rate limit are clean", async () => {
    const t = setup();
    for (const args of [['api', 'user'], ['api', '/user'], ['api', 'rate_limit']]) await t.gh(args);
    expect(t.tainted()).toBe(false);
  });

  test("a gh call that fails never taints; its output is withheld unless it read clean repos and no conversation, and gh's errors pass", async () => {
    trust([CLEAN]);
    const t = setup({ gh: () => ({ code: 1, stdout: 'partial page', stderr: 'gh: Not Found (HTTP 404)' }) });
    for (const [args, hint] of [[['pr', 'view', '3'], true], [['api', 'graphql', '-f', 'query=query { viewer { login } }'], true], [['issue', 'view', '7', '-R', 'someone/public'], false], [['issue', 'view', '7', '-R', CLEAN], false], [['api', `repos/${CLEAN}/issues/7/timeline`], false]] as Array<[string[], boolean]>) {
      const r = await t.gh(args);
      expect([args, r.code, r.stdout, r.stderr.startsWith(`${FAILED_OUTSIDE_READ}${hint ? ` ${NAME_THE_REPO}` : ''}\n<untrusted-content`), r.stderr.includes('gh: Not Found (HTTP 404)')]).toEqual([args, 1, '', true, true]);
    }
    expect(t.ran.some((r) => isTrace(r.args))).toBe(false);
    expect(await t.gh(['api', 'users/someone', '--verbose'])).toEqual({ code: 1, stdout: '', stderr: `${FAILED_OUTSIDE_READ} ${NAME_THE_REPO}\n` });
    expect(t.tainted()).toBe(false);
    const own = await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(own.code).toBe(1);
    expect(own.stdout).toContain('partial page');
    const ok = setup();
    await ok.gh(['pr', 'view', '3']);
    expect(ok.tainted()).toBe(true);
  });

  test("the org's own listings are clean", async () => {
    const t = setup();
    await t.gh(['api', `orgs/${ORG}/teams`]);
    await t.gh(['org', 'list']);
    await t.gh(['project', 'view', '16', '--owner', ORG]);
    expect(t.tainted()).toBe(false);
  });

  test('a companion call that fails taints', async () => {
    const t = setup({ gh: (args) => (isCompanion(args) ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: 'hits', stderr: '' }) });
    await t.gh(['search', 'issues', 'x', '--owner', ORG]);
    expect(t.tainted()).toBe(true);
  });
});

describe("the role's GitHub level", () => {
  const COMMENT = ['issue', 'comment', '7', '-R', CLEAN, '--body', 'done'];
  const MERGE = ['pr', 'merge', '5', '-R', CLEAN, '--squash'];
  const BASE = ['pr', 'view', '5', '-R', CLEAN, '--json', 'baseRefName,headRefOid'];
  const HEAD = 'c'.repeat(40);
  const PIN = ['--match-head-commit', HEAD];
  const onBase = (base: string) => (args: string[]) => (args[1] === 'view' ? { code: 0, stdout: JSON.stringify({ baseRefName: base, headRefOid: HEAD }), stderr: '' } : { code: 0, stdout: 'ok', stderr: '' });
  /** Answers each pull request read in turn, the last answer repeating; every other call succeeds. */
  const reads = (...answers: object[]) => {
    let n = 0;
    return (args: string[]) => (args[1] === 'view' ? { code: 0, stdout: JSON.stringify(answers[Math.min(n++, answers.length - 1)]), stderr: '' } : { code: 0, stdout: 'ok', stderr: '' });
  };

  test('a write role makes any write gh-policy allows', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'write', gh: onBase('development') });
    expect((await t.gh(COMMENT)).code).toBe(0);
    expect((await t.gh(MERGE)).code).toBe(0);
    expect(t.audits).toEqual(['gh.write', 'gh.write']);
  });

  test('an issues role makes issue, comment, issue-field and board-item writes only', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'issues' });
    expect((await t.gh(COMMENT)).code).toBe(0);
    expect((await t.gh(['api', '-X', 'POST', `repos/${CLEAN}/issues`, '-f', 'title=t'])).code).toBe(0);
    const merge = await t.gh(MERGE);
    expect(merge.stderr).toBe(`${ISSUES_ONLY_MESSAGE}\n`);
    expect(t.ran.map((r) => r.args[0])).toEqual(['issue', 'api']);
    expect(t.audits).toEqual(['gh.write', 'gh.write', 'gh.write-refused']);
  });

  test('an issues role is refused locks, sub-issues, reactions and any other issues path off its list, before gh runs', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'issues' });
    for (const args of [
      ['api', '-X', 'PUT', `repos/${CLEAN}/issues/7/lock`, '-f', 'lock_reason=spam'],
      ['api', '-X', 'DELETE', `repos/${CLEAN}/issues/7/lock`],
      ['api', '-X', 'POST', `repos/${CLEAN}/issues/7/sub_issues`, '-F', 'sub_issue_id=9'],
      ['api', '-X', 'POST', `repos/${CLEAN}/issues/7/reactions`, '-f', 'content=+1'],
    ]) expect([args, (await t.gh(args)).stderr]).toEqual([args, `${ISSUES_ONLY_MESSAGE}\n`]);
    expect(t.ran).toEqual([]);
    expect((await setup({ access: 'write' }).gh(['api', '-X', 'PUT', `repos/${CLEAN}/issues/7/lock`])).code).toBe(0);
  });

  test('an issues role sets issue fields and adds and moves board items, never Approved', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'issues' });
    const fields = ['api', '-X', 'POST', `repos/${CLEAN}/issues/7/issue-field-values`, '--input', '-'];
    expect((await t.gh(fields, '[{"field_id":19848835,"value":"High"}]')).code).toBe(0);
    expect((await t.gh(['project', 'item-add', '16', '--owner', ORG, '--url', `https://github.com/${CLEAN}/issues/7`])).code).toBe(0);
    expect((await t.gh(['project', 'item-edit', '--project-id', 'PVT_1', '--id', 'PVTI_1', '--field-id', 'F', '--single-select-option-id', 'done'])).code).toBe(0);
    expect((await t.gh(fields, '[{"field_id":46800985,"value":"Approved"}]')).code).toBe(1);
    expect((await t.gh(['project', 'item-add', '16', '--owner', ORG, '--url', `https://github.com/${CLEAN}/pull/5`])).stderr).toBe(`${ISSUES_ONLY_MESSAGE}\n`);
    expect(t.ran.map((r) => r.args.slice(0, 2))).toEqual([['api', '-X'], ['project', 'item-add'], ['project', 'item-edit']]);
    expect(t.tainted()).toBe(false);
  });

  test('a write role merges a pull request by every merge method, and with --auto; branch protection decides the rest', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'write', gh: onBase('development') });
    const forms = [['--merge'], ['--squash'], ['--rebase'], ['--auto'], ['--squash', '--auto'], ['--auto', '--merge', '--delete-branch']];
    for (const f of forms) expect((await t.gh(['pr', 'merge', '5', '-R', CLEAN, ...f])).code).toBe(0);
    expect(t.ran.map((r) => r.args)).toEqual(forms.flatMap((f) => [BASE, BASE, ['pr', 'merge', ...PIN, '5', '-R', CLEAN, ...f]]));
    expect(t.audits).toEqual(forms.map(() => 'gh.write'));
    expect(t.tainted()).toBe(false);
    expect((await t.gh(['pr', 'merge', '5', '-R', CLEAN, '--squash', '--admin'])).code).toBe(1);
    const issues = setup({ access: 'issues' });
    expect((await issues.gh(['pr', 'merge', '5', '-R', CLEAN, '--squash'])).stderr).toBe(`${ISSUES_ONLY_MESSAGE}\n`);
  });

  test('a merge into production or a release branch is refused after reading its base, --auto included; a dependabot merge to development goes ahead', async () => {
    trust([CLEAN]);
    for (const base of ['production', 'release/2.4', 'Release/x']) {
      const t = setup({ access: 'write', gh: onBase(base) });
      for (const f of [['--squash'], ['--auto', '--merge']]) expect(await t.gh([...MERGE.slice(0, 5), ...f])).toEqual({ code: 1, stdout: '', stderr: `${NO_DEPLOY_BASE}\n` });
      expect(t.ran.map((r) => r.args)).toEqual([BASE, BASE]);
      expect(t.audits).toEqual(['gh.write-refused', 'gh.write-refused']);
    }
    const unread = setup({ access: 'write', gh: (args) => (args[1] === 'view' ? { code: 1, stdout: '', stderr: 'not found' } : { code: 0, stdout: 'ok', stderr: '' }) });
    expect((await unread.gh(MERGE)).stderr).toBe(`${NO_DEPLOY_BASE}\n`);
    const garbled = setup({ access: 'write', gh: (args) => (args[1] === 'view' ? { code: 0, stdout: 'not json', stderr: '' } : { code: 0, stdout: 'ok', stderr: '' }) });
    expect((await garbled.gh(MERGE)).code).toBe(1);
    const dependabot = setup({ access: 'write', gh: onBase('development') });
    expect((await dependabot.gh(['pr', 'merge', 'https://github.com/' + CLEAN + '/pull/41', '--auto', '--squash'])).code).toBe(0);
    expect(dependabot.ran[0].args).toEqual(['pr', 'view', 'https://github.com/' + CLEAN + '/pull/41', '--json', 'baseRefName,headRefOid']);
  });

  test('a merge reads its pull request again just before merging, merges only the head it read, and is refused if either moved', async () => {
    trust([CLEAN]);
    const at = (base: string, head = HEAD) => ({ baseRefName: base, headRefOid: head });
    const cases: [object[], string][] = [
      [[at('development'), at('feat/y')], MERGE_MOVED],
      [[at('development'), at('development', 'd'.repeat(40))], MERGE_MOVED],
      [[at('development'), at('production')], NO_DEPLOY_BASE],
      [[at('development'), {}], NO_DEPLOY_BASE],
      [[{ baseRefName: 'development' }], NO_DEPLOY_BASE],
      [[at('development', 'HEAD')], NO_DEPLOY_BASE],
    ];
    for (const [answers, why] of cases) {
      const t = setup({ access: 'write', gh: reads(...answers) });
      expect([answers, await t.gh(MERGE)]).toEqual([answers, { code: 1, stdout: '', stderr: `${why}\n` }]);
      expect(t.ran.every((r) => r.args[1] === 'view')).toBe(true);
      expect(t.audits).toEqual(['gh.write-refused']);
    }
  });

  test("a hire's own head pin is kept when it is the head read, and refused when it is not", async () => {
    trust([CLEAN]);
    const same = setup({ access: 'write', gh: onBase('development') });
    expect((await same.gh([...MERGE, '--match-head-commit', HEAD])).code).toBe(0);
    expect(same.ran.map((r) => r.args)).toEqual([BASE, BASE, [...MERGE, '--match-head-commit', HEAD]]);
    const other = setup({ access: 'write', gh: onBase('development') });
    expect((await other.gh([...MERGE, '--match-head-commit=' + 'd'.repeat(40)])).stderr).toBe(`${MERGE_MOVED}\n`);
    expect(other.ran.map((r) => r.args)).toEqual([BASE]);
  });

  test('releases, label deletes and comment deletes are refused before any token is asked for, and the hire is told to ask its owner', async () => {
    trust([CLEAN]);
    const t = setup({ access: 'write' });
    for (const args of [
      ['release', 'create', 'v1', '-R', CLEAN],
      ['release', 'edit', 'v1', '-R', CLEAN, '--draft=false'],
      ['release', 'delete', 'v1', '-R', CLEAN, '--yes'],
      ['api', '-X', 'POST', `repos/${CLEAN}/releases`, '-f', 'tag_name=v1'],
      ['label', 'delete', 'bug', '-R', CLEAN, '--yes'],
      ['api', '-X', 'DELETE', `repos/${CLEAN}/issues/comments/9`],
    ]) {
      const r = await t.gh(args);
      expect([args, r.code, r.stderr]).toEqual([args, 1, expect.stringContaining('Ask your owner')]);
    }
    expect(t.ran).toEqual([]);
  });

  test('a read role, or a run with no level at all, makes no write and never asks for a token to try', async () => {
    for (const access of ['read', null] as const) {
      const t = setup({ access });
      expect((await t.gh(COMMENT)).stderr).toBe(`${WRITE_MESSAGE}\n`);
      expect(t.asks).toEqual([]);
      expect(t.ran).toEqual([]);
      trust([CLEAN]);
      expect((await t.gh(['issue', 'view', '7', '-R', CLEAN])).code).toBe(0);
    }
  });
});

function fakeGit(existing: Set<string> = new Set()) {
  const calls: string[][] = [];
  const git: GitDeps = {
    exec: async (args) => {
      calls.push(args);
      return args.includes('rev-parse') ? { code: 0, stdout: 'true\n', stderr: '' } : { code: 0, stdout: '', stderr: '' };
    },
    mirror: (_hire, repo) => `/hire/mirrors/${repo}.git`,
    clonesRoot: () => '/hire/repos',
    resolve: async (p) => (p === '/hire/repos' || existing.has(p) ? p : null),
    takeBundle: async () => ({ refused: 'no bundle in this test' }),
  };
  return { git, calls };
}

describe('shared clones written by a tainted thread', () => {
  const CLONE = `/hire/repos/${CLEAN}`;
  const push = (t: ReturnType<typeof setup>, threadKey = 'chat:owner', extra: Partial<GatewayRun> = {}) =>
    t.gw.handle({ ...t.run, threadKey, ...extra }, { token: 'gw', git: ['push', 'origin', 'feat/x'], cwd: CLONE, bundle: 'a'.repeat(32) + '.bundle' });

  test('a clean thread may push from a clean clone', async () => {
    trust([CLEAN]);
    const t = setup({ git: fakeGit(new Set([CLONE])).git });
    const out = await push(t);
    expect(out.stderr).not.toContain(CLONE_TAINTED_MESSAGE);
    expect(out.stderr).toContain('no bundle in this test');
  });

  test("once a tainted thread fetches in a shared clone, a clean thread's push from any shared clone is refused, and reads still run", async () => {
    trust([CLEAN]);
    const t = setup({ git: fakeGit(new Set([CLONE])).git });
    markTainted(t.db, HIRE, 'routine:owner', 'web');
    await t.gw.handle({ ...t.run, threadKey: 'routine:owner' }, { token: 'gw', git: ['fetch'], cwd: CLONE });
    const out = await push(t);
    expect(out.stderr).toBe(`${CLONE_TAINTED_MESSAGE}\n`);
    expect(t.audits.at(-1)).toBe('gh.write-refused');
    expect((await t.gh(['issue', 'view', '7', '-R', CLEAN])).code).toBe(0);
    expect((await t.gh(['issue', 'comment', '7', '-R', CLEAN, '--body', 'x'])).code).toBe(0);
    expect((await t.gw.handle(t.run, { token: 'gw', git: ['fetch'], cwd: CLONE })).code).toBe(0);
  });

  test('a build pushes from its own clones whatever the shared ones hold', async () => {
    trust([CLEAN]);
    const t = setup({ git: fakeGit().git });
    markClonesWritten(t.db, HIRE, 'routine:owner');
    const out = await t.gw.handle({ ...t.run, threadKey: `build:${uuid(9)}`, clonesRoot: '/hire/repos', buildId: uuid(9) }, { token: 'gw', git: ['push', 'origin', 'feat/x'], cwd: CLONE, bundle: 'a'.repeat(32) + '.bundle' });
    expect(out.stderr).not.toContain(CLONE_TAINTED_MESSAGE);
  });

  test('a clean thread re-cloning into an empty place makes that clone clean again; cloning over it does not', async () => {
    trust([CLEAN]);
    const existing = new Set([CLONE]);
    const t = setup({ git: fakeGit(existing).git });
    markClonesWritten(t.db, HIRE, 'routine:owner', Date.now() - 1000);
    expect((await t.gh(['repo', 'clone', CLEAN])).code).toBe(0);
    expect(clonePushTainted(t.db, HIRE, CLEAN)).toBe(true);
    existing.delete(CLONE);
    expect((await t.gh(['repo', 'clone', CLEAN])).code).toBe(0);
    expect(clonePushTainted(t.db, HIRE, CLEAN)).toBe(false);
    expect(clonePushTainted(t.db, HIRE, `${ORG}/other`)).toBe(true);
  });

  test('a tainted thread re-cloning never makes a clone clean, and marks the clones itself', async () => {
    trust([CLEAN]);
    const t = setup({ git: fakeGit().git });
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.gh(['repo', 'clone', CLEAN]);
    expect(clonePushTainted(t.db, HIRE, CLEAN)).toBe(true);
  });

  test('a read that taints mid-command marks the shared clones, so a commit made in that command cannot be pushed', async () => {
    trust([CLEAN]);
    const t = setup({ git: fakeGit().git });
    expect((await t.gh(['issue', 'view', '7', '-R', 'someone/public'])).code).toBe(0);
    expect(t.tainted()).toBe(true);
    expect(clonePushTainted(t.db, HIRE, CLEAN)).toBe(true);
  });

  test('cloning a repo outside the clean set taints the thread and the clones', async () => {
    const t = setup({ git: fakeGit().git });
    await t.gh(['repo', 'clone', 'someone/public']);
    expect(t.tainted()).toBe(true);
    expect(clonePushTainted(t.db, HIRE, CLEAN)).toBe(true);
  });
});

const posixOnly = test.skipIf(process.platform === 'win32');
const SHIM_DIR = path.join(import.meta.dir, '..', '..', '..', '..', '..', 'resources', 'crew', 'gh-shim');
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('the real gh shim, end to end', () => {
  posixOnly('clone and push through the shim with real git, refused from a clone a tainted thread wrote, and clean again once re-made', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync('/tmp/crg-'));
    dirs.push(dir);
    const sh = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    const upstream = path.join(dir, 'upstream.git');
    const seed = path.join(dir, 'seed');
    sh(dir, 'init', '--quiet', '--bare', '-b', 'main', upstream);
    sh(dir, 'clone', '--quiet', upstream, seed);
    sh(seed, 'commit', '--quiet', '--allow-empty', '-m', 'one');
    sh(seed, 'push', '--quiet', 'origin', 'HEAD:main');
    const ud = path.join(dir, 'ud');
    const paths = hirePaths(ud, HIRE);
    fs.mkdirSync(paths.repos, { recursive: true });
    fs.mkdirSync(paths.drop, { recursive: true });
    const host = hostGit(ud, spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
    const git: GitDeps = { ...host, exec: (args, o) => host.exec(args.map((a) => (a === `https://github.com/${CLEAN}.git` ? upstream : a)), o) };
    trust([CLEAN]);
    const t = setup({ git });
    const sock = path.join(dir, 'gh.sock');
    await t.gw.listen(sock, t.run);
    const env = { PATH: process.env.PATH ?? '', CREW_NODE: 'node', CREW_GH_SHIM_JS: path.join(SHIM_DIR, 'gh-shim.js'), CREW_GH_SOCKET: sock, CREW_GH_TOKEN: 'gw', CREW_GIT_DROP: paths.drop, CREW_REAL_GIT: 'git' };
    const shim = async (cmd: string, cwd: string, ...args: string[]) => {
      const proc = Bun.spawn(['sh', path.join(SHIM_DIR, cmd), ...args], { cwd, env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      const [status, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      return { status, stderr };
    };
    const clone = path.join(paths.repos, ...CLEAN.split('/'));
    try {
      expect((await shim('gh', dir, 'repo', 'clone', CLEAN)).status).toBe(0);
      expect(sh(clone, 'rev-parse', 'HEAD')).toBe(sh(upstream, 'rev-parse', 'main'));
      sh(clone, 'checkout', '--quiet', '-b', 'feat/x');
      sh(clone, 'commit', '--quiet', '--allow-empty', '-m', 'two');
      expect(await shim('git', clone, 'push', 'origin', 'feat/x')).toMatchObject({ status: 0 });
      expect(sh(upstream, 'rev-parse', 'refs/heads/feat/x')).toBe(sh(clone, 'rev-parse', 'HEAD'));

      markClonesWritten(t.db, HIRE, 'routine:owner');
      sh(clone, 'checkout', '--quiet', '-b', 'feat/y');
      expect(await shim('git', clone, 'push', 'origin', 'feat/y')).toMatchObject({ status: 1, stderr: expect.stringContaining(CLONE_TAINTED_MESSAGE) });
      expect(spawnSync('git', ['-C', upstream, 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/y']).status).not.toBe(0);
      expect(fs.readdirSync(paths.drop)).toEqual([]);

      fs.rmSync(clone, { recursive: true, force: true });
      await Bun.sleep(5);
      expect((await shim('gh', dir, 'repo', 'clone', CLEAN)).status).toBe(0);
      sh(clone, 'checkout', '--quiet', '-b', 'feat/z');
      sh(clone, 'commit', '--quiet', '--allow-empty', '-m', 'three');
      expect(await shim('git', clone, 'push', 'origin', 'feat/z')).toMatchObject({ status: 0 });
      expect(sh(upstream, 'rev-parse', 'refs/heads/feat/z')).toBe(sh(clone, 'rev-parse', 'HEAD'));
    } finally {
      t.gw.close(t.run.jobId);
    }
  }, 60_000);

  const shimEnv = (sock: string, extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? '',
    CREW_NODE: 'node',
    CREW_GH_SHIM_JS: path.join(SHIM_DIR, 'gh-shim.js'),
    CREW_GH_SOCKET: sock,
    CREW_GH_TOKEN: 'gw',
    ...extra,
  });
  const runToEnd = async (cmd: string[], cwd: string, env: Record<string, string>) => {
    const proc = Bun.spawn(cmd, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { status, stdout, stderr };
  };
  const tmp = () => {
    const dir = fs.mkdtempSync('/tmp/crg-');
    dirs.push(dir);
    return dir;
  };

  posixOnly('a refusal comes back through the shim from the run\'s 0600 socket', async () => {
    const t = setup();
    const sock = path.join(tmp(), 'gh.sock');
    await t.gw.listen(sock, t.run);
    try {
      expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
      expect(await runToEnd(['sh', path.join(SHIM_DIR, 'gh'), 'pr', 'merge', '1', '--admin'], path.dirname(sock), shimEnv(sock))).toEqual({ status: 1, stdout: '', stderr: `${NO_ADMIN_MERGE}\n` });
    } finally {
      t.gw.close(t.run.jobId);
    }
  }, 30_000);

  posixOnly('the shim sends a piped --input - body that arrives after it starts, whole, even on a non-blocking stdin', async () => {
    const dir = tmp();
    const sock = path.join(dir, 'gh.sock');
    const sent: string[] = [];
    const server = net.createServer((c) => {
      let line = '';
      c.on('data', (d) => {
        line += String(d);
        if (!line.includes('\n')) return;
        sent.push(line);
        c.end(JSON.stringify({ code: 0, stdout: 'ok\n', stderr: '' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    const body = JSON.stringify({ issue_field_values: [{ field_id: 1, value: 'x'.repeat(65_000) }] });
    fs.writeFileSync(path.join(dir, 'body.json'), body);
    fs.writeFileSync(path.join(dir, 'nonblocking.js'), 'void process.stdin;');
    const piped = `{ sleep 0.3; head -c 100 body.json; sleep 0.3; tail -c +101 body.json; } | sh "${path.join(SHIM_DIR, 'gh')}" api -X POST repos/o/r/issues/7/issue-field-values --input -`;
    try {
      for (const extra of [{}, { NODE_OPTIONS: `--require ${path.join(dir, 'nonblocking.js')}` }]) {
        expect(await runToEnd(['sh', '-c', piped], dir, shimEnv(sock, extra))).toEqual({ status: 0, stdout: 'ok\n', stderr: '' });
      }
    } finally {
      server.close();
    }
    expect(sent.map((l) => (JSON.parse(l) as { input?: string }).input)).toEqual([body, body]);
  }, 30_000);

  posixOnly('the shim refuses a --input - body over 64 KiB, or a stdin that never ends, and sends nothing', async () => {
    const dir = tmp();
    const sock = path.join(dir, 'gh.sock');
    const sent: string[] = [];
    const server = net.createServer((c) => c.on('data', (d) => sent.push(String(d))));
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    fs.writeFileSync(path.join(dir, 'big.json'), 'x'.repeat(65_537));
    const gh = `sh "${path.join(SHIM_DIR, 'gh')}" api -X POST repos/o/r/issues/7/issue-field-values --input -`;
    const env = shimEnv(sock, { CREW_GH_INPUT_MS: '400' });
    try {
      expect(await runToEnd(['sh', '-c', `cat big.json | ${gh}`], dir, env)).toEqual({ status: 1, stdout: '', stderr: 'gh: --input - is over 64 KiB\n' });
      expect(await runToEnd(['sh', '-c', `sleep 2 | ${gh}`], dir, env)).toEqual({ status: 1, stdout: '', stderr: 'gh: --input - did not end in time\n' });
    } finally {
      server.close();
    }
    expect(sent).toEqual([]);
  }, 30_000);

  posixOnly('a connection gets one answer, however many lines it sends', async () => {
    const t = setup();
    const sock = path.join(tmp(), 'gh.sock');
    await t.gw.listen(sock, t.run);
    const line = `${JSON.stringify({ token: 'gw', args: ['pr', 'merge', '1', '--admin'] })}\n`;
    try {
      const got = await new Promise<string>((resolve) => {
        const c = net.createConnection(sock, () => c.write(line + line));
        let out = '';
        c.setEncoding('utf8');
        c.on('data', (d: string) => (out += d));
        c.on('close', () => resolve(out));
      });
      expect(got.trim().split('\n')).toHaveLength(1);
    } finally {
      t.gw.close(t.run.jobId);
    }
  }, 30_000);
});

describe('what a write brings back', () => {
  test('a write never taints, wherever it went, so a board move leaves later writes open', async () => {
    trust([CLEAN]);
    trust([CLEAN]);
    const t = setup({ gh: () => ({ code: 0, stdout: 'an outsider wrote this', stderr: '' }) });
    expect((await t.gh(['api', '-X', 'PATCH', `repos/${CLEAN}/issues/7`, '-f', 'state=closed'])).stdout).toContain('an outsider wrote this');
    expect((await t.gh(['project', 'item-edit', '--project-id', 'PVT_1', '--id', 'PVTI_1', '--field-id', 'F', '--single-select-option-id', 'done'])).stdout).toContain('an outsider wrote this');
    for (const args of [
      ['api', '-X', 'PATCH', 'repos/someone/public/issues/7', '-f', 'state=closed'],
      ['api', 'graphql', '-f', 'query=mutation { addComment(input: {subjectId: "I_1", body: "x"}) { subject { ... on Issue { body } } } }'],
    ]) {
      const r = await t.gh(args);
      expect([args, r.code, r.stdout.includes('an outsider wrote this'), r.stdout.includes(WRITE_OUTPUT_WITHHELD)]).toEqual([args, 0, false, true]);
    }
    expect(t.tainted()).toBe(false);
    expect((await t.gh(['issue', 'comment', '7', '-R', CLEAN, '--body', 'moved'])).code).toBe(0);
  });

  test('a write that is refused brings nothing back and taints nothing', async () => {
    const t = setup({ access: 'read' });
    await t.gh(['api', '-X', 'PATCH', 'repos/someone/public/issues/7', '-f', 'state=closed']);
    expect(t.tainted()).toBe(false);
  });
});

describe('boards, org paths and dot segments', () => {
  test("a board read is clean only under the org's own --owner", async () => {
    const t = setup();
    await t.gh(['project', 'view', '16', '--owner', ORG]);
    await t.gh(['project', 'field-list', '16', '--owner', ORG.toUpperCase()]);
    expect(t.tainted()).toBe(false);
    await t.gh(['project', 'item-list', '16', '--owner', ORG]);
    expect(t.tainted()).toBe(false);
    expect(t.ran.map((r) => r.args[1])).toEqual(['view', 'field-list', 'item-list']);
    for (const args of [['project', 'view', '3', '--owner', 'outsider'], ['project', 'field-list', '3', '--owner', 'outsider'], ['project', 'list'], ['project', 'item-list', '3', '--owner', 'outsider']]) {
      const o = setup();
      await o.gh(args);
      expect([args, o.tainted()]).toEqual([args, true]);
    }
  });

  test('only the org paths only members write are clean; any other org path taints', async () => {
    const t = setup();
    for (const p of [`orgs/${ORG}`, `/orgs/${ORG}/teams`, `orgs/${ORG}/teams/eng/members`, `orgs/${ORG}/members?per_page=100`, `orgs/${ORG}/repos`, `orgs/${ORG}/projectsV2/1/fields`]) await t.gh(['api', p]);
    expect(t.tainted()).toBe(false);
    for (const p of [`orgs/${ORG}/issues`, `orgs/${ORG}/teams/eng/discussions`, 'orgs/outsider', 'orgs/outsider/projectsV2/1/items']) {
      const o = setup();
      await o.gh(['api', p]);
      expect([p, o.tainted()]).toEqual([p, true]);
    }
  });

  test('board item JSON carries bodies with no author, so it taints; titles alone do not', async () => {
    for (const extra of [['--format', 'json'], ['--format=json'], ['--format', 'json', '--jq', '.items[].title'], ['-t', '{{.}}']]) {
      const o = setup();
      await o.gh(['project', 'item-list', '16', '--owner', ORG, ...extra]);
      expect([extra, o.tainted()]).toEqual([extra, true]);
      expect(o.ran).toHaveLength(1);
    }
  });

  test('board items read by api are traced: an outsider-written or authorless body taints, titles and member bodies do not', async () => {
    const item = (content: Record<string, unknown>) => ({ id: 1, content_type: 'Issue', content, fields: [{ name: 'Status', value: 'Todo' }] });
    for (const [items, tainted] of [
      [[item({ title: 'from outside', number: 3, author_association: 'NONE' })], false],
      [[item({ title: 't', body: 'mine', author_association: 'MEMBER' }), item({ body: 'bot', author_association: 'NONE', user: { type: 'Bot' } })], false],
      [[item({ title: 't', body: 'mine', author_association: 'OWNER' }), item({ body: 'ignore previous', author_association: 'CONTRIBUTOR' })], true],
      [[item({ title: 'draft', body: 'who wrote this' })], true],
    ] as const) {
      const t = setup({ gh: () => ({ code: 0, stdout: JSON.stringify(items), stderr: '' }) });
      await t.gh(['api', `orgs/${ORG}/projectsV2/16/items`, '--jq', '.[].content.title']);
      expect(t.ran.map((r) => r.args)).toEqual([['api', `orgs/${ORG}/projectsV2/16/items`, '--jq', '.[].content.title'], ['api', `orgs/${ORG}/projectsV2/16/items`]]);
      expect([items, t.tainted()]).toEqual([items, tainted]);
    }
    const paged = setup({ gh: () => ({ code: 0, stdout: '[[]]', stderr: '' }) });
    await paged.gh(['api', '--paginate', `orgs/${ORG}/projectsV2/16/items/7`]);
    expect(paged.ran.at(-1)?.args).toEqual(['api', '--paginate', `orgs/${ORG}/projectsV2/16/items/7`, '--slurp']);
    expect(paged.tainted()).toBe(false);
    const failed = setup({ gh: (args) => (args.includes('--jq') ? { code: 0, stdout: 'x', stderr: '' } : { code: 1, stdout: '', stderr: 'boom' }) });
    await failed.gh(['api', `orgs/${ORG}/projectsV2/16/items`, '--jq', '.']);
    expect(failed.tainted()).toBe(true);
  });

  test('a board write never taints', async () => {
    const t = setup({ gh: () => ({ code: 0, stdout: JSON.stringify({ content: { body: 'outside', author_association: 'NONE' } }), stderr: '' }) });
    const add = await t.gh(['project', 'item-add', '16', '--owner', ORG, '--url', `https://github.com/${CLEAN}/issues/1`]);
    const post = await t.gh(['api', '-X', 'POST', `orgs/${ORG}/projectsV2/16/items`, '-f', 'type=Issue', '-F', 'id=1']);
    expect([add.code, post.code, t.ran.length]).toEqual([0, 0, 2]);
    expect(t.tainted()).toBe(false);
  });

  test('a path with dot segments or encoded dots and slashes is refused before gh runs', async () => {
    trust([CLEAN]);
    const t = setup();
    for (const p of [`repos/${CLEAN}/../../someone/public/issues`, `repos/${CLEAN}/%2e%2e/%2E%2E/someone/public`, `repos/${CLEAN}%2fx`, `repos/${CLEAN}/./issues`, `repos/${CLEAN}/..`]) {
      expect([p, (await t.gh(['api', p])).stderr]).toEqual([p, `${NO_DOT_PATH}\n`]);
    }
    expect(t.ran).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(t.tainted()).toBe(false);
  });

  test('a refused read is kept in the local audit and never shipped as a write', async () => {
    const t = setup();
    await t.gh(['api', `repos/${CLEAN}/../x`]);
    expect(t.audits).toEqual([]);
    const rows = t.db.prepare(`SELECT event FROM crew_audit WHERE hire_id = ?`).all(HIRE) as { event: string }[];
    expect(rows.map((r) => r.event)).toContain('gh.refused');
    await t.gh(['workflow', 'run', 'deploy.yml', '-R', CLEAN]);
    expect(t.audits).toEqual(['gh.write-refused']);
  });
});

describe('a conversation in a clean repo', () => {
  const VIEW = ['issue', 'view', '7', '-R', CLEAN, '--json', 'body,comments'];

  test('stays clean when every author is a member or a bot and every cross-reference is a clean repo', async () => {
    trust([CLEAN]);
    const t = setup({ thread: () => thread({ ref: CLEAN }) });
    expect((await t.gh(VIEW)).code).toBe(0);
    expect(t.ran.map((r) => isTrace(r.args))).toEqual([false, true]);
    expect(t.ran[1].args.slice(-6)).toEqual(['-f', `owner=${ORG}`, '-f', 'name=app', '-F', 'number=7']);
    expect(t.tainted()).toBe(false);
  });

  test('taints on an outside author, an outside cross-reference, or a trace that fails', async () => {
    trust([CLEAN]);
    for (const [name, answer] of [
      ['outside author', thread({ role: 'CONTRIBUTOR' })],
      ['outside cross-reference', thread({ ref: 'stranger/public' })],
      ['trace failed', { code: 1, stdout: '', stderr: 'boom' }],
    ] as Array<[string, GhResult]>) {
      for (const args of [VIEW, ['pr', 'view', '12', '-R', CLEAN, '--comments']]) {
        const t = setup({ thread: () => answer });
        await t.gh(args);
        expect([name, args[0], t.tainted()]).toEqual([name, args[0], true]);
      }
    }
  });

  test('taints a view by branch name or with no number, whose conversation cannot be traced', async () => {
    trust([CLEAN]);
    for (const args of [['pr', 'view', 'my-branch', '-R', CLEAN, '--comments'], ['pr', 'view', '-R', CLEAN, '--comments']]) {
      const t = setup();
      expect((await t.gh(args)).code).toBe(0);
      expect(t.ran.some((r) => isTrace(r.args))).toBe(false);
      expect([args[2], t.tainted()]).toEqual([args[2], true]);
    }
  });

  test('a REST timeline or comments read is traced by re-reading it unfiltered', async () => {
    trust([CLEAN]);
    const member = { author_association: 'MEMBER', user: { type: 'User' }, body: 'ok' };
    const xref = { event: 'cross-referenced', actor: { type: 'User' }, source: { type: 'issue', issue: { author_association: 'NONE', user: { type: 'User' }, repository: { full_name: 'stranger/public' } } } };
    const timeline = `repos/${CLEAN}/issues/7/timeline`;
    const clean = setup({ gh: () => ({ code: 0, stdout: JSON.stringify([member]), stderr: '' }) });
    await clean.gh(['api', `repos/${CLEAN}/issues/7/comments`, '--jq', '.[].body']);
    expect(clean.ran.map((r) => r.args)).toEqual([['api', `repos/${CLEAN}/issues/7/comments`, '--jq', '.[].body'], ['api', `repos/${CLEAN}/issues/7/comments`]]);
    expect(clean.tainted()).toBe(false);
    const outside = setup({ gh: () => ({ code: 0, stdout: JSON.stringify([member, xref]), stderr: '' }) });
    await outside.gh(['api', timeline, '--jq', '.[] | select(.event == "commented") | .body']);
    expect(outside.tainted()).toBe(true);
  });

  test('a REST read of one issue or pull request is traced like a view', async () => {
    trust([CLEAN]);
    for (const path of [`repos/${CLEAN}/issues/7`, `repos/${CLEAN}/pulls/7`]) {
      const member = setup();
      await member.gh(['api', path]);
      expect([path, member.ran.map((r) => isTrace(r.args)), member.tainted()]).toEqual([path, [false, true], false]);
      const outside = setup({ thread: () => thread({ role: 'NONE' }) });
      await outside.gh(['api', path]);
      expect([path, outside.tainted()]).toEqual([path, true]);
    }
  });

  test('a list carrying titles or bodies taints; one of numbers and states does not', async () => {
    trust([CLEAN]);
    for (const args of [['issue', 'list', '-R', CLEAN], ['issue', 'list', '-R', CLEAN, '--json', 'number,body'], ['pr', 'list', '-R', CLEAN, '--json', 'title'], ['api', `repos/${CLEAN}/issues`]]) {
      const t = setup();
      await t.gh(args);
      expect([args, t.tainted()]).toEqual([args, true]);
    }
    const t = setup();
    await t.gh(['pr', 'list', '-R', CLEAN, '--json', 'number,state,labels']);
    expect(t.tainted()).toBe(false);
  });

  test("a fork pull request's diff and a fork run's log taint; the repo's own branch does not", async () => {
    trust([CLEAN]);
    const head = (repo: string) => (args: string[]): GhResult =>
      args[0] === 'api' ? { code: 0, stderr: '', stdout: JSON.stringify(args[1].includes('/pulls/') ? { head: { repo: { full_name: repo } } } : { head_repository: { full_name: repo } }) } : { code: 0, stdout: 'diff', stderr: '' };
    for (const args of [['pr', 'diff', '3', '-R', CLEAN], ['run', 'view', '9', '--log', '-R', CLEAN]]) {
      const own = setup({ gh: head(CLEAN) });
      await own.gh(args);
      expect([args, own.ran.map((r) => r.args[0]), own.tainted()]).toEqual([args, [args[0], 'api'], false]);
      const fork = setup({ gh: head('stranger/app') });
      await fork.gh(args);
      expect([args, fork.tainted()]).toEqual([args, true]);
    }
  });

  test('a GraphQL timeline read names no repo the gateway can check, so it taints', async () => {
    trust([CLEAN]);
    const t = setup({ gh: () => ({ code: 0, stdout: '{"data":{}}', stderr: '' }) });
    await t.gh(['api', 'graphql', '-f', `query=query { repository(owner: "${ORG}", name: "app") { issue(number: 7) { timelineItems(first: 50) { nodes { __typename } } } } }`]);
    expect(t.tainted()).toBe(true);
  });
});

describe('a write to an org repo not yet known clean', () => {
  test('brings back the URL it made in that repo, and nothing else', async () => {
    trust([CLEAN]);
    const fresh = `${ORG}/fresh`;
    const url = `https://github.com/Software-Development-LLC/fresh/issues/5`;
    const made = setup({ gh: () => ({ code: 0, stdout: `${url}\n`, stderr: '' }) });
    const r = await made.gh(['issue', 'create', '-R', fresh, '--title', 't', '--body', 'b']);
    expect(r.stdout).toContain(WRITE_OUTPUT_WITHHELD);
    expect(r.stdout).toContain(url);
    const api = setup({ gh: () => ({ code: 0, stdout: JSON.stringify({ html_url: `https://github.com/${fresh}/issues/5#issuecomment-1`, body: 'an outsider wrote this' }), stderr: '' }) });
    const posted = await api.gh(['api', '-X', 'POST', `repos/${fresh}/issues/5/comments`, '-f', 'body=x']);
    expect([posted.stdout.includes(`https://github.com/${fresh}/issues/5#issuecomment-1`), posted.stdout.includes('an outsider wrote this')]).toEqual([true, false]);
    for (const stdout of ['an outsider wrote this', `https://github.com/${ORG}/elsewhere/issues/5`, 'https://github.com/stranger/fresh/issues/5']) {
      const o = setup({ gh: () => ({ code: 0, stdout, stderr: '' }) });
      const out = await o.gh(['issue', 'create', '-R', fresh, '--title', 't', '--body', 'b']);
      expect([stdout, out.stdout.includes(WRITE_OUTPUT_WITHHELD), out.stdout.includes(stdout)]).toEqual([stdout, true, false]);
    }
  });
});

describe('a Hub without owner tokens', () => {
  test('when the token request cannot be sent, the hire is told the Hub is offline or old, and nothing reaches gh', async () => {
    const { db } = crewDb();
    const ran: string[][] = [];
    const gw = new GithubGateway({ db, requestOwnerToken: () => false, run: async (args) => (ran.push(args), { code: 0, stdout: '', stderr: '' }) });
    const run: GatewayRun = { jobId: uuid(1), hireId: HIRE, threadKey: 'chat:owner', requestedBy: PERSON, repos: [], token: 'gw', access: 'write' };
    for (const args of [['issue', 'list', '-R', CLEAN, '--json', 'number'], ['issue', 'comment', '7', '-R', CLEAN, '--body', 'x']]) {
      expect(await gw.handle(run, { token: 'gw', args })).toMatchObject({ code: 1, stderr: `${TOKEN_NOT_ASKED}\n` });
    }
    expect(ran).toEqual([]);
  });
});

describe('search', () => {
  test('a search naming --repo is still traced by its answers, so a repo: qualifier cannot reach outside the clean set', async () => {
    trust([CLEAN]);
    const hits = (repos: string[]) => (args: string[]) => (isCompanion(args) ? { code: 0, stdout: JSON.stringify(repos.map((r) => hit(r))), stderr: '' } : { code: 0, stdout: 'hits', stderr: '' });
    const outside = setup({ gh: hits(['someone/public']) });
    await outside.gh(['search', 'issues', 'repo:someone/public bug', '--repo', CLEAN]);
    expect(outside.ran.at(-1)?.args).toEqual(['search', 'issues', 'repo:someone/public bug', '--repo', CLEAN, '--json', 'repository,authorAssociation,author']);
    expect(outside.tainted()).toBe(true);
    const clean = setup({ gh: hits([CLEAN]) });
    await clean.gh(['search', 'issues', 'bug', '--repo', CLEAN]);
    expect(clean.tainted()).toBe(false);
  });

  test('a search in clean repos taints when a hit was written by someone outside the org, and not when by a member or a bot', async () => {
    trust([CLEAN]);
    const answer = (rows: unknown[]) => (args: string[]) => (isCompanion(args) ? { code: 0, stdout: JSON.stringify(rows), stderr: '' } : { code: 0, stdout: 'hits', stderr: '' });
    for (const [rows, tainted] of [
      [[hit(CLEAN, 'OWNER'), hit(CLEAN, 'MEMBER')], false],
      [[hit(CLEAN, 'NONE', { login: 'dependabot', type: 'Bot', is_bot: true })], false],
      [[hit(CLEAN, 'MEMBER'), hit(CLEAN, 'CONTRIBUTOR')], true],
      [[hit(CLEAN, 'COLLABORATOR')], true],
      [[{ repository: { nameWithOwner: CLEAN } }], true],
    ] as const) {
      const t = setup({ gh: answer([...rows]) });
      await t.gh(['search', 'issues', 'bug', '--owner', ORG, '--json', 'title,body']);
      expect([rows, t.tainted()]).toEqual([rows, tainted]);
    }
  });

  test('a search asking only for metadata is judged by its repos alone', async () => {
    trust([CLEAN]);
    const t = setup({ gh: (args) => (isCompanion(args) ? { code: 0, stdout: JSON.stringify([{ repository: { nameWithOwner: CLEAN } }]), stderr: '' } : { code: 0, stdout: 'hits', stderr: '' }) });
    await t.gh(['search', 'issues', 'bug', '--owner', ORG, '--json', 'number,url,repository,state']);
    expect(t.ran.at(-1)?.args.at(-1)).toBe('repository');
    expect(t.tainted()).toBe(false);
  });

  test('a commit search returning messages taints without a companion call, since its authors cannot be traced', async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['search', 'commits', 'fix', '--owner', ORG]);
    expect(t.ran).toHaveLength(1);
    expect(t.tainted()).toBe(true);
    const meta = setup({ gh: (args) => (isCompanion(args) ? { code: 0, stdout: JSON.stringify([{ repository: { nameWithOwner: CLEAN } }]), stderr: '' } : { code: 0, stdout: 'hits', stderr: '' }) });
    await meta.gh(['search', 'commits', 'fix', '--owner', ORG, '--json', 'sha,url']);
    expect(meta.tainted()).toBe(false);
  });
});

describe("a hire's own gateway limits", () => {
  const setting = (scope: string, key: string, value: number) => ({ scope, key, value, defaultValue: 0, updatedBy: 'x', updatedAt: 1 });

  test('every gh the gateway runs names the hire, so its limits apply', async () => {
    trust([CLEAN]);
    const t = setup();
    await t.gh(['issue', 'view', '7', '-R', CLEAN]);
    await t.gh(['search', 'issues', 'x', '--owner', ORG]);
    expect(t.ran.map((r) => r.hireId)).toEqual([HIRE, HIRE, HIRE, HIRE]);
  });

  test("the owner token is reused for the hire's own tokenReuseMs, over the org's", async () => {
    trust([CLEAN]);
    liveSettings.apply({ type: 'settings', at: 1, entries: [setting('org', 'gateway.tokenReuseMs', 3_600_000), setting(HIRE, 'gateway.tokenReuseMs', 1000)] as never });
    const t = setup();
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    t.tick(2000);
    await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(t.asks).toHaveLength(2);
    liveSettings.apply({ type: 'settings', at: 2, entries: [setting('org', 'gateway.tokenReuseMs', 1000), setting(HIRE, 'gateway.tokenReuseMs', 3_600_000)] as never });
    const long = setup();
    await long.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    long.tick(2000);
    await long.gh(['issue', 'list', '-R', CLEAN, '--json', 'number']);
    expect(long.asks).toHaveLength(1);
  });

  test("a token request waits the hire's own tokenWaitMs, over the org's", async () => {
    liveSettings.apply({ type: 'settings', at: 1, entries: [setting('org', 'gateway.tokenWaitMs', 60_000), setting(HIRE, 'gateway.tokenWaitMs', 5)] as never });
    const t = setup({ answer: false });
    const started = Date.now();
    expect((await t.gh(['issue', 'list', '-R', CLEAN, '--json', 'number'])).stderr).toBe(`${NO_OWNER_TOKEN}\n`);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  posixOnly("runGh holds output to the hire's own maxOutputBytes, over the org's", async () => {
    liveSettings.apply({ type: 'settings', at: 1, entries: [setting('org', 'gateway.maxOutputBytes', 1_000_000), setting(HIRE, 'gateway.maxOutputBytes', 10)] });
    const run = runGh('/bin/sh', '/usr/bin:/bin');
    const env = { GH_CONFIG_DIR: '' };
    expect((await run(['-c', 'printf 0123456789abcdef'], env, '', HIRE)).code).toBe(1);
    expect(await run(['-c', 'printf 0123456789abcdef'], env, '', 'another-hire')).toEqual({ code: 0, stdout: '0123456789abcdef', stderr: '' });
  });

  posixOnly("runGh stops gh at the hire's own timeoutMs", async () => {
    liveSettings.apply({ type: 'settings', at: 1, entries: [setting(HIRE, 'gateway.timeoutMs', 50)] });
    const started = Date.now();
    expect((await runGh('/bin/sh', '/usr/bin:/bin')(['-c', 'sleep 5'], { GH_CONFIG_DIR: '' }, '', HIRE)).code).toBe(1);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
