import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {}, debug() {} } }));

const { activityFor, crewStatusFrom, readHire, readHires, readHireUsage, registerCrewIpc, skillFilesProblem, USAGE_WINDOW_MS } = await import('../ipc');
import type { ClaudeAccount, CrewGithubAuth, CrewSettingsView } from '../../../shared/types';
import { MAX_JOB_DESCRIPTION, MAX_ROLE_TEXT, MAX_TITLE, type UsageFrame } from '../protocol';
import { crewDb, HIRE, HIRE_B, MACHINE, uuid, type Db } from './crew-db';
import { addAllowRule, allowRules } from '../approve/rules';
import { initializeCrewTables } from '../crew-tables-sql';

const OTHER_MACHINE = '55555555-5555-4555-8555-555555555555';
const NOW = Date.parse('2026-11-27T12:00:00Z');

const account = (id: string, label: string): ClaudeAccount => ({ id, label, configDir: `/d/${id}`, email: `${id}@x.com`, color: '#000', isDefault: false }) as ClaudeAccount;

function putHire(db: Db, hireId: string, body: Record<string, unknown>, rev = 1): void {
  db.prepare(`INSERT OR REPLACE INTO crew_hire_cache (hire_id, rev, home_machine_id, epoch, data) VALUES (?, ?, ?, ?, ?)`).run(
    hireId,
    rev,
    (body.homeMachineId as string | null) ?? null,
    (body.epoch as number) ?? 1,
    JSON.stringify(body),
  );
}

function hireBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Fresh PO',
    roleId: 'fresh-po',
    skillBundleId: 'bundle-1',
    skillBundleHash: 'abc123',
    repos: ['acme/bodhi-fresh', 'acme/bodhi-care'],
    sharedWith: [],
    accountRef: { accountUuid: 'u-1', email: 'a@x.com', label: 'Work' },
    homeMachineId: MACHINE,
    epoch: 3,
    state: 'active',
    dailyTokenCap: null,
    ...over,
  };
}

describe('the status the renderer sees', () => {
  test('no Hub client at all reads as unlinked, never as an error', () => {
    expect(crewStatusFrom(null, null)).toEqual({ availability: 'unlinked', owner: null });
  });

  test('an idle client is still connecting', () => {
    expect(crewStatusFrom('idle', null).availability).toBe('connecting');
  });

  test('every other Hub status passes through with the owner', () => {
    const owner = { name: 'Brannon', upn: 'b@x.com' };
    expect(crewStatusFrom('online', owner)).toEqual({ availability: 'online', owner });
    expect(crewStatusFrom('unavailable', null).availability).toBe('unavailable');
    expect(crewStatusFrom('update-required', null).availability).toBe('update-required');
  });
});

describe('what a hire is doing', () => {
  test('a running job wins over an active state', () => {
    expect(activityFor('active', MACHINE, MACHINE, true)).toEqual({ activity: 'running', cause: null });
  });

  test('an active hire with nothing running is idle', () => {
    expect(activityFor('active', MACHINE, MACHINE, false)).toEqual({ activity: 'idle', cause: null });
  });

  test('a hold names its cause', () => {
    expect(activityFor('held:signed-out', MACHINE, MACHINE, false)).toEqual({ activity: 'held', cause: 'signed-out' });
    expect(activityFor('held:no-home', null, MACHINE, false)).toEqual({ activity: 'held', cause: 'no-home' });
  });

  test('a hire whose home is another machine is shown as elsewhere', () => {
    expect(activityFor('active', OTHER_MACHINE, MACHINE, false)).toEqual({ activity: 'elsewhere', cause: null });
  });

  test('provisioning, paused and let go are their own states', () => {
    expect(activityFor('provisioning:waiting-admin', MACHINE, MACHINE, false)).toEqual({ activity: 'provisioning', cause: 'waiting-admin' });
    expect(activityFor('paused:backstop', MACHINE, MACHINE, false)).toEqual({ activity: 'paused', cause: 'backstop' });
    expect(activityFor('let_go', MACHINE, MACHINE, false)).toEqual({ activity: 'let-go', cause: null });
  });
});

