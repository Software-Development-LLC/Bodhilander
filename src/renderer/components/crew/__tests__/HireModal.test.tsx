import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { HireModal, NO_CATALOG_NOTE, WINDOWS_SIGN_IN_NOTE, stillSignedOut, type HireModalApi } from '../HireModal';
import { SIGN_IN_REPAIR } from '../settings/WindowsSignIn';
import type { CrewHireAccount, CrewHireInput, CrewHireResult, CrewWindowsSignInResult } from '../../../../shared/types';

afterEach(cleanup);

const accounts: CrewHireAccount[] = [
  { id: 'acc-1', label: 'Work', needs: null },
  { id: 'acc-2', label: 'Personal', needs: null },
  { id: 'acc-3', label: 'Spare', needs: 'crew-token' },
];

function api(answer: CrewHireResult = { ok: true, hireId: 'h-new' }, over: Partial<HireModalApi> = {}): HireModalApi & { sent: CrewHireInput[] } {
  const sent: CrewHireInput[] = [];
  return {
    sent,
    listRoles: async () => [
      { roleId: 'care-po', name: 'care-po' },
      { roleId: 'fresh-po', name: 'fresh-po' },
    ],
    hireAccounts: async () => accounts,
    createHire: async (input) => (sent.push(input), answer),
    listProducts: async () => [
      { id: 'all', label: 'Everything' },
      { id: 'care', label: 'Care' },
      { id: 'fresh', label: 'Fresh' },
    ],
    listHires: async () => [
      { hireId: 'lead-1', name: 'Care Lead', roleId: 'care-po', state: 'active', activity: 'idle', cause: null, accountLabel: null, leadHireId: null, canLead: true },
      { hireId: 'deep-1', name: 'Too Deep', roleId: 'care-po', state: 'active', activity: 'idle', cause: null, accountLabel: null, leadHireId: 'x', canLead: false },
    ],
    ...over,
  };
}

async function fill(accountId = 'acc-2'): Promise<void> {
  await screen.findByRole('option', { name: 'fresh-po' });
  await screen.findByRole('option', { name: 'Personal' });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'fresh-po' } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Fresh PO' } });
  fireEvent.change(screen.getByLabelText('Claude account'), { target: { value: accountId } });
}

const hireButton = () => screen.getByRole('button', { name: 'Hire' }) as HTMLButtonElement;

