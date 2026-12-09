import { afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'events';
import type { ClaudeAccount } from '../../../shared/types';
import { EDIT_REFUSALS } from '../protocol';
import type { EditInput } from '../sync';

const opened: string[] = [];
mock.module('electron-log', () => ({ default: { debug: () => {}, warn: () => {}, info: () => {}, error: () => {} } }));
mock.module('electron', () => ({
  app: { getPath: () => '/nonexistent/userData', getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' },
  shell: { openExternal: async (url: string) => void opened.push(url) },
}));
const { crewDb } = await import('./crew-db');
const { db, raw } = crewDb();
raw.query(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('fresh-po', 1, '{"role":"fresh-po"}')`).run();

const ACCOUNTS = [
  { id: 'a1', label: 'Work', configDir: '/acct/a1', email: 'w@x.com' },
  { id: 'a2', label: 'Personal', configDir: '/acct/a2', email: 'p@x.com' },
] as ClaudeAccount[];
const hostIdentity: Record<string, { accountUuid: string | null; email: string | null; loggedIn?: boolean }> = {};
const wslAsked: string[] = [];
let wslIdentity: ((id: string) => Promise<{ accountUuid: string; email: string } | null>) | null = null;

mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../../repositories/accounts', () => ({ getAllAccounts: () => ACCOUNTS }));
mock.module('../../repositories/preferences', () => ({ getPreference: () => null }));
mock.module('../../account-identity', () => ({
  resolveAccountIdentity: (dir: string) => hostIdentity[dir] ?? { accountUuid: null, email: null },
}));
mock.module('../crew-token', () => ({
  CrewSignIn: class {
    mode() {
      return 'login';
    }
    signedIn(_id: string, loggedIn: boolean | undefined) {
      return loggedIn !== false;
    }
  },
}));
let runtimeNow: unknown = null;
mock.module('../crew-main', () => ({
  crewHomeDeps: () => null,
  crewRuntime: () => runtimeNow,
  crewWindowsLoggedIn: () => async (id: string) => (wslAsked.push(id), true),
  crewWindowsIdentity: () => wslIdentity,
}));
const sent: EditInput[] = [];
const features = new Set(['job-description']);
const settingEdits: unknown[][] = [];
const chatSent: unknown[][] = [];
let chatOn = false;
let editAnswer: Record<string, unknown> = { result: 'applied', objectId: 'made-1' };
const hub = Object.assign(new EventEmitter(), {
  getStatus: () => 'online',
  has: (feature: string) => features.has(feature),
  chatReady: () => chatOn,
  chatSend: async (...args: unknown[]) => (chatSent.push(args), { state: 'ack' }),
  owner: () => null,
  products: () => [{ id: 'all', label: 'Everything' }, { id: 'care', label: 'Care' }],
  fence: { known: () => null },
  forgetHire: () => {},
  cachedBody: (kind: string, id: string) => (kind === 'skill_bundle' && id === 'made-1' ? { hash: 'hash-1' } : undefined),
  fetchObject: () => void setTimeout(() => hub.emit('synced'), 0),
  sendSettingEdit(scope: string, key: string, value: unknown, id: string) {
    if (!features.has('live-settings')) return null;
    settingEdits.push([scope, key, value]);
    setTimeout(() => hub.emit('edit-result', { type: 'edit_result', id, ...editAnswer }), 0);
    return id;
  },
  sendEdit(input: EditInput) {
    sent.push(input);
    setTimeout(() => hub.emit('edit-result', { type: 'edit_result', id: input.id ?? 'e1', ...editAnswer }), 0);
    return 'e1';
  },
});
mock.module('../hub-service', () => ({ getCrewHub: () => hub, newLinkFlow: () => null }));

const { wireCrewIpc, ownerIdIn, personWriteAnswer } = await import('../ipc-wiring');
const { liveSettings } = await import('../live-settings');
const { githubTrust } = await import('../github-trust');
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const chatEvents: unknown[] = [];
wireCrewIpc((channel, fn) => void handlers.set(channel, fn), () => {}, (event) => chatEvents.push(event));
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(...args);

const realPlatform = process.platform;
const onPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p });
afterEach(() => {
  onPlatform(realPlatform);
  sent.length = 0;
  wslAsked.length = 0;
  wslIdentity = null;
  for (const k of Object.keys(hostIdentity)) delete hostIdentity[k];
});

describe('the Crew IPC wiring', () => {
  test('the product list is the connected Hub catalog', async () => {
    expect(await call('crew:listProducts')).toEqual([{ id: 'all', label: 'Everything' }, { id: 'care', label: 'Care' }]);
  });

  test('status says whether chat is open, and a welcome tells open chats to re-read', async () => {
    expect(await call('crew:getStatus')).toMatchObject({ chat: false });
    chatOn = true;
    expect(await call('crew:getStatus')).toMatchObject({ chat: true });
    hub.emit('welcome');
    expect(chatEvents.at(-1)).toEqual({ type: 'resync', available: true });
    chatOn = false;
  });

  test('chat reaches the Hub only for a hire synced to this machine', async () => {
    const hireId = '33333333-3333-4333-8333-333333333333';
    const id = '44444444-4444-4444-8444-444444444444';
    expect(await call('crew:chatSend', id, hireId, 'hi')).toMatchObject({ ok: false, retry: false });
    raw.query(`INSERT INTO crew_hire_cache (hire_id, rev) VALUES (?, 0)`).run(hireId);
    expect(await call('crew:chatSend', id, hireId, 'hi')).toMatchObject({ ok: false, retry: false });
    raw.query(`UPDATE crew_hire_cache SET rev = 2 WHERE hire_id = ?`).run(hireId);
    expect(await call('crew:chatSend', id, hireId, 'hi')).toEqual({ ok: true });
    expect(chatSent).toEqual([[id, hireId, 'hi']]);
  });

  test("the owner's Settings edits carry no epoch, so the Hub never takes them for a run's", async () => {
    const hireId = '55555555-5555-4555-8555-555555555555';
    const lead = '66666666-6666-4666-8666-666666666666';
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 4, '{"name":"Dave","state":"active"}')`).run(hireId);
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, epoch, data) VALUES (?, 1, 2, '{"name":"Ada","state":"active"}')`).run(lead);
    expect(await call('crew:setLead', hireId, lead)).toEqual({ ok: true });
    expect(await call('crew:setDailyCap', hireId, 1000)).toEqual({ ok: true });
    expect(await call('crew:setJobDescription', hireId, 'Keep Dependabot green.')).toEqual({ ok: true });
    expect(await call('crew:setName', hireId, ' Dave ')).toEqual({ ok: true });
    raw.query(`UPDATE crew_hire_cache SET data = json_set(data, '$.title', '') WHERE hire_id = ?`).run(hireId);
    expect(await call('crew:setTitle', hireId, 'Fresh triage')).toEqual({ ok: true });
    expect(sent.map((e) => [e.epoch, e.fields])).toEqual([
      [null, { leadHireId: lead }],
      [null, { dailyTokenCap: 1000 }],
      [null, { jobDescription: 'Keep Dependabot green.' }],
      [null, { name: 'Dave' }],
      [null, { title: 'Fresh triage' }],
    ]);
    sent.length = 0;
    await call('crew:letGo', hireId);
    expect(sent.map((e) => [e.op, e.epoch])).toEqual([['delete', null]]);
    sent.length = 0;
    raw.query(`UPDATE crew_hire_cache SET data = json_set(data, '$.state', 'let_go') WHERE hire_id = ?`).run(hireId);
    await call('crew:rehire', hireId);
    expect(sent).toEqual([{ op: 'rehire', kind: 'hire', objectId: hireId, epoch: null, fields: {} }]);
  });

  test('the Bodhi API toggle sends the state it was switched to, off as well as on', async () => {
    const hireId = '88888888-8888-4888-8888-888888888888';
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, '{"name":"Eve","state":"active","bodhiApi":true}')`).run(hireId);
    sent.length = 0;
    expect(await call('crew:setBodhiApi', hireId, false)).toEqual({ ok: true });
    expect(await call('crew:setBodhiApi', hireId, true)).toEqual({ ok: true });
    expect(sent.map((e) => [e.objectId, e.epoch, e.fields])).toEqual([
      [hireId, null, { bodhiApi: false }],
      [hireId, null, { bodhiApi: true }],
    ]);
  });

  test('a rename or job description the Hub refuses says why, in plain words when it is a name already taken', async () => {
    const hireId = '77777777-7777-4777-8777-777777777777';
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, '{"name":"Dave"}')`).run(hireId);
    editAnswer = { result: 'refused', why: EDIT_REFUSALS.nameTaken };
    try {
      expect(await call('crew:setName', hireId, 'Ada')).toEqual({ ok: false, error: 'You already have a hire with that name. Pick another.' });
      editAnswer = { result: 'refused', why: 'not the owner' };
      expect(await call('crew:setName', hireId, 'Ada')).toEqual({ ok: false, error: 'not the owner' });
      editAnswer = { result: 'refused', why: "a hire's run can't edit its job description" };
      expect(await call('crew:setJobDescription', hireId, 'Triage.')).toEqual({ ok: false, error: "a hire's run can't edit its job description" });
    } finally {
      editAnswer = { result: 'applied', objectId: 'made-1' };
    }
  });

  test('role text goes as an owner edit with no epoch, so the Hub never takes it for a run', async () => {
    const hireId = '99999999-9999-4999-8999-999999999999';
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, '{"name":"Rae","state":"active","roleText":"Old."}')`).run(hireId);
    expect(await call('crew:setRoleText', hireId, 'New.')).toEqual({ ok: true });
    expect(sent.map((e) => [e.op, e.kind, e.epoch, e.fields])).toEqual([['update', 'hire', null, { roleText: 'New.' }]]);
  });

  test('saved skill files become a new bundle for the hire, pinned by the hash the Hub gave it', async () => {
    const hireId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, data) VALUES (?, 1, '{"name":"Sky","state":"active","roleId":"fresh-po","roleText":""}')`).run(hireId);
    const files = [{ path: 'triage/SKILL.md', content: 'Triage.' }];
    expect(await call('crew:saveSkillFiles', hireId, files)).toEqual({ ok: true });
    expect(sent.map((e) => [e.op, e.kind, e.fields])).toEqual([
      ['create', 'skill_bundle', { role: 'fresh-po', files }],
      ['update', 'hire', { skillBundleId: 'made-1', skillBundleHash: 'hash-1' }],
    ]);
  });

  test('settings show only from a Hub that advertised live-settings and sent them, and a refusal says why', async () => {
    const entry = { scope: 'org', key: 'gateway.timeoutMs', value: 1000, defaultValue: 600000, updatedBy: 'b@x.com', updatedAt: 5 };
    expect(call('crew:getSettings')).toBeNull();
    liveSettings.apply({ entries: [entry], at: 10 });
    expect(call('crew:getSettings')).toBeNull();
    features.add('live-settings');
    try {
      expect(call('crew:getSettings')).toEqual({ entries: [entry], admin: false });
      liveSettings.apply({ entries: [entry], at: 11, admin: true });
      expect(call('crew:getSettings')).toEqual({ entries: [entry], admin: true });
      expect(await call('crew:editSetting', 'org', 'gateway.timeoutMs', 2000)).toEqual({ ok: true });
      editAnswer = { result: 'refused', code: 'setting-admin-only' };
      expect(await call('crew:editSetting', 'org', 'gateway.timeoutMs', null)).toEqual({ ok: false, error: 'Only a Crew admin can change an org-wide setting.' });
      expect(settingEdits).toEqual([['org', 'gateway.timeoutMs', 2000], ['org', 'gateway.timeoutMs', null]]);
    } finally {
      editAnswer = { result: 'applied', objectId: 'made-1' };
      features.delete('live-settings');
      liveSettings.clear();
    }
  });

  test('the GitHub link shows only with owner-token, never hands the URL to the renderer, and opens only https', async () => {
    githubTrust.applyAuth({ authorizedAt: null, lostAt: null, login: null, authorizeUrl: 'https://crew.example/link?github=1' });
    expect(call('crew:getGithubAuth')).toBeNull();
    expect(call('crew:authorizeGithub')).toBe(false);
    features.add('owner-token');
    try {
      expect(call('crew:getGithubAuth')).toEqual({ authorizedAt: null, lostAt: null, login: null });
      expect(call('crew:authorizeGithub')).toBe(true);
      githubTrust.applyAuth({ authorizedAt: null, lostAt: null, login: null, authorizeUrl: 'file:///etc/passwd' });
      expect(call('crew:authorizeGithub')).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(opened).toEqual(['https://crew.example/link?github=1']);
    } finally {
      features.delete('owner-token');
      githubTrust.clear();
    }
  });

  test('a stopped run is discarded only while the runtime can tell its sender; resume needs no runtime', () => {
    const job = (n: number) => `5555555${n}-5555-4555-8555-555555555555`;
    for (const n of [1, 2, 3]) raw.query(`INSERT INTO crew_job (id, hire_id, epoch, scope, requested_by, state, resume_ask) VALUES (?, 'h1', 1, 'owner', 'p', 'parked', 1)`).run(job(n));
    const state = (n: number) => (raw.query(`SELECT state FROM crew_job WHERE id = ?`).get(job(n)) as { state: string }).state;
    expect(call('crew:decideInterrupted', job(1), false)).toBe(false);
    expect(state(1)).toBe('parked');
    expect(call('crew:decideInterrupted', job(2), true)).toBe(true);
    const replies: [string, string][] = [];
    runtimeNow = { reply: (id: string, text: string) => (replies.push([id, text]), true), loop: { tick: async () => {} } };
    expect(call('crew:decideInterrupted', job(3), false)).toBe(true);
    runtimeNow = null;
    expect(replies.map(([id]) => id)).toEqual([job(3)]);
    expect([state(1), state(2), state(3)]).toEqual(['parked', 'queued', 'dropped']);
  });

  test('registers no repo picker channel', () => {
    expect(handlers.has('crew:createHire')).toBe(true);
    expect(handlers.has('crew:hireAccounts')).toBe(true);
    expect(handlers.has('crew:hireRepos')).toBe(false);
  });

  test('a hire is made on the account the form picked, named by its own identity', async () => {
    onPlatform('darwin');
    hostIdentity['/acct/a1'] = { accountUuid: 'u-a1', email: 'w@x.com' };
    hostIdentity['/acct/a2'] = { accountUuid: 'u-a2', email: 'p@x.com' };
    const result = await call('crew:createHire', { name: 'Fresh PO', roleId: 'fresh-po', accountId: 'a2', products: ['care'] });
    expect((result as { ok: boolean }).ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].fields).toEqual({
      name: 'Fresh PO',
      roleId: 'fresh-po',
      accountRef: { accountUuid: 'u-a2', email: 'p@x.com', label: 'Personal' },
      products: ['care'],
      repos: [],
    });
  });

  test('on Windows a submit checks only the picked account, and one signed in only inside BodhiCrew is named from there', async () => {
    onPlatform('win32');
    wslIdentity = async (id) => ({ accountUuid: `w-${id}`, email: `${id}@wsl.x` });
    const result = await call('crew:createHire', { name: 'Fresh PO', roleId: 'fresh-po', accountId: 'a2', products: ['care'] });
    expect((result as { ok: boolean }).ok).toBe(true);
    expect(wslAsked).toEqual(['a2']);
    expect(sent[0].fields.accountRef).toEqual({ accountUuid: 'w-a2', email: 'a2@wsl.x', label: 'Personal' });
  });

  test('a routine made from the panel answers ok without the id the Hub gave it', async () => {
    raw.query(`INSERT OR IGNORE INTO crew_hire_cache (hire_id, rev, data) VALUES ('h-routine', 1, '{}')`).run();
    expect(await call('crew:createRoutine', 'h-routine', { cron: '0 7 * * *', timezone: 'UTC', prompt: 'Triage.' })).toEqual({ ok: true });
    expect(sent[0]).toMatchObject({ op: 'create', kind: 'routine', hireId: 'h-routine' });
    expect(await call('crew:createRoutine', 'h-routine', { cron: 'daily', timezone: 'UTC', prompt: 'Triage.' })).toEqual({ ok: false, error: expect.stringContaining('five cron fields') });
  });

  test('on Windows the account list counts a login inside BodhiCrew as signed in', async () => {
    onPlatform('win32');
    wslIdentity = async (id) => (id === 'a1' ? { accountUuid: 'w-a1', email: 'a1@wsl.x' } : null);
    expect(await call('crew:hireAccounts')).toEqual([
      { id: 'a1', label: 'Work', needs: null },
      { id: 'a2', label: 'Personal', needs: 'sign-in' },
    ]);
  });
});

describe("the owner's directory entry", () => {
  const people = [{ id: 'p1', upn: 'Ann@X.com' }, { id: 'p2', upn: null }];
  test('is theirs by upn, ignoring case, else the one their hires name', () => {
    expect(ownerIdIn(people, 'ann@x.com', ['p2'])).toBe('p1');
    expect(ownerIdIn(people, 'bo@x.com', ['p9', 'p2'])).toBe('p2');
    expect(ownerIdIn(people, null, ['p9'])).toBe(null);
  });
});

describe("the answer to a person's write", () => {
  const hub = () => new EventEmitter() as unknown as Parameters<typeof personWriteAnswer>[0];
  test('a refused frame is a refusal, not silence', async () => {
    const h = hub();
    const answer = personWriteAnswer(h, 'w1', 5_000);
    (h as unknown as EventEmitter).emit('refused', { type: 'refused', id: 'other', reason: 'denied' });
    (h as unknown as EventEmitter).emit('refused', { type: 'refused', id: 'w1', reason: 'rate-limited' });
    expect(await answer).toEqual({ ok: false, error: "Crew Hub refused the person's details (rate-limited)." });
    expect((h as unknown as EventEmitter).listenerCount('refused') + (h as unknown as EventEmitter).listenerCount('edit-result')).toBe(0);
  });

  test('an applied edit_result is ok, and no answer says so', async () => {
    const h = hub();
    const answer = personWriteAnswer(h, 'w2', 5_000);
    (h as unknown as EventEmitter).emit('edit-result', { type: 'edit_result', id: 'w2', result: 'applied' });
    expect(await answer).toEqual({ ok: true });
    expect(await personWriteAnswer(hub(), 'w3', 5)).toEqual({ ok: false, error: "Crew Hub hasn't answered yet; the change may still apply." });
  });
});