describe('reading hires from the local store', () => {
  let db: Db;
  const accounts = [account('acc-1', 'Work')];
  const resolve = (ref: { accountUuid: string | null }) => (ref.accountUuid === 'u-1' ? accounts[0] : null);

  beforeEach(() => {
    db = crewDb().db;
  });

  test('lists synced hires by name, skipping fence-only rows that have no body', () => {
    putHire(db, HIRE, hireBody({ name: 'Zed' }));
    putHire(db, HIRE_B, hireBody({ name: 'Ada' }));
    db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, epoch) VALUES ('fence-only', 0, 2)`).run();
    const hires = readHires(db, MACHINE, resolve);
    expect(hires.map((h) => h.name)).toEqual(['Ada', 'Zed']);
  });

  test('a let-go hire stays listed as let go, so it can be opened and rehired', () => {
    putHire(db, HIRE, hireBody({ name: 'Zed', state: 'let_go' }));
    putHire(db, HIRE_B, hireBody({ name: 'Ada' }));
    expect(readHires(db, MACHINE, resolve).map((h) => [h.name, h.activity, h.canLead])).toEqual([['Ada', 'idle', true], ['Zed', 'let-go', false]]);
    expect(readHire(db, HIRE, MACHINE, resolve)?.activity).toBe('let-go');
  });

  test('marks a hire running when one of its jobs is', () => {
    putHire(db, HIRE, hireBody());
    db.prepare(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state) VALUES ('j1', ?, 3, 'owner', 'p', 'running')`).run(HIRE);
    expect(readHires(db, MACHINE, resolve)[0].activity).toBe('running');
  });

  test('a hire carries the label of the local account it resolves to', () => {
    putHire(db, HIRE, hireBody());
    expect(readHires(db, MACHINE, resolve)[0].accountLabel).toBe('Work');
  });

  test('a hire whose account resolves to nothing keeps the label from its reference', () => {
    putHire(db, HIRE, hireBody({ accountRef: { accountUuid: 'u-gone', email: 'g@x.com', label: 'Gone' } }));
    const detail = readHire(db, HIRE, MACHINE, resolve);
    expect(detail?.accountLabel).toBe('Gone');
    expect(detail?.accountId).toBeNull();
  });

  test("the detail lists the cached skill bundles for the hire's role that carry a hash, to pin from", () => {
    putHire(db, HIRE, hireBody());
    const bundle = (id: string, body: Record<string, unknown>) => db.prepare(`INSERT INTO crew_skill_cache (skill_id, rev, data) VALUES (?, 1, ?)`).run(id, JSON.stringify(body));
    bundle('b-po', { role: 'fresh-po', files: [{ path: 'a.md', content: 'a' }, { path: 'b.md', content: 'b' }], hash: 'h-po' });
    bundle('b-other', { role: 'care-po', files: [], hash: 'h-other' });
    bundle('b-nohash', { role: 'fresh-po', files: [] });
    expect(readHire(db, HIRE, MACHINE, resolve)?.bundles).toEqual([{ id: 'b-po', files: 2 }]);
  });

  test('a corrupt row is skipped, not thrown', () => {
    db.prepare(`INSERT INTO crew_hire_cache (hire_id, rev, data) VALUES ('bad', 1, '{not json')`).run();
    putHire(db, HIRE, hireBody());
    expect(readHires(db, MACHINE, resolve).map((h) => h.hireId)).toEqual([HIRE]);
  });

  test('the detail carries repos, cap, bundle pin and the hire routines', () => {
    putHire(db, HIRE, hireBody({ dailyTokenCap: 500_000 }));
    db.prepare(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES ('r1', ?, 1, ?)`).run(
      HIRE,
      JSON.stringify({ hireId: HIRE, cron: '0 9 * * 1-5', timezone: 'America/Chicago', prompt: 'Standup', lastFired: 1000, lastRun: null }),
    );
    db.prepare(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES ('r2', ?, 1, '{}')`).run(HIRE_B);
    db.prepare(`INSERT INTO crew_routine_cache (routine_id, hire_id, rev, data) VALUES ('r3', ?, 1, ?)`).run(
      HIRE,
      JSON.stringify({ hireId: HIRE, cron: '0 * * * *', timezone: 'UTC', prompt: 'Queue', lastFired: null, lastRun: null, businessHoursOnly: false }),
    );
    const detail = readHire(db, HIRE, MACHINE, resolve);
    expect(detail).toMatchObject({
      repos: ['acme/bodhi-fresh', 'acme/bodhi-care'],
      dailyTokenCap: 500_000,
      skillBundleId: 'bundle-1',
      skillBundleHash: 'abc123',
      accountId: 'acc-1',
      accountEmail: 'a@x.com',
    });
    expect(detail?.routines).toEqual([
      { routineId: 'r1', cron: '0 9 * * 1-5', timezone: 'America/Chicago', prompt: 'Standup', lastFired: 1000 },
      { routineId: 'r3', cron: '0 * * * *', timezone: 'UTC', prompt: 'Queue', lastFired: null, businessHoursOnly: false },
    ]);
  });

  test('an unknown hire has no detail', () => {
    expect(readHire(db, 'nope', MACHINE, resolve)).toBeNull();
  });
});

describe("the hire's 7-day usage", () => {
  const frame = (over: Partial<UsageFrame> = {}): UsageFrame => ({
    type: 'usage',
    id: 'u',
    hireId: HIRE,
    since: NOW - USAGE_WINDOW_MS,
    inputTokens: 1200,
    outputTokens: 300,
    cacheCreationTokens: 50,
    records: 5,
    ...over,
  });

  test('asks the Hub for the last 7 days and returns its tokens', async () => {
    let asked: { hireId: string; epoch: number; since: number } | null = null;
    const usage = await readHireUsage(
      { online: () => true, epochOf: () => 3, usageRead: async (hireId, epoch, since) => ((asked = { hireId, epoch, since }), frame()) },
      HIRE,
      NOW,
    );
    expect(asked).toEqual({ hireId: HIRE, epoch: 3, since: NOW - 7 * 24 * 3_600_000 });
    expect(usage).toEqual({ available: true, since: NOW - USAGE_WINDOW_MS, inputTokens: 1200, outputTokens: 300, cacheCreationTokens: 50, records: 5 });
  });

  test('offline is not available, and the Hub is not asked', async () => {
    let asked = false;
    const usage = await readHireUsage({ online: () => false, epochOf: () => 3, usageRead: async () => ((asked = true), frame()) }, HIRE, NOW);
    expect(usage).toEqual({ available: false, reason: 'offline' });
    expect(asked).toBe(false);
  });

  test('no answer is unreachable, and a thrown read is failed; neither is zero', async () => {
    expect(await readHireUsage({ online: () => true, epochOf: () => 3, usageRead: async () => null }, HIRE, NOW)).toEqual({ available: false, reason: 'unreachable' });
    const failed = await readHireUsage({ online: () => true, epochOf: () => 3, usageRead: async () => { throw new Error('boom'); } }, HIRE, NOW);
    expect(failed).toEqual({ available: false, reason: 'failed' });
  });

  test('an answer for another hire, or with a missing count, is failed', async () => {
    const other = await readHireUsage({ online: () => true, epochOf: () => 3, usageRead: async () => frame({ hireId: HIRE_B }) }, HIRE, NOW);
    expect(other).toEqual({ available: false, reason: 'failed' });
    const partial = await readHireUsage(
      { online: () => true, epochOf: () => 3, usageRead: async () => ({ ...frame(), outputTokens: undefined }) as unknown as UsageFrame },
      HIRE,
      NOW,
    );
    expect(partial).toEqual({ available: false, reason: 'failed' });
  });

  test('a hire with no known epoch is not asked about', async () => {
    const usage = await readHireUsage({ online: () => true, epochOf: () => null, usageRead: async () => frame() }, HIRE, NOW);
    expect(usage).toEqual({ available: false, reason: 'failed' });
  });
});