describe('the Hire form', () => {
  test('sends the role, the name and the chosen account, then hands back the new hire', async () => {
    const a = api();
    const hired: string[] = [];
    render(<HireModal api={a} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill();
    fireEvent.click(hireButton());
    await waitFor(() => expect(hired).toEqual(['h-new']));
    expect(a.sent).toEqual([{ name: 'Fresh PO', roleId: 'fresh-po', accountId: 'acc-2', products: ['all'], leadHireId: null }]);
  });

  test('asks nothing about repos', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'fresh-po' });
    expect(screen.queryByLabelText('Repos')).toBeNull();
    expect(screen.queryByText(/\brepos?\b/i)).toBeNull();
  });

  test('the account list says it is checking until the accounts arrive', async () => {
    let give: (a: CrewHireAccount[]) => void = () => {};
    render(<HireModal api={api(undefined, { hireAccounts: () => new Promise((r) => (give = r)) })} onHired={() => {}} onClose={() => {}} />);
    expect(await screen.findByRole('option', { name: 'Checking accounts…' })).toBeTruthy();
    await act(async () => give(accounts));
    expect(await screen.findByRole('option', { name: 'Pick an account' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Checking accounts…' })).toBeNull();
  });

  test('between Hire and the answer the button says Hiring… and is off', async () => {
    let answer: (r: CrewHireResult) => void = () => {};
    const a = api(undefined, { createHire: () => new Promise((r) => (answer = r)) });
    render(<HireModal api={a} onHired={() => {}} onClose={() => {}} />);
    await fill();
    fireEvent.click(hireButton());
    const busy = (await screen.findByRole('button', { name: 'Hiring…' })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await act(async () => answer({ ok: false, error: 'nope' }));
    expect(hireButton().disabled).toBe(false);
  });

  test('Hire stays off until a role, a name and an account are picked', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'fresh-po' });
    expect(hireButton().disabled).toBe(true);
    await fill();
    expect(hireButton().disabled).toBe(false);
  });

  test('a refusal is shown and the form stays open with what was typed', async () => {
    const hired: string[] = [];
    render(<HireModal api={api({ ok: false, error: 'roleId is not a known role' })} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill();
    fireEvent.click(hireButton());
    expect((await screen.findByRole('alert')).textContent).toContain('roleId is not a known role');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Fresh PO');
    expect(hired).toEqual([]);
  });

  test('a hire that was sent but not yet answered still hands back its id, so it can show as provisioning', async () => {
    const hired: string[] = [];
    render(<HireModal api={api({ ok: false, hireId: 'h-late', error: "Crew Hub hasn't answered yet." })} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill();
    fireEvent.click(hireButton());
    await waitFor(() => expect(hired).toEqual(['h-late']));
  });

  test('with no synced roles it says so instead of offering an empty list', async () => {
    const a = { ...api(), listRoles: async () => [] };
    render(<HireModal api={a} onHired={() => {}} onClose={() => {}} />);
    expect((await screen.findByText(/No roles have synced/)).textContent).toBeTruthy();
  });

  test('an account that still needs sign-in can be picked, says what it needs, and keeps Hire off', async () => {
    render(<HireModal api={api()} platform="darwin" onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    expect((screen.getByRole('option', { name: 'Spare' }) as HTMLOptionElement).disabled).toBe(false);
    expect(screen.getByText('Set up Crew sign-in for Spare first.')).toBeTruthy();
    expect(screen.queryByText('Sign in for Crew') === null).toBe(true);
    expect(hireButton().disabled).toBe(true);
  });

  test('Escape, a click outside and Cancel each close it; a click or a drag that starts inside does not', async () => {
    let closed = 0;
    render(<HireModal api={api()} onHired={() => {}} onClose={() => void closed++} />);
    await screen.findByRole('option', { name: 'fresh-po' });
    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByLabelText('Name'));
    expect(closed).toBe(0);
    fireEvent.mouseDown(screen.getByLabelText('Name'));
    fireEvent.click(dialog.parentElement!);
    expect(closed).toBe(0);
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
    fireEvent.mouseDown(dialog.parentElement!);
    fireEvent.click(dialog.parentElement!);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(closed).toBe(3);
  });

  test('Tab wraps inside the dialog', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'fresh-po' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const role = screen.getByLabelText('Role');
    cancel.focus();
    expect(document.activeElement === cancel).toBe(true);
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(document.activeElement === role).toBe(true);
    fireEvent.keyDown(role, { key: 'Tab', shiftKey: true });
    expect(document.activeElement === cancel).toBe(true);
  });
});

