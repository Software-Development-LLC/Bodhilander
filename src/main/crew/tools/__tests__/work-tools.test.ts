import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { crewTools } = await import('../server');
import { HIRE, HIRE_B, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import { HUB_FEATURES, type HubFeature } from '../../protocol';
import { markTainted } from '../../taint';
import { HUB_UPDATE, NO_DEPLOYS, NOT_FOR_COMMANDS, NOT_IN_BUILD, OWNER_ONLY_BUILD, TOO_MANY_NEEDS_YOU, WINDOWS_BUILD, looksLikeCommand } from '../work-tools';
import type { RoleGithubAccess, RunScope } from '../../protocol';

const ORG = 'software-development-llc';

function setup(o: { features?: readonly HubFeature[]; access?: RoleGithubAccess; deploys?: boolean; raises?: boolean; platform?: NodeJS.Platform; kind?: string; hireId?: string; scope?: RunScope } = {}) {
  const { raw, db } = crewDb();
  const hireId = o.hireId ?? HIRE;
  raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text) VALUES (?, ?, ?, 1, ?, ?, 'hi')`).run(uuid(1), hireId, o.kind ?? 'message', o.scope ?? 'owner', PERSON);
  const cards: Record<string, unknown>[] = [];
  const atRaise: unknown[] = [];
  const sends: Record<string, unknown>[] = [];
  const logs: unknown[] = [];
  let ids = 0;
  const tools = crewTools(
    {
      db,
      raiseCard: (_j, raise) => (atRaise.push(raw.query(`SELECT id FROM crew_build`).all()), cards.push(raise as unknown as Record<string, unknown>), o.raises ?? true),
      sendMessage: (_j, send) => (sends.push(send as unknown as Record<string, unknown>), true),
      writeNote: () => true,
      newId: () => uuid(50 + ++ids),
      has: (f) => (o.features ?? HUB_FEATURES).includes(f),
      hireGithub: () => ({ access: o.access ?? 'write', repos: [`${ORG}/app`], roleWrites: { deploys: o.deploys ?? true } }),
      readCheckLog: async (_job, _thread, ask) => (logs.push(ask), { ok: true, text: 'log' }),
      platform: o.platform ?? 'darwin',
    },
    { id: uuid(1), hireId, scope: o.scope ?? 'owner' },
    `chat:${o.scope ?? 'owner'}`,
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await tools.call(name, args);
    return { text: r.content[0].text, error: r.isError === true };
  };
  return { raw, db, cards, sends, logs, call, atRaise, tools };
}

describe('tools that need a newer Hub', () => {
  test.each([
    ['request_repos', { repos: ['app'], why: 'w' }, 'you can ask for repos'],
    ['ask_person', { person: 'Bo', ask: 'q?' }, 'you can ask people questions'],
    ['message_person', { person: 'Bo', text: 'hi' }, 'you can message people by name'],
    ['raise_needs_you', { title: 'Sign the lease' }, 'you can give the owner a task'],
    ['read_check_log', { repo: 'app', prNumber: 3 }, 'you can read CI logs'],
    ['start_build', { repo: 'app', issue: 3, why: 'w' }, 'you can start builds'],
    ['request_deploy', { repo: 'app', workflow: 'deploy.yml', ref: 'development', why: 'w' }, 'you can deploy'],
  ])('%s answers that the Hub needs an update when its feature was not advertised', async (name, args, what) => {
    const t = setup({ features: [] });
    expect(await t.call(name, args)).toEqual({ text: HUB_UPDATE(what), error: true });
    expect(t.cards).toEqual([]);
    expect(t.sends).toEqual([]);
  });
});

describe('request_repos', () => {
  test('raises a grant card with org-prefixed names, recorded so the decision resumes this thread', async () => {
    const t = setup();
    expect((await t.call('request_repos', { repos: ['app', 'Acme/Lib', 'app'], why: 'fix the build' })).error).toBe(false);
    expect(t.cards).toEqual([{ id: uuid(51), kind: 'grant', tainted: false, payload: { repos: [`${ORG}/app`, 'acme/lib'], why: 'fix the build' }, inboundId: uuid(1) }]);
    expect(t.raw.query(`SELECT kind, state, thread_key, job_id FROM crew_card WHERE raise_id = ?`).get(uuid(51))).toEqual({ kind: 'grant', state: 'parked', thread_key: 'chat:owner', job_id: uuid(1) });
  });

  test('refuses no repos, more than ten, or a bad name', async () => {
    const t = setup();
    expect((await t.call('request_repos', { repos: [], why: 'w' })).error).toBe(true);
    expect((await t.call('request_repos', { repos: Array.from({ length: 11 }, (_, i) => `r${i}`), why: 'w' })).error).toBe(true);
    expect((await t.call('request_repos', { repos: ['../x'], why: 'w' })).error).toBe(true);
    expect(t.cards).toEqual([]);
  });
});

describe('ask_person and message_person', () => {
  test('an ask is a send marked ask, recorded against this thread', async () => {
    const t = setup();
    await t.call('ask_person', { person: 'Bo Lee', ask: 'Which env?' });
    expect(t.sends).toEqual([{ id: uuid(51), text: 'Which env?', tainted: false, recipient: 'Bo Lee', ask: true }]);
    expect(t.raw.query(`SELECT job_id, thread_key, scope, person, question FROM crew_ask WHERE id = ?`).get(uuid(51))).toEqual({ job_id: uuid(1), thread_key: 'chat:owner', scope: 'owner', person: 'Bo Lee', question: 'Which env?' });
  });

  test('a message is a plain send, with the thread taint, and records no ask', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.call('message_person', { person: 'bo@x.com', text: 'heads up' });
    expect(t.sends).toEqual([{ id: uuid(51), text: 'heads up', tainted: true, recipient: 'bo@x.com' }]);
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_ask`).get()).toEqual({ n: 0 });
  });
});

