import { describe, expect, mock, test } from 'bun:test';

mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));

const { accountsToCheck, createHire, hireAccounts, loginEvidence, NO_CATALOG, refsWithWsl, signedInHere } = await import('../hire');
import type { HireDeps } from '../hire';
import type { ClaudeAccount } from '../../../shared/types';
import type { EditResultFrame } from '../protocol';
import type { EditInput } from '../sync';
import { crewDb, uuid } from './crew-db';

const ACCOUNT = { id: 'a1', label: 'Work Max', configDir: '/acct/a1', email: 'b@x.com' } as ClaudeAccount;

function setup(answer: EditResultFrame['result'] | null = 'applied', over: Partial<HireDeps> = {}) {
  const { raw, db } = crewDb();
  raw.query(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('fresh-po', 1, '{"role":"fresh-po"}')`).run();
  raw.query(`INSERT INTO crew_role_cache (role_id, rev, data) VALUES ('gone', 1, '{"deleted":true}')`).run();
  const sent: EditInput[] = [];
  const deps: HireDeps = {
    db,
    online: () => true,
    accounts: () => [ACCOUNT],
    refFor: (a) => ({ accountUuid: 'u-a1', email: 'b@x.com', label: a.label }),
    signedIn: () => true,
    mode: () => 'login',
    productIds: () => ['all', 'care', 'fresh'],
    sendEdit: (input) => (sent.push(input), 'e1'),
    editResult: async (id) => (answer === null ? null : { type: 'edit_result', id, result: answer, why: 'roleId is not a known role' }),
    newId: () => uuid(9),
    ...over,
  };
  return { deps, sent, raw };
}

const LEAD = uuid(41);
function hire(raw: ReturnType<typeof crewDb>['raw'], id: string, name: string, state: string, leadHireId: string | null): void {
  raw.query(`INSERT INTO crew_hire_cache (hire_id, rev, state, data) VALUES (?, 1, ?, ?)`).run(id, state, JSON.stringify({ name, state, leadHireId }));
}

const INPUT = { name: ' Fresh PO ', roleId: 'fresh-po', accountId: 'a1', products: ['all'] };

describe('hiring', () => {
  test('a valid hire is sent as a create with its id, trimmed name, the account by reference, its products and no repos', async () => {
    const t = setup();
    expect(await createHire(t.deps, INPUT)).toEqual({ ok: true, hireId: uuid(9) });
    expect(t.sent).toEqual([
      {
        op: 'create',
        kind: 'hire',
        objectId: uuid(9),
        fields: {
          name: 'Fresh PO',
          roleId: 'fresh-po',
          accountRef: { accountUuid: 'u-a1', email: 'b@x.com', label: 'Work Max' },
          products: ['all'],
          repos: [],
        },
      },
    ]);
  });

  test('a refused create is never sent again', async () => {
    const sent: EditInput[] = [];
    const why = 'repos is up to 500 distinct owner/name repositories';
    const t = setup('applied', {
      sendEdit: (input) => (sent.push(input), 'e1'),
      editResult: async (id) => ({ type: 'edit_result', id, result: 'refused', why }),
    });
    expect(await createHire(t.deps, INPUT)).toEqual({ ok: false, error: why });
    expect(sent).toHaveLength(1);
  });

  test('a refusal with a code is told to the owner in a plain sentence', async () => {
    const t = setup('applied', {
      editResult: async (id) => ({ type: 'edit_result', id, result: 'refused', code: 'scope-empty', why: 'a hire needs a product or a repo' }),
    });
    expect(await createHire(t.deps, INPUT)).toEqual({ ok: false, error: 'Give the hire at least one product or repo.' });
  });

  test('with no catalog from the Hub nothing is sent and the owner is told the Hub needs an update', async () => {
    const t = setup('applied', { productIds: () => null });
    expect(await createHire(t.deps, INPUT)).toEqual({ ok: false, error: NO_CATALOG });
    expect(t.sent).toEqual([]);
  });

  test('products are at least one from the catalog, each once, and Everything only alone', async () => {
    for (const [products, error] of [
      [[], 'Pick at least one product.'],
      [undefined, 'Pick at least one product.'],
      [['care', 'unknown'], 'Pick products from the list.'],
      [['care', 'care'], 'Each product once.'],
      [['all', 'care'], 'Everything already covers every product.'],
      [['care', 'all'], 'Everything already covers every product.'],
    ] as const) {
      const t = setup();
      expect(await createHire(t.deps, { ...INPUT, products })).toEqual({ ok: false, error });
      expect(t.sent).toEqual([]);
    }
    const two = setup();
    expect((await createHire(two.deps, { ...INPUT, products: ['care', 'fresh'] })).ok).toBe(true);
    expect(two.sent[0].fields.products).toEqual(['care', 'fresh']);
  });

  test('a lead is sent only when picked, and only one that can take a new report', async () => {
    const t = setup();
    hire(t.raw, LEAD, 'Care Lead', 'active', null);
    expect((await createHire(t.deps, { ...INPUT, leadHireId: LEAD })).ok).toBe(true);
    expect(t.sent[0].fields.leadHireId).toBe(LEAD);
    for (const [state, lead] of [['let_go', null], ['active', uuid(42)]] as const) {
      const r = setup();
      hire(r.raw, LEAD, 'Care Lead', state, lead);
      hire(r.raw, uuid(42), 'Top', 'active', uuid(43));
      hire(r.raw, uuid(43), 'Topmost', 'active', null);
      expect(await createHire(r.deps, { ...INPUT, leadHireId: LEAD })).toEqual({ ok: false, error: 'Pick a lead from the list.' });
      expect(r.sent).toEqual([]);
    }
  });

  test('the account is required, and one that has not signed in cannot be named', async () => {
    const none = setup();
    expect(await createHire(none.deps, { ...INPUT, accountId: null })).toEqual({ ok: false, error: 'Pick the Claude account this hire runs on.' });
    const unsigned = setup('applied', { refFor: (a) => ({ accountUuid: null, email: null, label: a.label }) });
    expect((await createHire(unsigned.deps, INPUT)).ok).toBe(false);
    expect(none.sent).toEqual([]);
    expect(unsigned.sent).toEqual([]);
  });

  test('an unknown or deleted role or a bad name is refused here, before anything is sent', async () => {
    for (const bad of [{ roleId: 'nope' }, { roleId: 'gone' }, { name: '' }, { name: 'x'.repeat(65) }]) {
      const t = setup();
      expect((await createHire(t.deps, { ...INPUT, ...bad })).ok).toBe(false);
      expect(t.sent).toEqual([]);
    }
  });

  test("the Hub's refusal is shown; no answer yet says so; offline sends nothing", async () => {
    expect(await createHire(setup('refused').deps, INPUT)).toEqual({ ok: false, error: 'roleId is not a known role' });
    expect((await createHire(setup(null).deps, INPUT)).ok).toBe(false);
    const offline = setup('applied', { online: () => false });
    expect((await createHire(offline.deps, INPUT)).ok).toBe(false);
    expect(offline.sent).toEqual([]);
  });

  test('an account Crew cannot start a run on is refused, naming what it needs', async () => {
    const token = setup('applied', { signedIn: () => false, mode: () => 'token' });
    const refused = await createHire(token.deps, INPUT);
    expect(refused).toEqual({ ok: false, error: 'Set up Crew sign-in for Work Max first.' });
    expect(token.sent).toEqual([]);
    const login = setup('applied', { signedIn: () => false });
    expect(((await createHire(login.deps, INPUT)) as { error: string }).error).toContain('Sign in');
  });

  test('the form is offered every account, each marked with what it still needs', () => {
    const other = { id: 'a2', label: 'Personal', configDir: '/acct/a2', email: 'p@x.com' } as ClaudeAccount;
    const named = setup('applied', {
      accounts: () => [ACCOUNT, other],
      refFor: (a) => (a.id === 'a1' ? { accountUuid: 'u-a1', email: 'b@x.com', label: a.label } : { accountUuid: null, email: null, label: a.label }),
      mode: () => 'token',
    });
    expect(hireAccounts(named.deps)).toEqual([
      { id: 'a1', label: 'Work Max', needs: null },
      { id: 'a2', label: 'Personal', needs: 'sign-in' },
    ]);
    const noToken = setup('applied', { signedIn: () => false, mode: () => 'token' });
    expect(hireAccounts(noToken.deps)).toEqual([{ id: 'a1', label: 'Work Max', needs: 'crew-token' }]);
  });
});

describe('login evidence for the hire account list', () => {
  const other = { id: 'a2', label: 'Personal', configDir: '/acct/a2', email: 'p@x.com' } as ClaudeAccount;

  test("off Windows it is the account's own login", async () => {
    const read = await loginEvidence([ACCOUNT], false, async () => true, (a) => (a.id === 'a1' ? false : undefined));
    expect(read(ACCOUNT)).toBe(false);
    expect(read(other)).toBeUndefined();
  });

  test('on Windows it is the login inside BodhiCrew, whatever the account says outside it', async () => {
    const read = await loginEvidence([ACCOUNT, other], true, async (id) => id === 'a2', () => true);
    expect(read(ACCOUNT)).toBe(false);
    expect(read(other)).toBe(true);
  });

  test('on Windows, with Crew not started or the check failing, no account counts as signed in', async () => {
    expect((await loginEvidence([ACCOUNT], true, null, () => true))(ACCOUNT)).toBe(false);
    expect((await loginEvidence([ACCOUNT], true, () => Promise.reject(new Error('wsl')), () => true))(ACCOUNT)).toBe(false);
  });

  test('on Windows, a check that stalls counts as signed out instead of holding the list', async () => {
    const read = await loginEvidence([ACCOUNT, other], true, (id) => (id === 'a1' ? new Promise<boolean>(() => {}) : Promise.resolve(true)), () => true, 10);
    expect(read(ACCOUNT)).toBe(false);
    expect(read(other)).toBe(true);
  });

  test('on Windows, one account whose check fails does not decide another', async () => {
    const read = await loginEvidence([ACCOUNT, other], true, (id) => (id === 'a1' ? Promise.reject(new Error('wsl')) : Promise.resolve(true)), () => false);
    expect(read(ACCOUNT)).toBe(false);
    expect(read(other)).toBe(true);
  });

  test('a Windows account signed in inside BodhiCrew no longer needs sign-in', async () => {
    const wslIn = new Set<string>();
    const listed = async () => {
      const read = await loginEvidence([ACCOUNT], true, async (id) => wslIn.has(id), () => true);
      return hireAccounts(setup('applied', { signedIn: (a) => read(a) !== false }).deps);
    };
    expect(await listed()).toEqual([{ id: 'a1', label: 'Work Max', needs: 'sign-in' }]);
    wslIn.add('a1');
    expect(await listed()).toEqual([{ id: 'a1', label: 'Work Max', needs: null }]);
  });
});

describe("one account's sign-in, for a submit and for Make this machine home", () => {
  const other = { id: 'a2', label: 'Personal', configDir: '/acct/a2', email: 'p@x.com' } as ClaudeAccount;
  const signIn = (mode: 'token' | 'login') => ({ mode: () => mode, signedIn: (_id: string, loggedIn: boolean | undefined) => loggedIn !== false });

  test('a submit checks only the account it hires on', () => {
    expect(accountsToCheck([ACCOUNT, other], 'a2')).toEqual([other]);
    expect(accountsToCheck([ACCOUNT, other], 'gone')).toEqual([]);
  });

  test('on Windows the login inside BodhiCrew decides, for that account alone', async () => {
    const asked: string[] = [];
    const read = signedInHere(signIn('login'), true, () => async (id) => (asked.push(id), id === 'a2'), () => true);
    expect(await read(ACCOUNT)).toBe(false);
    expect(await read(other)).toBe(true);
    expect(asked).toEqual(['a1', 'a2']);
  });

  test('on Windows a stalled check reads as signed out after the timeout', async () => {
    const read = signedInHere(signIn('login'), true, () => () => new Promise<boolean>(() => {}), () => true, 10);
    expect(await read(ACCOUNT)).toBe(false);
  });

  test('in token mode, and off Windows, the WSL login is never asked', async () => {
    const asked: string[] = [];
    const wsl = () => async (id: string) => (asked.push(id), false);
    expect(await signedInHere(signIn('token'), true, wsl, () => true)(ACCOUNT)).toBe(true);
    expect(await signedInHere(signIn('login'), false, wsl, () => false)(ACCOUNT)).toBe(false);
    expect(await signedInHere(signIn('login'), false, wsl, () => true)(ACCOUNT)).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('the account a Windows hire names', () => {
  const other = { id: 'a2', label: 'Personal', configDir: '/acct/a2', email: 'p@x.com' } as ClaudeAccount;
  const hostless = (a: ClaudeAccount) => ({ accountUuid: null, email: null, label: a.label });
  const inWsl = (ids: Set<string>) => async (id: string) => (ids.has(id) ? { accountUuid: `w-${id}`, email: `${id}@wsl.x` } : null);

  test('an account with no host identity is named by its login inside BodhiCrew', async () => {
    const ref = await refsWithWsl([ACCOUNT], inWsl(new Set(['a1'])), hostless);
    expect(ref(ACCOUNT)).toEqual({ accountUuid: 'w-a1', email: 'a1@wsl.x', label: 'Work Max' });
  });

  test('a host identity wins, and the WSL side is not asked for it', async () => {
    const asked: string[] = [];
    const host = (a: ClaudeAccount) => (a.id === 'a1' ? { accountUuid: 'u-a1', email: 'b@x.com', label: a.label } : hostless(a));
    const ref = await refsWithWsl([ACCOUNT, other], async (id) => (asked.push(id), { accountUuid: `w-${id}`, email: 'w@x' }), host);
    expect(ref(ACCOUNT).accountUuid).toBe('u-a1');
    expect(ref(other).accountUuid).toBe('w-a2');
    expect(asked).toEqual(['a2']);
  });

  test('with no WSL login, Crew not started, a failing or a stalled check, the host reference stands', async () => {
    for (const wsl of [inWsl(new Set()), null, () => Promise.reject(new Error('wsl')), () => new Promise<null>(() => {})]) {
      const ref = await refsWithWsl([ACCOUNT], wsl, hostless, 10);
      expect(ref(ACCOUNT)).toEqual(hostless(ACCOUNT));
    }
  });

  test('a successful sign-in inside BodhiCrew turns Hire on for an account the host never signed in', async () => {
    const wslIn = new Set<string>();
    const listed = async () => {
      const [read, refFor] = await Promise.all([loginEvidence([ACCOUNT], true, async (id) => wslIn.has(id), () => undefined), refsWithWsl([ACCOUNT], inWsl(wslIn), hostless)]);
      return hireAccounts(setup('applied', { refFor, signedIn: (a) => read(a) !== false }).deps);
    };
    expect(await listed()).toEqual([{ id: 'a1', label: 'Work Max', needs: 'sign-in' }]);
    wslIn.add('a1');
    expect(await listed()).toEqual([{ id: 'a1', label: 'Work Max', needs: null }]);
  });
});
