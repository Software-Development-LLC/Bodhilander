import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import type { CrewEditResult, CrewGithubAuth, CrewSetting, CrewSettingValue } from '../../../../../shared/types';
import { CrewSettings } from '../CrewSettings';
import { githubAuthState, type GithubAuthApi } from '../GithubAuthorization';
import { parseSetting, type LiveSettingsApi } from '../LiveSettings';

afterEach(cleanup);

const WHEN = Date.parse('2026-12-01T15:00:00Z');

const entry = (over: Partial<CrewSetting>): CrewSetting => ({
  scope: 'org',
  key: 'gateway.timeoutMs',
  value: 600000,
  defaultValue: 600000,
  updatedBy: null,
  updatedAt: null,
  ...over,
});

function settingsApi(entries: CrewSetting[] | null, answer: () => Promise<CrewEditResult> = async () => ({ ok: true }), admin = true) {
  const edits: [string, string, CrewSettingValue | null][] = [];
  let changed = () => {};
  const api: LiveSettingsApi & { edits: typeof edits; current: CrewSetting[] | null; change(): void } = {
    edits,
    current: entries,
    getSettings: async () => (api.current ? { entries: api.current, admin } : null),
    editSetting: (scope, key, value) => (edits.push([scope, key, value]), answer()),
    onChanged: (fn) => ((changed = fn), () => {}),
    change: () => changed(),
  };
  return api;
}

function githubApi(auth: CrewGithubAuth | null, opens: () => Promise<boolean> = async () => true) {
  const calls: string[] = [];
  const api: GithubAuthApi & { calls: string[] } = {
    calls,
    getGithubAuth: async () => auth,
    authorizeGithub: () => (calls.push('authorize'), opens()),
    onChanged: () => () => {},
  };
  return api;
}

const NONE = githubApi(null);

