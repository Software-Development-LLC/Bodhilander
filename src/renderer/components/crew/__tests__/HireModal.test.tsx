import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { HireModal, MAX_PICKED_REPOS, REPOS_HINT, WINDOWS_SIGN_IN_WHY, type HireModalApi } from '../HireModal';
import type { CrewHireAccount, CrewHireInput, CrewHireRepos, CrewHireResult, CrewWindowsSignInResult } from '../../../../shared/types';

afterEach(cleanup);

const accounts: CrewHireAccount[] = [
  { id: 'acc-1', label: 'Work', needs: null },
  { id: 'acc-2', label: 'Personal', needs: null },
  { id: 'acc-3', label: 'Spare', needs: 'crew-token' },
];

const ORG_REPOS: CrewHireRepos = { ok: true, repos: ['acme/api', 'acme/app', 'acme/web'] };

function api(answer: CrewHireResult = { ok: true, hireId: 'h-new' }, over: Partial<HireModalApi> = {}): HireModalApi & { sent: CrewHireInput[] } {
  const sent: CrewHireInput[] = [];
  return {
    sent,
    listRoles: async () => [
      { roleId: 'care-po', name: 'care-po' },
      { roleId: 'fresh-po', name: 'fresh-po' },
    ],
    hireAccounts: async () => accounts,
    hireRepos: async () => ORG_REPOS,
    createHire: async (input) => (sent.push(input), answer),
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
  test('sends the role, name, picked repos and the chosen account, then hands back the new hire', async () => {
    const a = api();
    const hired: string[] = [];
    render(<HireModal api={a} onHired={(id) => hired.push(id)} onClose={() => {}} />);
    await fill();
    fireEvent.click(await screen.findByLabelText('web'));
    fireEvent.click(screen.getByLabelText('api'));
    fireEvent.click(hireButton());
    await waitFor(() => expect(hired).toEqual(['h-new']));
    expect(a.sent).toEqual([{ name: 'Fresh PO', roleId: 'fresh-po', repos: ['acme/web', 'acme/api'], accountId: 'acc-2' }]);
  });

  test('a picked repo stays picked while a filter hides it', async () => {
    const a = api();
    render(<HireModal api={a} onHired={() => {}} onClose={() => {}} />);
    await fill();
    fireEvent.click(await screen.findByLabelText('web'));
    fireEvent.change(screen.getByLabelText('Repos'), { target: { value: 'api' } });
    expect(screen.queryByLabelText('web') === null).toBe(true);
    fireEvent.click(hireButton());
    await waitFor(() => expect(a.sent).toHaveLength(1));
    expect(a.sent[0].repos).toEqual(['acme/web']);
  });

  test('repos are optional: a hire with none picked is sent with an empty list', async () => {
    const a = api();
    render(<HireModal api={a} onHired={() => {}} onClose={() => {}} />);
    await fill();
    await screen.findByLabelText('web');
    expect(hireButton().disabled).toBe(false);
    fireEvent.click(hireButton());
    await waitFor(() => expect(a.sent).toHaveLength(1));
    expect(a.sent[0].repos).toEqual([]);
  });

  test('the repo list says what it is for, and filters as you type', async () => {
    render(<HireModal api={api()} onHired={() => {}} onClose={() => {}} />);
    await screen.findByLabelText('web');
    expect(screen.getByText(REPOS_HINT)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Repos'), { target: { value: 'AP' } });
    expect(screen.getByLabelText('api')).toBeTruthy();
    expect(screen.getByLabelText('app')).toBeTruthy();
    expect(screen.queryByLabelText('web') === null).toBe(true);
    fireEvent.change(screen.getByLabelText('Repos'), { target: { value: 'zzz' } });
    expect(screen.getByText('No repos match.')).toBeTruthy();
  });

  test(`no more than ${MAX_PICKED_REPOS} repos can be picked`, async () => {
    const many = Array.from({ length: MAX_PICKED_REPOS + 1 }, (_, i) => `acme/r${String(i).padStart(2, '0')}`);
    render(<HireModal api={api(undefined, { hireRepos: async () => ({ ok: true, repos: many }) })} onHired={() => {}} onClose={() => {}} />);
    await screen.findByLabelText('r00');
    for (const r of many.slice(0, MAX_PICKED_REPOS)) fireEvent.click(screen.getByLabelText(r.slice(5)));
    const last = screen.getByLabelText(`r${MAX_PICKED_REPOS}`) as HTMLInputElement;
    expect(last.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('r00'));
    expect(last.disabled).toBe(false);
  });

  test('without a repo list from gh, repos are typed as owner/name', async () => {
    for (const hireRepos of [async (): Promise<CrewHireRepos> => ({ ok: false }), async (): Promise<CrewHireRepos> => ({ ok: true, repos: [] }), () => Promise.reject(new Error('gone'))]) {
      const a = api(undefined, { hireRepos });
      const hired: string[] = [];
      render(<HireModal api={a} onHired={(id) => hired.push(id)} onClose={() => {}} />);
      await fill();
      const box = (await screen.findByPlaceholderText('owner/name, one per line')) as HTMLTextAreaElement;
      expect(box.tagName).toBe('TEXTAREA');
      fireEvent.change(screen.getByLabelText('Repos'), { target: { value: 'acme/app\n\n acme/web , acme/api' } });
      fireEvent.click(hireButton());
      await waitFor(() => expect(hired).toEqual(['h-new']));
      expect(a.sent[0].repos).toEqual(['acme/app', 'acme/web', 'acme/api']);
      cleanup();
    }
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
    await screen.findByLabelText('web');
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
  test('sign-in shows only under the selected account, with why, and only while it needs it', async () => {
    render(<HireModal api={api()} platform="win32" onHired={() => {}} onClose={() => {}} />);
    await fill('acc-2');
    expect(screen.queryByText('Sign in for Crew') === null).toBe(true);
    expect(screen.queryByText(WINDOWS_SIGN_IN_WHY) === null).toBe(true);
    fireEvent.change(screen.getByLabelText('Claude account'), { target: { value: 'acc-3' } });
    expect(screen.getAllByText('Sign in for Crew')).toHaveLength(1);
    expect(screen.getByText(WINDOWS_SIGN_IN_WHY)).toBeTruthy();
    expect(hireButton().disabled).toBe(true);
  });

  test('once the sign-in finishes the accounts are read again, the sign-in goes away and Hire turns on', async () => {
    let list = accounts;
    let end: (r: CrewWindowsSignInResult) => void = () => {};
    const a = api(undefined, { hireAccounts: async () => list });
    render(<HireModal api={a} platform="win32" signIn={{ start: () => new Promise((r) => (end = r)) }} onHired={() => {}} onClose={() => {}} />);
    await fill('acc-3');
    fireEvent.click(screen.getByText('Sign in for Crew'));
    list = accounts.map((x) => ({ ...x, needs: null }));
    await act(async () => end({ ok: true, accountUuid: 'u' }));
    await waitFor(() => expect(screen.queryByText(WINDOWS_SIGN_IN_WHY) === null).toBe(true));
    expect(hireButton().disabled).toBe(false);
  });
});