describe('raise_needs_you', () => {
  test('raises a task card; a command-looking ask is refused locally', async () => {
    const t = setup();
    expect((await t.call('raise_needs_you', { title: 'Sign the vendor form', detail: 'It is in your inbox.' })).error).toBe(false);
    expect(t.cards[0]).toMatchObject({ kind: 'needs_you', payload: { title: 'Sign the vendor form', detail: 'It is in your inbox.' } });
    for (const detail of ['Run `npm install` for me', '$ brew install jq', 'please paste this into your terminal command line']) {
      expect(await t.call('raise_needs_you', { title: 'Help', detail })).toEqual({ text: NOT_FOR_COMMANDS, error: true });
    }
    expect(t.cards).toHaveLength(1);
  });

  test('a line that opens with a shell command reads as a command, and a word merely containing one does not', () => {
    for (const text of ['git push origin main', 'Then:\n  python3 build.py', 'sudo reboot']) expect(looksLikeCommand(text)).toBe(true);
    for (const text of ['github is down', 'Python is installed', 'gitlab push']) expect(looksLikeCommand(text)).toBe(false);
  });

  test('at most five are open at once', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) expect((await t.call('raise_needs_you', { title: `Task ${i}` })).error).toBe(false);
    expect(await t.call('raise_needs_you', { title: 'One more' })).toEqual({ text: TOO_MANY_NEEDS_YOU, error: true });
  });

  test('a card whose job was dropped no longer counts as open', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.call('raise_needs_you', { title: `Task ${i}` });
    t.raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) SELECT ?, hire_id, kind, epoch, scope, requested_by, text, 'dropped' FROM crew_job WHERE id = ?`).run(uuid(9), uuid(1));
    t.raw.query(`UPDATE crew_card SET job_id = ? WHERE kind = 'needs_you'`).run(uuid(9));
    expect((await t.call('raise_needs_you', { title: 'One more' })).error).toBe(false);
  });
});

describe('read_check_log', () => {
  test('takes exactly one positive id and an org repo', async () => {
    const t = setup();
    expect((await t.call('read_check_log', { repo: 'app', prNumber: 4 })).text).toBe('log');
    expect(t.logs).toEqual([{ repo: `${ORG}/app`, prNumber: 4 }]);
    expect((await t.call('read_check_log', { repo: 'app', prNumber: 4, runId: 2 })).error).toBe(true);
    expect((await t.call('read_check_log', { repo: 'app', jobId: -1 })).error).toBe(true);
  });
});

describe('start_build', () => {
  const ok = { repo: 'app', issue: 12, why: 'the owner asked' };

  test('the build row exists before its card is raised, and a card that could not be raised takes it away', async () => {
    const t = setup();
    await t.call('start_build', ok);
    expect(t.atRaise).toEqual([[{ id: uuid(51) }]]);
    const refused = setup({ raises: false });
    expect(await refused.call('start_build', ok)).toEqual({ text: 'The build could not be queued.', error: true });
    expect(refused.atRaise).toEqual([[{ id: uuid(51) }]]);
    expect(refused.raw.query(`SELECT COUNT(*) AS n FROM crew_build`).get()).toEqual({ n: 0 });
    expect(refused.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
  });

  test('raises a build card and records the build, waiting on the owner', async () => {
    const t = setup();
    const started = await t.call('start_build', ok);
    expect(started.error).toBe(false);
    expect(t.tools.tools().find((x) => x.name === 'start_build')?.description).toContain('Build By set to Bot, or marked crew:ready; otherwise the owner taps one.');
    expect(started.text).toBe(`Asked to build ${ORG}/app#12. It starts at once if the issue is Approved for Development with Build By set to Bot, or marked crew:ready; otherwise the owner gets a card. The report comes back here.`);
    expect(t.cards).toEqual([{ id: uuid(51), kind: 'build', tainted: false, payload: { repo: `${ORG}/app`, issue: 12, why: 'the owner asked' }, inboundId: uuid(1) }]);
    expect(t.raw.query(`SELECT hire_id, repo, issue, state, parent_job, parent_thread, parent_inbound, requested_by FROM crew_build WHERE id = ?`).get(uuid(51))).toEqual({
      hire_id: HIRE, repo: `${ORG}/app`, issue: 12, state: 'queued', parent_job: uuid(1), parent_thread: 'chat:owner', parent_inbound: uuid(1), requested_by: PERSON,
    });
  });

  test('a tainted caller still raises the card, marked tainted, for the owner to decide', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.call('start_build', ok);
    expect(t.cards[0]).toMatchObject({ kind: 'build', tainted: true });
  });

  test('refused for a read role, a repo out of scope, a bad issue, a build caller, or on Windows', async () => {
    expect((await setup({ access: 'read' }).call('start_build', ok)).error).toBe(true);
    expect((await setup().call('start_build', { ...ok, repo: 'other' })).text).toContain('not one of your repos');
    expect((await setup().call('start_build', { ...ok, issue: 0 })).error).toBe(true);
    expect((await setup({ kind: 'build' }).call('start_build', ok)).text).toBe('A build cannot start another build.');
    expect(await setup({ platform: 'win32' }).call('start_build', ok)).toEqual({ text: WINDOWS_BUILD, error: true });
  });

  test('refused from a circle conversation, with no card raised and no build recorded', async () => {
    const t = setup({ scope: 'circle' });
    expect(await t.call('start_build', ok)).toEqual({ text: OWNER_ONLY_BUILD, error: true });
    expect(t.cards).toEqual([]);
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_build`).get()).toEqual({ n: 0 });
  });

  test('one open build per issue, per hire, and per machine', async () => {
    const t = setup();
    await t.call('start_build', ok);
    expect((await t.call('start_build', ok)).text).toContain('already waiting or running');
    expect((await t.call('start_build', { ...ok, issue: 13 })).text).toContain('One at a time');
    t.raw.query(`UPDATE crew_build SET hire_id = ?, issue = 99`).run(HIRE_B);
    t.raw.query(`UPDATE crew_build SET job_id = id`).run();
    expect((await t.call('start_build', { ...ok, issue: 14 })).text).toContain('already running a build');
    t.raw.query(`UPDATE crew_build SET state = 'done'`).run();
    expect((await t.call('start_build', { ...ok, issue: 14 })).error).toBe(false);
  });

  test("another hire's build the owner has not decided yet does not hold the machine", async () => {
    const t = setup();
    await t.call('start_build', ok);
    t.raw.query(`UPDATE crew_build SET hire_id = ?, issue = 99`).run(HIRE_B);
    expect((await t.call('start_build', { ...ok, issue: 14 })).error).toBe(false);
  });
});

describe('request_deploy', () => {
  const ok = { repo: 'app', workflow: 'deploy.yml', ref: 'development', why: 'ships the fix' };

  test('raises a deploy card the Hub dispatches on approval', async () => {
    const t = setup();
    expect(await t.call('request_deploy', ok)).toEqual({ text: expect.stringContaining('the Hub dispatches it and the outcome comes back to this thread') as unknown as string, error: false });
    expect(t.cards).toEqual([{ id: uuid(51), kind: 'deploy', tainted: false, payload: { repo: `${ORG}/app`, workflow: 'deploy.yml', ref: 'development', why: 'ships the fix' }, inboundId: uuid(1) }]);
    expect(t.raw.query(`SELECT kind, state, tool FROM crew_card WHERE raise_id = ?`).get(uuid(51))).toEqual({ kind: 'deploy', state: 'parked', tool: `deploy.yml on ${ORG}/app at development` });
  });

  test('a tainted caller still raises the card, marked tainted', async () => {
    const t = setup();
    markTainted(t.db, HIRE, 'chat:owner', 'web');
    await t.call('request_deploy', ok);
    expect(t.cards[0]).toMatchObject({ kind: 'deploy', tainted: true });
  });

  test('only a write role that deploys may ask', async () => {
    for (const o of [{ deploys: false }, { access: 'read' as const }, { access: 'issues' as const }]) {
      const t = setup(o);
      expect(await t.call('request_deploy', ok)).toEqual({ text: NO_DEPLOYS, error: true });
      expect(t.cards).toEqual([]);
    }
  });

  test.each([
    [{ repo: 'other/x' }, 'not one of your repos'],
    [{ repo: 'bad repo' }, 'repo must be'],
    [{ workflow: 'Deploy' }, 'workflow must be'],
    [{ workflow: '.github/workflows/deploy.yml' }, 'workflow must be'],
    [{ workflow: '42' }, 'workflow must be'],
    [{ ref: 'refs/heads/production' }, 'ref must be'],
    [{ ref: 'crew/ann/1-fix' }, 'ref must be'],
    [{ ref: '' }, 'ref must be'],
    [{ why: '' }, 'why must say'],
    [{ why: 'x'.repeat(4001) }, 'why must say'],
  ])('%j is refused before any card', async (bad, text) => {
    const t = setup();
    const out = await t.call('request_deploy', { ...ok, ...bad });
    expect(out.error).toBe(true);
    expect(out.text).toContain(text);
    expect(t.cards).toEqual([]);
  });

  test('a card that could not be queued leaves no card behind', async () => {
    const t = setup({ raises: false });
    expect(await t.call('request_deploy', ok)).toEqual({ text: 'The deploy could not be queued.', error: true });
    expect(t.raw.query(`SELECT COUNT(*) AS n FROM crew_card`).get()).toEqual({ n: 0 });
  });
});

describe('a build run', () => {
  test('cannot use a tool whose answer comes back to its thread', async () => {
    const args: Record<string, Record<string, unknown>> = {
      request_repos: { repos: ['app'], why: 'w' },
      ask_person: { person: 'Bo', ask: 'q?' },
      raise_needs_you: { title: 'Sign', detail: '' },
      request_deploy: { repo: 'app', workflow: 'deploy.yml', ref: 'development', why: 'w' },
    };
    for (const [name, a] of Object.entries(args)) {
      const build = setup({ kind: 'build' });
      expect([name, await build.call(name, a)]).toEqual([name, { text: NOT_IN_BUILD, error: true }]);
      expect(build.cards).toEqual([]);
      expect(build.sends).toEqual([]);
      const chat = setup();
      expect([name, (await chat.call(name, a)).error]).toEqual([name, false]);
    }
    expect((await setup({ kind: 'build' }).call('message_person', { person: 'Bo', text: 'fyi' })).error).toBe(false);
  });
});