describe('Crew settings from an old Hub', () => {
  test('shows nothing new when the Hub serves neither live settings nor the GitHub link', async () => {
    const { container } = render(<CrewSettings githubApi={NONE} settingsApi={settingsApi(null)} />);
    await act(async () => {});
    expect(container.textContent).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('Org settings', () => {
  test("lists each org key with its value, its default and who changed it when; another scope's keys stay out", async () => {
    const api = settingsApi([
      entry({ key: 'screenshot.timeoutMs', value: 5000, defaultValue: 30000, updatedBy: 'william@x.com', updatedAt: WHEN }),
      entry({}),
      entry({ scope: 'hire-1', key: 'fetchHosts', value: ['a.com'], defaultValue: [] }),
    ]);
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    const field = (await screen.findByLabelText('screenshot.timeoutMs')) as HTMLInputElement;
    expect(field.value).toBe('5000');
    expect(screen.getByText(new RegExp(`Default 30000 · Changed by william@x.com, ${new Date(WHEN).toLocaleString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))).toBeTruthy();
    expect(screen.getByText('Default 600000 · Never changed')).toBeTruthy();
    expect(screen.queryByLabelText('fetchHosts')).toBeNull();
    expect((screen.getByRole('button', { name: 'Reset gateway.timeoutMs' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("an edit sends the default's type, shows Saving while the Hub answers, and a refusal says why", async () => {
    let answer!: (r: CrewEditResult) => void;
    const api = settingsApi([entry({})], () => new Promise((r) => (answer = r)));
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    const field = (await screen.findByLabelText('gateway.timeoutMs')) as HTMLInputElement;
    const save = screen.getByRole('button', { name: 'Save gateway.timeoutMs' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: '30000' } });
    fireEvent.click(save);
    expect(api.edits).toEqual([['org', 'gateway.timeoutMs', 30000]]);
    expect(save.textContent).toBe('Saving…');
    expect(save.disabled).toBe(true);
    expect(field.disabled).toBe(true);
    await act(async () => answer({ ok: false, error: 'Only a Crew admin can change an org-wide setting.' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Only a Crew admin can change an org-wide setting.');
    expect(save.textContent).toBe('Save');
  });

  test('a value that is not a number is caught before it is sent', async () => {
    const api = settingsApi([entry({})]);
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    fireEvent.change(await screen.findByLabelText('gateway.timeoutMs'), { target: { value: 'soon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save gateway.timeoutMs' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Enter a number.');
    expect(api.edits).toEqual([]);
  });

  test('Reset sends null, and the list follows the Hub when it changes', async () => {
    const api = settingsApi([entry({ value: 1000, updatedBy: 'b@x.com', updatedAt: WHEN })]);
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset gateway.timeoutMs' }));
    await waitFor(() => expect(api.edits).toEqual([['org', 'gateway.timeoutMs', null]]));
    api.current = [entry({})];
    await act(async () => api.change());
    await waitFor(() => expect((screen.getByLabelText('gateway.timeoutMs') as HTMLInputElement).value).toBe('600000'));
  });

  test('a list setting is one entry per line and a flag is a checkbox', async () => {
    const api = settingsApi([
      entry({ key: 'fetchHosts', value: ['a.com'], defaultValue: [] }),
      entry({ key: 'web.allowed', value: false, defaultValue: true }),
    ]);
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    fireEvent.change(await screen.findByLabelText('fetchHosts'), { target: { value: 'a.com\n\n b.com \n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fetchHosts' }));
    fireEvent.click(screen.getByLabelText('web.allowed'));
    fireEvent.click(screen.getByRole('button', { name: 'Save web.allowed' }));
    await waitFor(() => expect(api.edits).toEqual([['org', 'fetchHosts', ['a.com', 'b.com']], ['org', 'web.allowed', true]]));
  });

  test('a viewer the Hub did not mark admin sees each org value and its default, with nothing to edit', async () => {
    const api = settingsApi([entry({ key: 'fetchHosts', value: ['a.com', 'b.com'], defaultValue: [] }), entry({ value: 1000, updatedBy: 'b@x.com', updatedAt: WHEN })], undefined, false);
    render(<CrewSettings githubApi={NONE} settingsApi={api} />);
    await screen.findByText('a.com, b.com');
    expect(screen.getByText('1000')).toBeTruthy();
    expect(screen.getByText('Default 600000 · ' + `Changed by b@x.com, ${new Date(WHEN).toLocaleString()}`)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByLabelText('gateway.timeoutMs')).toBeNull();
  });

  test('an empty set says so, and a failed read is an error, not an empty list', async () => {
    render(<CrewSettings githubApi={NONE} settingsApi={settingsApi([entry({ scope: 'hire-1' })])} />);
    await screen.findByText('Crew Hub has no org settings yet.');
    cleanup();
    const broken = settingsApi(null);
    broken.getSettings = async () => {
      throw new Error('ipc gone');
    };
    render(<CrewSettings githubApi={NONE} settingsApi={broken} />);
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't read the settings: ipc gone");
  });

  test('typed text becomes the type of the default', () => {
    expect(parseSetting('42', 1)).toEqual({ value: 42 });
    expect(parseSetting(' ', 1)).toEqual({ error: 'Enter a number.' });
    expect(parseSetting('x', 'y')).toEqual({ value: 'x' });
    expect(parseSetting('true', false)).toEqual({ value: true });
    expect(parseSetting('a\nb', [])).toEqual({ value: ['a', 'b'] });
  });
});

describe('the GitHub link', () => {
  test('not linked offers Authorize, which asks the main process to open the Hub page', async () => {
    const api = githubApi({ authorizedAt: null, lostAt: null, login: null });
    render(<CrewSettings githubApi={api} settingsApi={settingsApi(null)} />);
    await screen.findByText('Not linked');
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(api.calls).toEqual(['authorize']));
  });

  test('linked shows the login and no button', async () => {
    render(<CrewSettings githubApi={githubApi({ authorizedAt: WHEN, lostAt: null, login: 'octo' })} settingsApi={settingsApi(null)} />);
    await screen.findByText('Linked as octo');
    expect(screen.queryByRole('button')).toBeNull();
  });

  test('a lost grant asks for re-authorizing; one authorized again since is linked', async () => {
    render(<CrewSettings githubApi={githubApi({ authorizedAt: WHEN, lostAt: WHEN + 1, login: 'octo' })} settingsApi={settingsApi(null)} />);
    await screen.findByText('Lost — re-authorize');
    expect(screen.getByRole('button', { name: 'Re-authorize' })).toBeTruthy();
    expect(githubAuthState({ authorizedAt: WHEN + 2, lostAt: WHEN + 1, login: 'octo' })).toBe('linked');
    expect(githubAuthState({ authorizedAt: null, lostAt: WHEN, login: null })).toBe('lost');
  });

  test('shows Opening while it waits, and says so when there is no page to open', async () => {
    let answer!: (opened: boolean) => void;
    render(<CrewSettings githubApi={githubApi({ authorizedAt: null, lostAt: null, login: null }, () => new Promise((r) => (answer = r)))} settingsApi={settingsApi(null)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Authorize' }));
    const button = screen.getByRole('button', { name: 'Opening…' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await act(async () => answer(false));
    expect((await screen.findByRole('alert')).textContent).toBe("Crew Hub hasn't sent an authorize page yet. Try again in a moment.");
  });
});