describe('the Hire form on Windows', () => {
  function signInSeam() {
    const started: string[] = [];
    let cancels = 0;
    let end: (r: CrewWindowsSignInResult) => void = () => {};
    return {
      started,
      cancels: () => cancels,
      end: (r: CrewWindowsSignInResult) => act(async () => end(r)),
      seams: {
        start: (id: string) => (started.push(id), new Promise<CrewWindowsSignInResult>((r) => (end = r))),
        sendCode: async () => true,
        cancel: async () => {
          cancels += 1;
          end({ ok: false, reason: 'cancelled' });
        },
      },
    };
  }

  test('an account that needs sign-in shows no sign-in button, and Hire stays on', async () => {
    render(<HireModal api={api()} platform="win32" onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    expect(screen.queryByText('Sign in for Crew')).toBeNull();
    expect(hireButton().disabled).toBe(false);
  });

  test('Hire signs the account in first, says so on one line, then sends the hire', async () => {
    let list = accounts;
    const t = signInSeam();
    const a = api(undefined, { hireAccounts: async () => list });
    const hired: string[] = [];
    render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    expect(await screen.findByText('Finishing sign-in for Spare in your browser…')).toBeTruthy();
    expect(t.started).toEqual(['acc-3']);
    expect(a.sent).toEqual([]);
    list = accounts.map((x) => ({ ...x, needs: null }));
    await t.end({ ok: true, accountUuid: 'u' });
    await waitFor(() => expect(hired).toEqual(['h-new']));
    expect(a.sent).toEqual([{ name: 'Fresh PO', roleId: 'fresh-po', accountId: 'acc-3', products: ['all'], leadHireId: null }]);
  });

  test('an account already signed in is hired without a sign-in', async () => {
    const t = signInSeam();
    const a = api();
    render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-2');
    fireEvent.click(hireButton());
    await waitFor(() => expect(a.sent).toHaveLength(1));
    expect(t.started).toEqual([]);
  });

  test('Cancel stops the sign-in, sends nothing and leaves the form as it was', async () => {
    const t = signInSeam();
    const a = api();
    render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await act(async () => {});
    expect(t.cancels()).toBe(1);
    expect(a.sent).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(hireButton().disabled).toBe(false);
  });

  test('a sign-in that does not finish says why and sends nothing', async () => {
    const t = signInSeam();
    const a = api();
    render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    await screen.findByText(/Finishing sign-in/);
    await t.end({ ok: false, reason: 'wrong-account' });
    expect((await screen.findByRole('alert')).textContent).toContain('a different Claude account');
    expect(a.sent).toEqual([]);
  });

  test('a sign-in that cannot start says Windows setup needs repair, not the raw error, and sends nothing', async () => {
    const a = api();
    const seams = { start: async () => Promise.reject(new Error('wsl.exe exited 4294967295')), sendCode: async () => true, cancel: async () => {} };
    render(<HireModal api={a} platform="win32" signIn={seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    expect((await screen.findByRole('alert')).textContent).toBe(SIGN_IN_REPAIR);
    expect(a.sent).toEqual([]);
  });

  test('a sign-in that finishes but still leaves the account signed out stops there instead of starting again', async () => {
    const t = signInSeam();
    const a = api();
    render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    await screen.findByText(/Finishing sign-in/);
    await t.end({ ok: true, accountUuid: 'u' });
    expect((await screen.findByRole('alert')).textContent).toBe(stillSignedOut('Spare'));
    expect(t.started).toEqual(['acc-3']);
    expect(a.sent).toEqual([]);
  });

  test('closing the dialog mid sign-in cancels it, and nothing is sent', async () => {
    const t = signInSeam();
    const a = api();
    const view = render(<HireModal api={a} platform="win32" signIn={t.seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    await screen.findByText(/Finishing sign-in/);
    view.unmount();
    await act(async () => {});
    expect(t.cancels()).toBe(1);
    expect(a.sent).toEqual([]);
  });

  test('reopened while its own old sign-in winds down, Hire waits it out and signs in again, cancelling nothing more', async () => {
    let list = accounts;
    let cancels = 0;
    let endOld: (r: CrewWindowsSignInResult) => void = () => {};
    const starts: Array<() => Promise<CrewWindowsSignInResult>> = [
      () => new Promise((r) => (endOld = r)),
      async () => ({ ok: false, reason: 'busy' }),
      async () => ((list = accounts.map((x) => ({ ...x, needs: null }))), { ok: true, accountUuid: 'u' }),
    ];
    const seams = { start: () => starts.shift()!(), sendCode: async () => true, cancel: async () => void (cancels += 1) };
    const a = api(undefined, { hireAccounts: async () => list });
    const first = render(<HireModal api={a} platform="win32" signIn={seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    await screen.findByText(/Finishing sign-in/);
    first.unmount();
    expect(cancels).toBe(1);

    const hired: string[] = [];
    render(<HireModal api={a} platform="win32" signIn={seams} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    await waitFor(() => expect(starts).toHaveLength(1));
    await act(async () => endOld({ ok: false, reason: 'cancelled' }));
    await waitFor(() => expect(hired).toEqual(['h-new']), { timeout: 2000 });
    expect(cancels).toBe(1);
    expect(screen.queryByText(/already running/)).toBeNull();
  });

  test("a sign-in another screen is running is reported busy and left alone", async () => {
    let cancels = 0;
    let starts = 0;
    const seams = {
      start: async (): Promise<CrewWindowsSignInResult> => (starts++, { ok: false, reason: 'busy' }),
      sendCode: async () => true,
      cancel: async () => void (cancels += 1),
    };
    const a = api();
    render(<HireModal api={a} platform="win32" signIn={seams} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(hireButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Another sign-in is already running.');
    expect(cancels).toBe(0);
    expect(starts).toBe(1);
    expect(a.sent).toEqual([]);
  });

  test('a chosen account that needs it says Windows signs it in, on one line; a signed-in one says nothing', async () => {
    render(<HireModal api={api()} platform="win32" onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    expect(screen.getByText(WINDOWS_SIGN_IN_NOTE)).toBeTruthy();
    expect(WINDOWS_SIGN_IN_NOTE).toBe('Windows needs its own sign-in for this account. Hire opens your browser for it.');
    fireEvent.change(screen.getByLabelText('Claude account'), { target: { value: 'acc-1' } });
    expect(screen.queryByText(WINDOWS_SIGN_IN_NOTE)).toBeNull();
  });
});

describe('the Hire form products and lead', () => {
  const box = (label: string) => screen.getByRole('checkbox', { name: label }) as HTMLInputElement;

  test('Everything is picked to start with, and stands alone', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await waitFor(() => expect(box('Everything').checked).toBe(true));
    fireEvent.click(box('Care'));
    expect(box('Everything').checked).toBe(false);
    fireEvent.click(box('Fresh'));
    expect([box('Care').checked, box('Fresh').checked]).toEqual([true, true]);
    fireEvent.click(box('Everything'));
    expect([box('Everything').checked, box('Care').checked, box('Fresh').checked]).toEqual([true, false, false]);
  });

  test('with no product picked Hire stays off and says why', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await fill();
    await waitFor(() => expect(box('Everything').checked).toBe(true));
    expect(hireButton().disabled).toBe(false);
    fireEvent.click(box('Everything'));
    expect(hireButton().disabled).toBe(true);
    expect(screen.getByText('Pick at least one product.')).toBeTruthy();
  });

  test('sends the products and the lead picked', async () => {
    const a = api();
    render(<HireModal api={a} onHired={() => {}} onClose={() => {}} />);
    await fill();
    await waitFor(() => expect(box('Everything').checked).toBe(true));
    fireEvent.click(box('Care'));
    fireEvent.change(screen.getByLabelText('Reports to'), { target: { value: 'lead-1' } });
    fireEvent.click(hireButton());
    await waitFor(() => expect(a.sent).toEqual([{ name: 'Fresh PO', roleId: 'fresh-po', accountId: 'acc-2', products: ['care'], leadHireId: 'lead-1' }]));
  });

  test('Reports to offers only hires that can lead a new hire', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'Care Lead' });
    const select = screen.getByLabelText('Reports to') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['No one', 'Care Lead']);
  });

  test('with no catalog from the Hub Hire is off and says the Hub needs an update', async () => {
    render(<HireModal api={api(undefined, { listProducts: async () => null })} onHired={() => {}} onClose={() => {}} />);
    await fill();
    expect(await screen.findByText(NO_CATALOG_NOTE)).toBeTruthy();
    expect(hireButton().disabled).toBe(true);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