describe('the channels', () => {
  let handlers: Map<string, (...args: unknown[]) => unknown>;
  let db: Db;
  let edits: { hireId: string; fields: Record<string, unknown> }[];
  let changed: [string, string][];
  let hired: unknown[];
  let imported: [string, string][];
  let catalog: { id: string; label: string }[] | null;
  let jobDescriptions: boolean;
  let renamed: { hireId: string; name: string }[];
  let describeAnswer: { ok: true } | { ok: false; error: string } = { ok: true };
  let renameAnswer: { ok: true } | { ok: false; error: string };
  let directory: { people: Record<string, unknown>[]; ownerId: string | null } | null;
  let personWrites: [string | null, Record<string, unknown>][];
  let settings: CrewSettingsView | null;
  let settingEdits: unknown[][];
  let skillSaves: unknown[][];
  let githubAuth: CrewGithubAuth | null;
  let authorized: number;

  beforeEach(() => {
    settings = null;
    settingEdits = [];
    skillSaves = [];
    githubAuth = null;
    authorized = 0;
    jobDescriptions = true;
    directory = null;
    personWrites = [];
    renamed = [];
    renameAnswer = { ok: true };
    catalog = [{ id: 'all', label: 'Everything' }, { id: 'care', label: 'Care' }, { id: 'fresh', label: 'Fresh' }];
    db = crewDb().db;
    putHire(db, HIRE, hireBody());
    handlers = new Map();
    edits = [];
    changed = [];
    hired = [];
    imported = [];
    registerCrewIpc({
      handle: (channel, handler) => handlers.set(channel, handler),
      db: () => db,
      machineId: () => MACHINE,
      resolveAccount: () => null,
      accounts: () => [account('acc-1', 'Work')],
      status: () => ({ availability: 'online', owner: null }),
      online: () => true,
      epochOf: () => 3,
      usageRead: async () => null,
      sendHireEdit: (hireId, fields) => {
        edits.push({ hireId, fields });
        return true;
      },
      changeAccount: (hireId, accountId) => {
        changed.push([hireId, accountId]);
        return { ok: true };
      },
      cards: () => null,
      openCard: () => false,
      interruptedRuns: () => null,
      decideInterrupted: (jobId, resume) => (imported.push([jobId, `interrupted:${resume}`]), true),
      letGo: async () => ({ ok: false, error: 'not yet' }),
      rehire: async (hireId: string) => (edits.push({ hireId, fields: { rehire: true } }), { ok: true }),
      createHire: async (input) => (hired.push(input), { ok: true, hireId: 'h-new' }),
      hireAccounts: async () => [{ id: 'acc-1', label: 'Work', needs: null }],
      beginLink: async () => ({ step: 'stopped', message: 'x' }),
      confirmLinkOwner: () => false,
      officeEmployees: () => ['fresh-po'],
      makeHome: async (hireId) => (imported.push([hireId, 'home']), { ok: true }),
      unlink: () => ({ ok: true }),
      pinSkillBundle: async (hireId, bundleId) => (imported.push([hireId, `pin:${bundleId}`]), { ok: true }),
      importFromOffice: async (hireId, handle) => (imported.push([hireId, handle]), { ok: true, skills: 2, notes: 0, work: 3, skipped: [], failed: [] }),
      createRoutine: async (hireId, input) => (imported.push([hireId, `routine-create:${JSON.stringify(input)}`]), { ok: true }),
      updateRoutine: async (hireId, routineId) => (imported.push([hireId, `routine-update:${routineId}`]), { ok: true }),
      deleteRoutine: async (hireId, routineId) => (imported.push([hireId, `routine-delete:${routineId}`]), { ok: true }),
      defaultTimezone: () => 'Europe/London',
      products: () => catalog,
      jobDescriptions: () => jobDescriptions,
      people: async () => directory as never,
      writePerson: async (personId, fields) => (personWrites.push([personId, fields as Record<string, unknown>]), { ok: true }),
      describeHire: async (hireId: string, text: string) => {
        edits.push({ hireId, fields: { jobDescription: text } });
        return describeAnswer;
      },
      renameHire: async (hireId: string, name: string) => {
        renamed.push({ hireId, name });
        return renameAnswer;
      },
      titleHire: async (hireId: string, title: string) => {
        edits.push({ hireId, fields: { title } });
        return { ok: true };
      },
      allowBodhiApi: async (hireId: string, on: boolean) => {
        edits.push({ hireId, fields: { bodhiApi: on } });
        return { ok: true };
      },
      setRoleText: async (hireId: string, text: string) => {
        edits.push({ hireId, fields: { roleText: text } });
        return { ok: true };
      },
      skillFiles: (hireId) => (hireId === HIRE ? [{ path: 'triage/SKILL.md', content: 'Triage.' }] : null),
      saveSkillFiles: async (hireId, files) => (skillSaves.push([hireId, files]), { ok: true }),
      settings: () => settings,
      editSetting: async (scope, key, value) => (settingEdits.push([scope, key, value]), { ok: true }),
      githubAuth: () => githubAuth,
      authorizeGithub: () => (authorized++, githubAuth !== null),
      now: () => NOW,
    });
  });

  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(...args);

  test('registers every crew channel', () => {
    expect([...handlers.keys()].sort()).toEqual([
      'crew:authorizeGithub',
      'crew:beginLink',
      'crew:changeAccount',
      'crew:confirmLinkOwner',
      'crew:createHire',
      'crew:createRoutine',
      'crew:decideInterrupted',
      'crew:deleteRoutine',
      'crew:editSetting',
      'crew:getGithubAuth',
      'crew:getHire',
      'crew:getHireUsage',
      'crew:getSettings',
      'crew:getSkillFiles',
      'crew:getStatus',
      'crew:hireAccounts',
      'crew:importFromOffice',
      'crew:letGo',
      'crew:listCards',
      'crew:listHires',
      'crew:listInterrupted',
      'crew:listPeople',
      'crew:listProducts',
      'crew:listRoles',
      'crew:makeHome',
      'crew:officeEmployees',
      'crew:openCard',
      'crew:pinSkillBundle',
      'crew:rehire',
      'crew:removeAllowRule',
      'crew:saveSkillFiles',
      'crew:setBodhiApi',
      'crew:setDailyCap',
      'crew:setJobDescription',
      'crew:setLead',
      'crew:setManager',
      'crew:setName',
      'crew:setProducts',
      'crew:setRepos',
      'crew:setRoleText',
      'crew:setTitle',
      'crew:unlink',
      'crew:updateRoutine',
      'crew:writePerson',
    ]);
  });

  test("routine edits reach the main process only for a known hire, and the hire carries the owner's zone", async () => {
    expect(await call('crew:createRoutine', HIRE, { prompt: 'p', cron: '0 8 * * *', timezone: 'UTC' })).toEqual({ ok: true });
    expect(await call('crew:updateRoutine', HIRE, 'r1', { prompt: 'p', cron: '0 8 * * *', timezone: 'UTC' })).toEqual({ ok: true });
    expect(await call('crew:deleteRoutine', HIRE, 'r1')).toEqual({ ok: true });
    for (const bad of [call('crew:createRoutine', 'unknown', {}), call('crew:updateRoutine', HIRE, 42, {}), call('crew:deleteRoutine', 'unknown', 'r1')]) {
      expect(((await bad) as { ok: boolean }).ok).toBe(false);
    }
    expect(imported.filter(([, what]) => what.startsWith('routine'))).toEqual([
      [HIRE, 'routine-create:{"prompt":"p","cron":"0 8 * * *","timezone":"UTC"}'],
      [HIRE, 'routine-update:r1'],
      [HIRE, 'routine-delete:r1'],
    ]);
    expect(((await call('crew:getHire', HIRE)) as { defaultTimezone?: string }).defaultTimezone).toBe('Europe/London');
  });

  test('an Always rule kept on this machine shows on the hire and is removed only for a known hire and a held rule', async () => {
    addAllowRule(db, HIRE, 'owner', 'Bash(gh pr view:*)', 'r');
    addAllowRule(db, 'unknown', 'owner', 'Bash(gh pr view:*)', 'r');
    expect(((await call('crew:getHire', HIRE)) as { allowRules: string[] }).allowRules).toEqual(['Bash(gh pr view:*)']);
    for (const bad of [call('crew:removeAllowRule', 'unknown', 'Bash(gh pr view:*)'), call('crew:removeAllowRule', HIRE, 'Bash(git status:*)'), call('crew:removeAllowRule', HIRE, 7)]) {
      expect(((await bad) as { ok: boolean }).ok).toBe(false);
    }
    expect(await call('crew:removeAllowRule', HIRE, 'Bash(gh pr view:*)')).toEqual({ ok: true });
    expect(allowRules(db, HIRE)).toEqual([]);
    expect(allowRules(db, 'unknown')).toEqual(['Bash(gh pr view:*)']);
  });

  test('a daily cap is a positive whole number of tokens, or null for off', () => {
    expect(call('crew:setDailyCap', HIRE, 250_000)).toEqual({ ok: true });
    expect(call('crew:setDailyCap', HIRE, null)).toEqual({ ok: true });
    expect(edits.map((e) => e.fields)).toEqual([{ dailyTokenCap: 250_000 }, { dailyTokenCap: null }]);
    for (const bad of [0, -5, 1.5, Number.NaN, '100']) {
      expect((call('crew:setDailyCap', HIRE, bad) as { ok: boolean }).ok).toBe(false);
    }
    expect(edits).toHaveLength(2);
  });

  test('a job description is any text up to the cap, sent as one edit; empty clears it, and the text is not trimmed', async () => {
    expect(await call('crew:setJobDescription', HIRE, '  Keep Dependabot green.\n')).toEqual({ ok: true });
    expect(await call('crew:setJobDescription', HIRE, '')).toEqual({ ok: true });
    expect(await call('crew:setJobDescription', HIRE, 'x'.repeat(MAX_JOB_DESCRIPTION))).toEqual({ ok: true });
    expect(edits.map((e) => e.fields)).toEqual([{ jobDescription: '  Keep Dependabot green.\n' }, { jobDescription: '' }, { jobDescription: 'x'.repeat(MAX_JOB_DESCRIPTION) }]);
    for (const bad of ['x'.repeat(MAX_JOB_DESCRIPTION + 1), 'a\0b', 42, null]) {
      expect((call('crew:setJobDescription', HIRE, bad) as { ok: boolean }).ok).toBe(false);
    }
    expect((call('crew:setJobDescription', 'unknown', 'x') as { ok: boolean }).ok).toBe(false);
    expect(edits).toHaveLength(3);
    describeAnswer = { ok: false, error: "A hire's run can't edit its job description." };
    try {
      expect(await call('crew:setJobDescription', HIRE, 'x')).toEqual(describeAnswer);
    } finally {
      describeAnswer = { ok: true };
    }
  });

  test('a title is one trimmed line up to the cap, sent only for a hire whose synced body carries one', async () => {
    putHire(db, HIRE, hireBody({ title: 'Product Owner' }));
    expect((call('crew:getHire', HIRE) as { title: string | null }).title).toBe('Product Owner');
    expect(await call('crew:setTitle', HIRE, '  Product Owner, Bodhi Fresh ')).toEqual({ ok: true });
    expect(await call('crew:setTitle', HIRE, '')).toEqual({ ok: true });
    expect(await call('crew:setTitle', HIRE, 'x'.repeat(MAX_TITLE))).toEqual({ ok: true });
    expect(edits.map((e) => e.fields)).toEqual([{ title: 'Product Owner, Bodhi Fresh' }, { title: '' }, { title: 'x'.repeat(MAX_TITLE) }]);
    for (const bad of ['x'.repeat(MAX_TITLE + 1), 'two\nlines', 'a\tb', 'a\u202Eb', 42, null]) {
      expect(await call('crew:setTitle', HIRE, bad)).toEqual({ ok: false, error: expect.stringMatching(/^A title /) });
    }
    expect(await call('crew:setTitle', 'unknown', 'x')).toEqual({ ok: false, error: 'This hire has not synced to this machine yet.' });
    putHire(db, HIRE_B, hireBody({ name: 'Care PO' }));
    expect((call('crew:getHire', HIRE_B) as { title: string | null }).title).toBeNull();
    expect(await call('crew:setTitle', HIRE_B, 'x')).toEqual({ ok: false, error: 'Crew Hub needs an update before titles can change.' });
    expect(edits).toHaveLength(3);
  });

  test('Bodhi API access is a boolean, sent only for a hire whose synced body carries the flag', async () => {
    putHire(db, HIRE, hireBody({ bodhiApi: false }));
    expect((call('crew:getHire', HIRE) as { bodhiApi: boolean | null }).bodhiApi).toBe(false);
    expect(await call('crew:setBodhiApi', HIRE, true)).toEqual({ ok: true });
    expect(await call('crew:setBodhiApi', HIRE, false)).toEqual({ ok: true });
    for (const bad of ['true', 1, null, undefined]) {
      expect(await call('crew:setBodhiApi', HIRE, bad)).toEqual({ ok: false, error: 'Bodhi API access is on or off.' });
    }
    expect(await call('crew:setBodhiApi', 'unknown', true)).toEqual({ ok: false, error: 'This hire has not synced to this machine yet.' });
    putHire(db, HIRE_B, hireBody({ name: 'Care PO' }));
    expect((call('crew:getHire', HIRE_B) as { bodhiApi: boolean | null }).bodhiApi).toBeNull();
    expect(await call('crew:setBodhiApi', HIRE_B, true)).toEqual({ ok: false, error: 'Crew Hub needs an update before Bodhi API access can change.' });
    expect(edits).toEqual([{ hireId: HIRE, fields: { bodhiApi: true } }, { hireId: HIRE, fields: { bodhiApi: false } }]);
  });

  test('rehire reaches the main process only for a let-go hire, and only from a Hub whose hire bodies carry a title', async () => {
    putHire(db, HIRE, hireBody({ state: 'let_go', title: '' }));
    expect(await call('crew:rehire', HIRE)).toEqual({ ok: true });
    putHire(db, HIRE_B, hireBody({ name: 'Care PO', state: 'let_go' }));
    expect(await call('crew:rehire', HIRE_B)).toEqual({ ok: false, error: 'Crew Hub needs an update before a hire can be rehired.' });
    putHire(db, HIRE_B, hireBody({ name: 'Care PO', state: 'active', title: '' }));
    expect(await call('crew:rehire', HIRE_B)).toEqual({ ok: false, error: 'Only a hire that was let go can be rehired.' });
    expect(await call('crew:rehire', 'unknown')).toEqual({ ok: false, error: 'This hire has not synced to this machine yet.' });
    expect(edits).toEqual([{ hireId: HIRE, fields: { rehire: true } }]);
  });

  test("a Hub without job descriptions refuses the edit and the hire carries none, so the editor hides", () => {
    putHire(db, HIRE, hireBody({ jobDescription: 'Triage.' }));
    expect((call('crew:getHire', HIRE) as { jobDescription: string | null }).jobDescription).toBe('Triage.');
    putHire(db, HIRE_B, hireBody({ name: 'Ada' }));
    expect((call('crew:getHire', HIRE_B) as { jobDescription: string | null }).jobDescription).toBe('');
    jobDescriptions = false;
    expect((call('crew:getHire', HIRE) as { jobDescription: string | null }).jobDescription).toBeNull();
    expect(call('crew:setJobDescription', HIRE, 'x')).toEqual({ ok: false, error: 'Crew Hub needs an update before job descriptions can change.' });
    expect(edits).toHaveLength(0);
  });

  test('role text reaches the Hub only from a Hub that sends it, as plain text within its limit', async () => {
    expect((call('crew:getHire', HIRE) as { roleText: string | null }).roleText).toBeNull();
    expect(call('crew:setRoleText', HIRE, 'x')).toEqual({ ok: false, error: 'Crew Hub needs an update before role text can change.' });
    putHire(db, HIRE, hireBody({ roleText: 'Triage the inbox.' }));
    expect((call('crew:getHire', HIRE) as { roleText: string | null }).roleText).toBe('Triage the inbox.');
    expect(await call('crew:setRoleText', HIRE, '')).toEqual({ ok: true });
    expect(await call('crew:setRoleText', HIRE, 'x'.repeat(MAX_ROLE_TEXT))).toEqual({ ok: true });
    for (const bad of [42, 'a\0b', 'x'.repeat(MAX_ROLE_TEXT + 1)]) expect(((await call('crew:setRoleText', HIRE, bad)) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:setRoleText', 'unknown', 'x')) as { ok: boolean }).ok).toBe(false);
    expect(edits.map((e) => (e.fields.roleText as string).length)).toEqual([0, MAX_ROLE_TEXT]);
  });

  test("a hire's role text is behind once the Hub's role version moves past the one it was seeded with, until it is saved again", async () => {
    const behind = () => (call('crew:getHire', HIRE) as { roleBehind?: boolean }).roleBehind;
    const seen = () => db.prepare('SELECT role_version FROM crew_role_seen').all();
    putHire(db, HIRE, hireBody({ roleText: 'Triage.' }));
    expect(behind()).toBe(false);
    putHire(db, HIRE, hireBody({ roleText: 'Triage.', roleVersion: 'a'.repeat(64) }));
    expect(behind()).toBe(false);
    expect(seen()).toEqual([]);
    db.prepare(`INSERT INTO crew_hire_cache (hire_id, data) VALUES ('garbled', 'not json')`).run();
    initializeCrewTables(db);
    expect(seen()).toEqual([{ role_version: 'a'.repeat(64) }]);
    putHire(db, HIRE, hireBody({ roleText: 'Triage.', roleVersion: 'b'.repeat(64) }));
    expect(behind()).toBe(true);
    expect(behind()).toBe(true);
    expect(await call('crew:setRoleText', HIRE, 'Triage.')).toEqual({ ok: true });
    expect(behind()).toBe(false);
    putHire(db, HIRE, hireBody({ roleVersion: 'c'.repeat(64) }));
    expect(behind()).toBe(false);
  });

  test("skill files are read for a known hire and saved only when they can make a bundle", async () => {
    expect(call('crew:getSkillFiles', HIRE)).toEqual([{ path: 'triage/SKILL.md', content: 'Triage.' }]);
    expect(call('crew:getSkillFiles', 'unknown')).toBeNull();
    expect(await call('crew:saveSkillFiles', HIRE, [{ path: 'a/SKILL.md', content: 'A', extra: 1 }])).toEqual({ ok: true });
    expect(skillSaves).toEqual([[HIRE, [{ path: 'a/SKILL.md', content: 'A' }]]]);
    expect(((await call('crew:saveSkillFiles', 'unknown', [{ path: 'a', content: '' }])) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:saveSkillFiles', HIRE, [])) as { ok: boolean }).ok).toBe(false);
    expect(skillSaves).toHaveLength(1);
  });

  test('a skill path stays inside skills/ and appears once', () => {
    expect(skillFilesProblem([{ path: 'a/SKILL.md', content: '' }])).toBeNull();
    for (const path of ['', '/etc/passwd', '../x', 'a/../../x', 'a\\b', 'a//b', './a']) expect(skillFilesProblem([{ path, content: '' }])).not.toBeNull();
    expect(skillFilesProblem([{ path: 'a', content: '' }, { path: 'a', content: 'x' }])).toContain('twice');
    expect(skillFilesProblem([{ path: 'a', content: 'x\0' }])).not.toBeNull();
    expect(skillFilesProblem('nope')).not.toBeNull();
  });

  test('settings pass through as the Hub sent them, and an edit names a setting it sent with a value of a setting type', async () => {
    expect(call('crew:getSettings')).toBeNull();
    expect(call('crew:editSetting', 'org', 'gateway.timeoutMs', 5)).toEqual({ ok: false, error: 'That setting is not on this machine.' });
    settings = { admin: false, entries: [{ scope: 'org', key: 'gateway.timeoutMs', value: 600000, defaultValue: 600000, updatedBy: null, updatedAt: null }] };
    expect(call('crew:getSettings')).toEqual(settings);
    expect(await call('crew:editSetting', 'org', 'gateway.timeoutMs', 5)).toEqual({ ok: true });
    expect(await call('crew:editSetting', 'org', 'gateway.timeoutMs', null)).toEqual({ ok: true });
    for (const bad of [{ a: 1 }, [1], Infinity, undefined]) expect(((await call('crew:editSetting', 'org', 'gateway.timeoutMs', bad)) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:editSetting', HIRE, 'gateway.timeoutMs', 5)) as { ok: boolean }).ok).toBe(false);
    expect(settingEdits).toEqual([['org', 'gateway.timeoutMs', 5], ['org', 'gateway.timeoutMs', null]]);
  });

  test('the GitHub link is read and opened only through the main process', () => {
    expect(call('crew:getGithubAuth')).toBeNull();
    expect(call('crew:authorizeGithub')).toBe(false);
    githubAuth = { authorizedAt: null, lostAt: null, login: null };
    expect(call('crew:getGithubAuth')).toEqual(githubAuth);
    expect(call('crew:authorizeGithub')).toBe(true);
    expect(authorized).toBe(2);
  });

  test("a name is trimmed and can't be empty, and the Hub's refusal comes back as it was given", async () => {
    expect(await call('crew:setName', HIRE, '  Dependabot Dave ')).toEqual({ ok: true });
    expect(renamed).toEqual([{ hireId: HIRE, name: 'Dependabot Dave' }]);
    for (const bad of ['', '   ', 42, 'x'.repeat(65)]) expect(((await call('crew:setName', HIRE, bad)) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:setName', 'unknown', 'Dave')) as { ok: boolean }).ok).toBe(false);
    expect(renamed).toHaveLength(1);
    renameAnswer = { ok: false, error: 'You already have a hire with that name. Pick another.' };
    expect(await call('crew:setName', HIRE, 'Ada')).toEqual(renameAnswer);
  });

  test('repos can only be removed: trimmed, deduplicated, and any addition is refused here', () => {
    expect(call('crew:setRepos', HIRE, [' ACME/bodhi-fresh ', 'acme/bodhi-fresh'])).toEqual({ ok: true });
    expect(edits[0].fields).toEqual({ repos: ['ACME/bodhi-fresh'] });
    expect(call('crew:setRepos', HIRE, ['acme/bodhi-care'])).toEqual({ ok: true });
    const added = call('crew:setRepos', HIRE, ['acme/bodhi-care', 'acme/bodhi-pulse']) as { ok: boolean; error?: string };
    expect(added.ok).toBe(false);
    expect(added.error).toContain('grant card');
    expect((call('crew:setRepos', HIRE, ['acme/bodhi-care', '']) as { ok: boolean }).ok).toBe(false);
    expect((call('crew:setRepos', HIRE, 'acme/bodhi-care') as { ok: boolean }).ok).toBe(false);
    expect(edits).toHaveLength(2);
  });

  test('a hire holds at most 500 repos', () => {
    const many = Array.from({ length: 501 }, (_, i) => `acme/r${i}`);
    putHire(db, HIRE, hireBody({ repos: many }));
    expect(call('crew:setRepos', HIRE, many)).toEqual({ ok: false, error: 'A hire holds at most 500 repos.' });
    expect(call('crew:setRepos', HIRE, many.slice(0, 500))).toEqual({ ok: true });
    expect(edits).toHaveLength(1);
  });

  test('the product list carries only id and label to the renderer', () => {
    catalog = [{ id: 'care', label: 'Care', repos: ['bodhi-care'], patterns: ['bodhi-care-*'], exclude: [] } as { id: string; label: string }];
    expect(call('crew:listProducts')).toEqual([{ id: 'care', label: 'Care' }]);
    catalog = null;
    expect(call('crew:listProducts')).toBeNull();
  });

  test('products are checked against the catalog, Everything alone, and refused with no catalog', () => {
    expect(call('crew:setProducts', HIRE, ['care', 'fresh'])).toEqual({ ok: true });
    expect(call('crew:setProducts', HIRE, ['all'])).toEqual({ ok: true });
    for (const bad of [[], ['all', 'care'], ['nope'], 'care']) expect((call('crew:setProducts', HIRE, bad) as { ok: boolean }).ok).toBe(false);
    catalog = null;
    expect((call('crew:setProducts', HIRE, ['care']) as { ok: boolean }).ok).toBe(false);
    expect(edits.map((e) => e.fields)).toEqual([{ products: ['care', 'fresh'] }, { products: ['all'] }]);
  });

  test('a lead is one of the choices or null, and with no catalog it cannot change', () => {
    putHire(db, HIRE_B, hireBody({ name: 'Ada' }));
    expect(call('crew:setLead', HIRE, HIRE_B)).toEqual({ ok: true });
    expect(call('crew:setLead', HIRE, null)).toEqual({ ok: true });
    expect((call('crew:setLead', HIRE, HIRE) as { ok: boolean }).ok).toBe(false);
    expect((call('crew:setLead', HIRE, 'unknown') as { ok: boolean }).ok).toBe(false);
    catalog = null;
    expect((call('crew:setLead', HIRE, HIRE_B) as { ok: boolean }).ok).toBe(false);
    expect(edits.map((e) => e.fields)).toEqual([{ leadHireId: HIRE_B }, { leadHireId: null }]);
  });

  const person = (n: number, name: string, managerId: string | null = null) => ({
    id: uuid(n), name, upn: null, githubLogin: null, aliases: [], title: '', about: '', responsibilities: '', workingHours: null, timezone: '', managerId,
  });
  const input = (over: Record<string, unknown> = {}) => ({
    name: 'Bea', githubLogin: null, aliases: [], title: 'CTO', about: '', responsibilities: '', workingHours: null, timezone: '', managerId: null, ...over,
  });

  test('a hire reports to a person only when its Hub sends the key, and only to a person in the directory', async () => {
    directory = { people: [person(90, 'Bea')], ownerId: null };
    expect(((await call('crew:setManager', HIRE, uuid(90))) as { error: string }).error).toContain('needs an update');
    expect(((await call('crew:getHire', HIRE)) as Record<string, unknown>)).not.toHaveProperty('reportsToPersonId');
    putHire(db, HIRE, hireBody({ reportsToPersonId: null }));
    expect(((await call('crew:getHire', HIRE)) as { reportsToPersonId: unknown }).reportsToPersonId).toBe(null);
    expect(await call('crew:setManager', HIRE, uuid(90))).toEqual({ ok: true });
    expect(await call('crew:setManager', HIRE, null)).toEqual({ ok: true });
    expect(((await call('crew:setManager', HIRE, uuid(91))) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:setManager', 'unknown', uuid(90))) as { ok: boolean }).ok).toBe(false);
    expect(edits.map((e) => e.fields)).toEqual([{ reportsToPersonId: uuid(90), leadHireId: null }, { reportsToPersonId: null }]);
  });

  test('a lead hire clears a person manager, but only on a Hub that sends the key', () => {
    putHire(db, HIRE_B, hireBody({ name: 'Ada' }));
    expect(call('crew:setLead', HIRE, HIRE_B)).toEqual({ ok: true });
    putHire(db, HIRE, hireBody({ reportsToPersonId: uuid(90) }));
    expect(call('crew:setLead', HIRE, HIRE_B)).toEqual({ ok: true });
    expect(call('crew:setLead', HIRE, null)).toEqual({ ok: true });
    expect(edits.map((e) => e.fields)).toEqual([{ leadHireId: HIRE_B }, { leadHireId: HIRE_B, reportsToPersonId: null }, { leadHireId: null }]);
  });

  test('a person is written only to a Hub with a directory, with checked fields and a manager from it', async () => {
    expect(((await call('crew:writePerson', null, input())) as { error: string }).error).toContain('needs an update');
    directory = { people: [person(90, 'Bea'), person(91, 'Cal', uuid(90))], ownerId: null };
    expect(await call('crew:writePerson', null, input({ name: ' Dee ', githubLogin: '@dee', aliases: ['D', 'D', ' '], workingHours: { days: [5, 1], start: '09:00', end: '17:00' }, timezone: 'UTC' }))).toEqual({ ok: true });
    expect(personWrites[0]).toEqual([null, { name: 'Dee', title: 'CTO', about: '', responsibilities: '', aliases: ['D'], githubLogin: 'dee', timezone: 'UTC', workingHours: { days: [1, 5], start: '09:00', end: '17:00' }, managerId: null }]);
    expect(await call('crew:writePerson', uuid(91), input({ managerId: uuid(90) }))).toEqual({ ok: true });
    const refused = async (personId: string | null, over: Record<string, unknown>) => ((await call('crew:writePerson', personId, input(over))) as { error?: string }).error;
    expect(await refused(null, { name: '  ' })).toContain('name');
    expect(await refused(null, { title: 'x'.repeat(101) })).toContain('title');
    expect(await refused(null, { githubLogin: 'not a login' })).toContain('GitHub');
    expect(await refused(null, { timezone: 'Mars/Base' })).toContain('time zone');
    expect(await refused(null, { workingHours: { days: [], start: '09:00', end: '17:00' } })).toContain('days');
    expect(await refused(null, { workingHours: { days: [1], start: '9am', end: '17:00' } })).toContain('HH:MM');
    expect(await refused(null, { workingHours: { days: [1], start: '17:00', end: '09:00' } })).toContain('end after');
    expect(await refused(null, { managerId: uuid(99) })).toContain('manager');
    expect(await refused(uuid(90), { managerId: uuid(91) })).toContain('under themselves');
    expect(await refused(uuid(90), { managerId: uuid(90) })).toContain('manager');
    expect(await refused(uuid(98), {})).toContain('no longer');
    expect(await refused(null, { email: 'not an address' })).toContain('email');
    expect(personWrites).toHaveLength(2);
    expect(personWrites[1]).toEqual([uuid(91), { name: 'Bea', title: 'CTO', about: '', responsibilities: '', timezone: null, workingHours: null, managerId: uuid(90) }]);
    expect(await call('crew:writePerson', uuid(91), input({ name: 'Cal', email: 'cal@example.com' }))).toEqual({ ok: true });
    expect(personWrites[2][1]).toMatchObject({ email: 'cal@example.com' });
    expect(personWrites[2][1]).not.toHaveProperty('name');
  });

  test('the hire carries its products, lead choices and reports, and a let-go lead reads as none', () => {
    putHire(db, HIRE_B, hireBody({ name: 'Ada', leadHireId: HIRE, products: ['care'] }));
    putHire(db, HIRE, hireBody({ products: ['all'] }));
    const lead = call('crew:getHire', HIRE) as { products: string[]; reports: unknown[]; leadChoices: unknown[] };
    expect(lead.products).toEqual(['all']);
    expect(lead.reports).toEqual([{ hireId: HIRE_B, name: 'Ada' }]);
    expect(lead.leadChoices).toEqual([]);
    const report = call('crew:getHire', HIRE_B) as { leadHireId: string | null };
    expect(report.leadHireId).toBe(HIRE);
    putHire(db, HIRE, hireBody({ state: 'let_go' }));
    expect((call('crew:getHire', HIRE_B) as { leadHireId: string | null }).leadHireId).toBeNull();
  });

  test('a bundle pin names a synced hire and a bundle id', async () => {
    expect(await call('crew:pinSkillBundle', HIRE, 'b-po')).toEqual({ ok: true });
    expect(((await call('crew:pinSkillBundle', 'unknown', 'b-po')) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:pinSkillBundle', HIRE, 42)) as { ok: boolean }).ok).toBe(false);
    expect(imported).toEqual([[HIRE, 'pin:b-po']]);
  });

  test('an Office import names a synced hire and an Office employee found here', async () => {
    expect(call('crew:officeEmployees')).toEqual(['fresh-po']);
    expect(await call('crew:importFromOffice', HIRE, 'fresh-po')).toMatchObject({ ok: true, skills: 2, work: 3 });
    expect(((await call('crew:importFromOffice', HIRE, '../core-po')) as { ok: boolean }).ok).toBe(false);
    expect(((await call('crew:importFromOffice', 'unknown', 'fresh-po')) as { ok: boolean }).ok).toBe(false);
    expect(imported).toEqual([[HIRE, 'fresh-po']]);
  });

  test('make this machine home names a synced hire', async () => {
    expect(await call('crew:makeHome', HIRE)).toEqual({ ok: true });
    expect(((await call('crew:makeHome', 'unknown')) as { ok: boolean }).ok).toBe(false);
    expect(imported).toEqual([[HIRE, 'home']]);
    expect(call('crew:unlink')).toEqual({ ok: true });
  });

  test('an edit to a hire this machine has not synced is refused', () => {
    expect((call('crew:setDailyCap', 'unknown', 10) as { ok: boolean }).ok).toBe(false);
    expect(edits).toHaveLength(0);
  });

  test('an account change names a local account', () => {
    expect(call('crew:changeAccount', HIRE, 'acc-1')).toEqual({ ok: true });
    expect(changed).toEqual([[HIRE, 'acc-1']]);
    expect((call('crew:changeAccount', HIRE, 'nobody') as { ok: boolean }).ok).toBe(false);
  });

  test('unreadable cards stay null, so the inbox never claims to be empty', () => {
    expect(call('crew:listCards')).toBeNull();
    expect(call('crew:listInterrupted')).toBeNull();
  });

  test('an interrupted run is resumed or discarded by id and a plain yes or no, nothing else', () => {
    expect(call('crew:decideInterrupted', 'j1', true)).toBe(true);
    expect(call('crew:decideInterrupted', 'j2', false)).toBe(true);
    expect(call('crew:decideInterrupted', 'j3', 'yes')).toBe(false);
    expect(call('crew:decideInterrupted', 7, true)).toBe(false);
    expect(imported).toEqual([['j1', 'interrupted:true'], ['j2', 'interrupted:false']]);
  });

  test('a hire is made from the three fields the form sends, and nothing else', async () => {
    const input = { name: 'Fresh PO', roleId: 'fresh-po', accountId: 'acc-1', homeMachineId: 'other' };
    expect(await call('crew:createHire', input)).toEqual({ ok: true, hireId: 'h-new' });
    expect(hired).toEqual([{ name: 'Fresh PO', roleId: 'fresh-po', accountId: 'acc-1' }]);
  });

  test('the Hire form reads its accounts from the main process', async () => {
    expect(await call('crew:hireAccounts')).toEqual([{ id: 'acc-1', label: 'Work', needs: null }]);
  });

  test('a hire request that is not an object is refused before it reaches the Hub', async () => {
    for (const bad of [null, 'x', ['a']]) expect(((await call('crew:createHire', bad)) as { ok: boolean }).ok).toBe(false);
    expect(hired).toHaveLength(0);
  });

  test('roles come from the synced cache by name, without deleted ones', () => {
    db.prepare(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('fresh-po', 1, '{"role":"fresh-po","roleMd":"# Fresh"}')`).run();
    db.prepare(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('care-po', 1, '{"role":"care-po"}')`).run();
    db.prepare(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('gone', 1, '{"deleted":true}')`).run();
    db.prepare(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('bad', 1, '{not json')`).run();
    expect(call('crew:listRoles')).toEqual([
      { roleId: 'care-po', name: 'care-po' },
      { roleId: 'fresh-po', name: 'fresh-po' },
    ]);
  });

  test("the usage channel answers not available when the Hub doesn't", async () => {
    expect(await call('crew:getHireUsage', HIRE)).toEqual({ available: false, reason: 'unreachable' });
  });
});

describe('linking from the renderer', () => {
  test('a machine with no machine id is unlinked whatever the client says', () => {
    expect(crewStatusFrom('idle', null, false)).toEqual({ availability: 'unlinked', owner: null });
  });

  test('the codes and the owner question pass through', async () => {
    const { linkViewFrom } = await import('../ipc');
    expect(linkViewFrom({ step: 'show-codes', name: 'Mac', confirmCode: 'ABC123' })).toEqual({ step: 'show-codes', name: 'Mac', confirmCode: 'ABC123' });
    expect(linkViewFrom({ step: 'confirm-owner', ownerName: 'B', ownerUpn: 'b@x' })).toEqual({ step: 'confirm-owner', ownerName: 'B', ownerUpn: 'b@x' });
  });

  test('a Hub that cannot be reached reads as unavailable, not an error', async () => {
    const { linkViewFrom } = await import('../ipc');
    const view = linkViewFrom({ step: 'stopped', result: { kind: 'unreachable' } });
    expect(view).toEqual({ step: 'stopped', message: "Crew isn't available right now. Try linking again later." });
  });

  test('a rate limit says when to try again', async () => {
    const { linkViewFrom } = await import('../ipc');
    const view = linkViewFrom({ step: 'stopped', result: { kind: 'rate-limited', retryAfterSeconds: 30 } });
    expect(view).toEqual({ step: 'stopped', message: 'Too many tries. Try again in 30 seconds.' });
  });
});
