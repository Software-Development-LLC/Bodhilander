import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { HireDetail, useSavedDraft, type HireDetailApi } from '../HireDetail';
import type { AccountUsage, ClaudeAccount, CrewChatEvent, CrewEditResult, CrewHireDetail, CrewHireUsage } from '../../../../shared/types';
import type { CrewChatApi } from '../HireChat';

afterEach(cleanup);

const NOW = Date.parse('2026-11-27T12:00:00Z');

const detail = (over: Partial<CrewHireDetail> = {}): CrewHireDetail => ({
  hireId: 'h1',
  name: 'Fresh PO',
  roleId: 'fresh-po',
  state: 'active',
  activity: 'idle',
  cause: null,
  accountLabel: 'Work',
  repos: ['acme/bodhi-fresh', 'acme/bodhi-care'],
  routines: [{ routineId: 'r1', cron: '0 9 * * 1-5', timezone: 'America/Chicago', prompt: 'Morning standup', lastFired: null }],
  allowRules: ['Bash(gh pr view:*)', 'Read(//Users/a/notes.md)'],
  dailyTokenCap: null,
  skillBundleId: 'bundle-1',
  skillBundleHash: 'abcdef0123456789',
  bundles: [{ id: 'bundle-1', files: 3 }, { id: 'bundle-2', files: 5 }],
  accountId: 'acc-1',
  accountEmail: 'w@x.com',
  leadHireId: null,
  canLead: true,
  products: ['care'],
  leadChoices: [{ hireId: 'lead-1', name: 'Care Lead' }],
  reports: [],
  jobDescription: '',
  title: '',
  bodhiApi: null,
  ...over,
});

const catalog = [
  { id: 'all', label: 'Everything' },
  { id: 'care', label: 'Care' },
  { id: 'fresh', label: 'Fresh' },
];

const accounts = [
  { id: 'acc-1', label: 'Work', configDir: '/d/1', email: 'w@x.com', color: '#000' },
  { id: 'acc-2', label: 'Personal', configDir: '/d/2', email: 'p@x.com', color: '#000' },
] as ClaudeAccount[];

const accountUsage: AccountUsage = {
  accountId: 'acc-1',
  fiveHour: { pct: 42, resetsAt: NOW + 3_600_000, observedAt: NOW - 1000 },
  sevenDay: { pct: 17, resetsAt: NOW + 86_400_000, observedAt: NOW - 1000 },
  source: 'poll',
  observedAt: NOW - 1000,
  unavailable: null,
};

/** Five runs across two home machines, summed by the Hub. */
const fiveRuns: CrewHireUsage = { available: true, since: NOW - 7 * 86_400_000, inputTokens: 120_000, outputTokens: 30_500, cacheCreationTokens: 4_000, records: 5 };

function api(over: Partial<HireDetailApi> = {}): HireDetailApi & { edits: unknown[][] } {
  const edits: unknown[][] = [];
  const ok = async (): Promise<CrewEditResult> => ({ ok: true });
  return {
    edits,
    getHire: async () => detail(),
    getHireUsage: async () => fiveRuns,
    listAccounts: async () => accounts,
    getAccountUsage: async () => ({ 'acc-1': accountUsage }),
    setDailyCap: async (...args) => (edits.push(['cap', ...args]), ok()),
    setName: async (...args) => (edits.push(['name', ...args]), ok()),
    setJobDescription: async (...args) => (edits.push(['job', ...args]), ok()),
    setTitle: async (...args) => (edits.push(['title', ...args]), ok()),
    setBodhiApi: async (...args) => (edits.push(['bodhiApi', ...args]), ok()),
    pinSkillBundle: async (...args) => (edits.push(['pin', ...args]), ok()),
    setRepos: async (...args) => (edits.push(['repos', ...args]), ok()),
    setProducts: async (...args) => (edits.push(['products', ...args]), ok()),
    setLead: async (...args) => (edits.push(['lead', ...args]), ok()),
    listProducts: async () => catalog,
    changeAccount: async (...args) => (edits.push(['account', ...args]), ok()),
    letGo: async (...args) => (edits.push(['letGo', ...args]), ok()),
    rehire: async (...args) => (edits.push(['rehire', ...args]), ok()),
    signInAgain: async (...args) => (edits.push(['signIn', ...args]), ok()),
    onSignInStarted: () => () => {},
    closeSignIn: async (...args) => void edits.push(['closeSignIn', ...args]),
    officeEmployees: async () => null,
    makeHome: async (...args) => (edits.push(['home', ...args]), ok()),
    importFromOffice: async (...args) => (edits.push(['import', ...args]), { ok: true, skills: 0, notes: 0, work: 0, skipped: [], failed: [] }),
    createRoutine: async (...args) => (edits.push(['routine-create', ...args]), ok()),
    updateRoutine: async (...args) => (edits.push(['routine-update', ...args]), ok()),
    deleteRoutine: async (...args) => (edits.push(['routine-delete', ...args]), ok()),
    removeAllowRule: async (...args) => (edits.push(['rule-remove', ...args]), ok()),
    ...over,
  };
}

const tokens = () => document.querySelector('.crew-detail__tokens') as HTMLElement;

describe("the hire's usage", () => {
  test('shows the 7-day tokens next to the account readings, as tokens, never a cost or a percent', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await screen.findByText('154,500 tokens');
    const text = tokens().textContent ?? '';
    expect(text).toContain('120,000');
    expect(text).toContain('4,000');
    expect(text).toContain('30,500');
    expect(text).not.toMatch(/\$|%|USD|cost/i);
    expect(screen.getByText('42%')).toBeTruthy();
    expect(screen.getByText('17%')).toBeTruthy();
  });

  test('a failed read renders not available, not 0', async () => {
    render(<HireDetail hireId="h1" api={api({ getHireUsage: async () => ({ available: false, reason: 'unreachable' }) })} now={() => NOW} />);
    await screen.findByText(/not available/);
    expect(tokens().textContent).not.toMatch(/\b0\b/);
    expect(tokens().textContent).not.toContain('tokens');
  });

  test('a read that throws is not available too', async () => {
    render(<HireDetail hireId="h1" api={api({ getHireUsage: async () => { throw new Error('ipc gone'); } })} now={() => NOW} />);
    await screen.findByText(/not available/);
    expect(tokens().textContent).not.toMatch(/\b0\b/);
  });

  test('before the read answers it claims nothing', async () => {
    render(<HireDetail hireId="h1" api={api({ getHireUsage: () => new Promise(() => {}) })} now={() => NOW} />);
    await screen.findByText('Fresh PO');
    expect(tokens().textContent).not.toContain('tokens');
    expect(tokens().textContent).not.toContain('not available');
    expect(tokens().textContent).not.toMatch(/\b0\b/);
  });

  test('is read again each time the page opens on a hire', async () => {
    let reads = 0;
    const a = api({ getHireUsage: async () => ((reads += 1), fiveRuns) });
    const { rerender } = render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    await screen.findByText('154,500 tokens');
    rerender(<HireDetail hireId="h2" api={a} now={() => NOW} />);
    await waitFor(() => expect(reads).toBe(2));
  });
});

describe('the rest of the hire page', () => {
  test('a hire not on this machine says so', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => null })} now={() => NOW} />);
    await screen.findByText("This hire isn't on this machine.");
  });

  test('shows repos, routines, the skill bundle pin and the cap off by default', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await screen.findByText('Morning standup');
    expect(screen.getByRole('list', { name: 'Repos' }).textContent).toContain('acme/bodhi-fresh');
    expect(screen.queryByRole('textbox', { name: 'Repos' })).toBe(null);
    expect(screen.queryByText(/no GitHub repos/)).toBe(null);
    expect(screen.getByText(/abcdef012345/)).toBeTruthy();
    expect((screen.getByLabelText('Daily token cap') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('Off')).toBeTruthy();
  });

  test('a hire with no repos says so plainly, and offers no button for it', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ repos: [] }) })} now={() => NOW} />);
    await screen.findByText('This assistant has no GitHub repos yet.');
    expect(screen.queryByRole('list', { name: 'Repos' })).toBe(null);
    expect(screen.queryByRole('button', { name: /refresh/i })).toBe(null);
  });

  test('pins a chosen skill bundle, and shows why a pin was refused', async () => {
    const a = api({ pinSkillBundle: async () => ({ ok: false, error: 'The pin was not applied (refused).' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const select = (await screen.findByLabelText('Skill bundle to pin')) as HTMLSelectElement;
    expect(select.value).toBe('bundle-1');
    fireEvent.change(select, { target: { value: 'bundle-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await screen.findByText('The pin was not applied (refused).');
    const b = api();
    cleanup();
    render(<HireDetail hireId="h1" api={b} now={() => NOW} />);
    fireEvent.change(await screen.findByLabelText('Skill bundle to pin'), { target: { value: 'bundle-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => expect(b.edits).toEqual([['pin', 'h1', 'bundle-2']]));
  });

  test('sets a daily cap, and refuses one that is not a whole number', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const input = (await screen.findByLabelText('Daily token cap')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save cap' }));
    await screen.findByText('A daily cap is a whole number of tokens above 0, or empty for off.');
    fireEvent.change(input, { target: { value: '250,000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save cap' }));
    await waitFor(() => expect(a.edits).toEqual([['cap', 'h1', 250_000]]));
  });

  test('removes a repo; there is no way to add one', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove acme/bodhi-fresh' }));
    await waitFor(() => expect(a.edits).toEqual([['repos', 'h1', ['acme/bodhi-care']]]));
  });

  test('changes the account', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const picker = (await screen.findByLabelText('Account')) as HTMLSelectElement;
    await screen.findByRole('option', { name: 'Personal' });
    fireEvent.change(picker, { target: { value: 'acc-2' } });
    await waitFor(() => expect(a.edits).toEqual([['account', 'h1', 'acc-2']]));
  });

  test('an account that resolves to nothing here is shown as missing', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ accountId: null, accountLabel: 'Gone' }) })} now={() => NOW} />);
    await screen.findByText(/Gone is not on this machine/);
  });

  test('the name is edited at the top of Settings, trimmed, never empty, and a refusal is shown', async () => {
    const a = api({ setName: async (...args) => (a.edits.push(['name', ...args]), { ok: false, error: 'You already have a hire with that name. Pick another.' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const input = (await screen.findByLabelText('Name')) as HTMLInputElement;
    expect(input.value).toBe('Fresh PO');
    expect(input.compareDocumentPosition(screen.getByText('Usage')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save name' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '   ' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '  Dependabot Dave ' } });
    fireEvent.click(save);
    await screen.findByText('You already have a hire with that name. Pick another.');
    expect(a.edits).toEqual([['name', 'h1', 'Dependabot Dave']]);
  });

  test('the job description is edited in Settings after the team and saved as typed, with its count', async () => {
    const a = api({ getHire: async () => detail({ jobDescription: 'Triage.' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Job description')) as HTMLTextAreaElement;
    expect(box.value).toBe('Triage.');
    expect(box.maxLength).toBe(8000);
    expect(screen.getByText('7 / 8000')).toBeTruthy();
    expect(screen.getByText('Reports to').compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.compareDocumentPosition(screen.getByText('Repos')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save job description' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.click(save);
    await screen.findByText('Job description saved. It takes effect on the next run.');
    expect(a.edits).toEqual([['job', 'h1', '']]);
  });

  test('the box shows the job description the Hub stored once a save comes back', async () => {
    let stored = 'Triage.';
    const a = api({ getHire: async () => detail({ jobDescription: stored }) });
    const set = a.setJobDescription;
    a.setJobDescription = async (id, text) => ((stored = `${text.trim()}.`), set(id, text));
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Job description')) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: ' Fix bugs ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save job description' }));
    await screen.findByText('Job description saved. It takes effect on the next run.');
    await waitFor(() => expect((screen.getByLabelText('Job description') as HTMLTextAreaElement).value).toBe('Fix bugs.'));
  });

  test('a field keeps its draft when the saved value changes while it is focused; an unfocused field shows the new value', async () => {
    let stored = { name: 'Fresh PO', jobDescription: 'Triage.' };
    const a = api({ getHire: async () => detail(stored) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Job description')) as HTMLTextAreaElement;
    const name = screen.getByLabelText('Name') as HTMLInputElement;
    act(() => box.focus());
    fireEvent.change(box, { target: { value: 'Still typing' } });
    fireEvent.change(name, { target: { value: 'Fresh Lead' } });
    stored = { name: 'Renamed elsewhere', jobDescription: 'Changed elsewhere.' };
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await screen.findByText('Name saved.');
    await waitFor(() => expect(name.value).toBe('Renamed elsewhere'));
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('Still typing');
    act(() => box.blur());
    stored = { name: 'Renamed elsewhere', jobDescription: 'Changed again.' };
    fireEvent.click(screen.getByRole('button', { name: 'Save cap' }));
    await waitFor(() => expect(box.value).toBe('Changed again.'));
    act(() => name.focus());
    fireEvent.change(name, { target: { value: 'Typing a name' } });
    stored = { name: 'Renamed twice', jobDescription: 'Changed a third time.' };
    fireEvent.click(screen.getByRole('button', { name: 'Save cap' }));
    await waitFor(() => expect(box.value).toBe('Changed a third time.'));
    expect(name.value).toBe('Typing a name');
  });

  test('the title is edited under the name and saved trimmed; a hire whose body has no title shows no editor', async () => {
    const a = api({ getHire: async () => detail({ title: 'Product Owner' }) });
    const { unmount } = render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Title')) as HTMLInputElement;
    expect(box.value).toBe('Product Owner');
    expect(box.maxLength).toBe(100);
    expect(screen.getByLabelText('Name').compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save title' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(box, { target: { value: ' Product Owner, Bodhi Fresh ' } });
    fireEvent.click(save);
    await screen.findByText('Title saved.');
    expect(a.edits).toEqual([['title', 'h1', 'Product Owner, Bodhi Fresh']]);
    unmount();
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ title: null }) })} now={() => NOW} />);
    await screen.findByLabelText('Name');
    expect(screen.queryByLabelText('Title')).toBeNull();
  });

  test('a Hub that cannot store a job description shows no editor', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ jobDescription: null }) })} now={() => NOW} />);
    await screen.findByLabelText('Name');
    expect(screen.queryByLabelText('Job description')).toBeNull();
  });

  test('let go sits last, under a line saying it is for good', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    const button = await screen.findByRole('button', { name: 'Let go…' });
    const hint = screen.getByText('Removes this hire for good.');
    expect(hint.nextElementSibling).toBe(button);
    expect(button.closest('section')?.nextElementSibling).toBeNull();
  });

  test('Bodhi API access is a checkbox that sends the edit, shown only when the Hub sends the flag', async () => {
    const a = api({ getHire: async () => detail({ bodhiApi: false }) });
    const { unmount } = render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Bodhi API access')) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await screen.findByText('Bodhi API access on.');
    expect(a.edits).toEqual([['bodhiApi', 'h1', true]]);
    unmount();
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ bodhiApi: null }) })} now={() => NOW} />);
    await screen.findByLabelText('Name');
    expect(screen.queryByLabelText('Bodhi API access')).toBeNull();
  });

  test('a let-go hire offers Rehire in place of let go, and only from a Hub whose hire bodies carry a title', async () => {
    const a = api({ getHire: async () => detail({ activity: 'let-go', state: 'let_go', title: '' }) });
    const { unmount } = render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rehire Fresh PO' }));
    await screen.findByText('Rehired Fresh PO. It is being set up in Teams again.');
    expect(a.edits).toEqual([['rehire', 'h1']]);
    expect(screen.queryByRole('button', { name: 'Let go…' })).toBeNull();
    unmount();
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ activity: 'let-go', state: 'let_go', title: null }) })} now={() => NOW} />);
    await screen.findByLabelText('Name');
    expect(screen.queryByRole('button', { name: /^Rehire/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Let go…' })).toBeNull();
  });

  test('a hire that is not let go offers no Rehire', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await screen.findByRole('button', { name: 'Let go…' });
    expect(screen.queryByRole('button', { name: /^Rehire/ })).toBeNull();
  });

  test('let go asks first, and a refusal is shown', async () => {
    const a = api({ letGo: async () => ({ ok: false, error: "Let go isn't available on this machine yet." }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Let go…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Let go of Fresh PO' }));
    await screen.findByText("Let go isn't available on this machine yet.");
  });

  test('a hire held because its account signed out offers sign in again for that account', async () => {
    const a = api({ getHire: async () => detail({ activity: 'held', cause: 'signed-out' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(a.edits).toEqual([['signIn', 'acc-1']]));
  });

  test('a refused sign in is shown', async () => {
    const a = api({
      getHire: async () => detail({ activity: 'held', cause: 'signed-out' }),
      signInAgain: async () => ({ ok: false, error: 'Sign-in was cancelled.' }),
    });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    await screen.findByText('Sign-in was cancelled.');
  });

  test('sign in again is offered only for a signed-out hold on an account this machine has', async () => {
    const cases: Partial<CrewHireDetail>[] = [
      { activity: 'idle', cause: null },
      { activity: 'held', cause: 'rate-limited' },
      { activity: 'held', cause: 'signed-out', accountId: null },
    ];
    for (const over of cases) {
      render(<HireDetail hireId="h1" api={api({ getHire: async () => detail(over) })} now={() => NOW} />);
      await screen.findByRole('heading', { name: 'Fresh PO' });
      expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
      cleanup();
    }
  });
});

describe('sign in again shows the login terminal', () => {
  const FakeTerminal: React.FC<{ ptyId: string }> = ({ ptyId }) => <div data-testid="login-terminal">{ptyId}</div>;

  function signingIn() {
    let started: ((e: { accountId: string; ptyId: string }) => void) | null = null;
    let finish: (r: CrewEditResult) => void = () => {};
    const unsubscribed: string[] = [];
    const a = api({
      getHire: async () => detail({ activity: 'held', cause: 'signed-out' }),
      onSignInStarted: (fn) => {
        started = fn;
        return () => void unsubscribed.push('off');
      },
      signInAgain: (...args) => {
        a.edits.push(['signIn', ...args]);
        return new Promise<CrewEditResult>((resolve) => (finish = resolve));
      },
    });
    return {
      a,
      unsubscribed,
      start: (e: { accountId: string; ptyId: string }) => act(() => started?.(e)),
      finish: (r: CrewEditResult) => act(async () => finish(r)),
    };
  }

  test('the terminal appears once the login pty starts, and closes when the sign in ends', async () => {
    const s = signingIn();
    render(<HireDetail hireId="h1" api={s.a} now={() => NOW} LoginTerminal={FakeTerminal} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    s.start({ accountId: 'acc-1', ptyId: 'pty-acc-1' });
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('/login');
    expect(screen.getByTestId('login-terminal').textContent).toBe('pty-acc-1');
    expect(screen.queryByRole('button', { name: "I'm logged in" })).toBeNull();
    await s.finish({ ok: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await screen.findByText('Signed in.');
    expect(s.a.edits).toContainEqual(['closeSignIn', 'pty-acc-1']);
    expect(s.unsubscribed).toEqual(['off']);
  });

  test("another account's login is not shown here", async () => {
    const s = signingIn();
    render(<HireDetail hireId="h1" api={s.a} now={() => NOW} LoginTerminal={FakeTerminal} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    s.start({ accountId: 'acc-2', ptyId: 'pty-acc-2' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('cancel ends the login, and the cancelled sign in is shown', async () => {
    const s = signingIn();
    render(<HireDetail hireId="h1" api={s.a} now={() => NOW} LoginTerminal={FakeTerminal} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    s.start({ accountId: 'acc-1', ptyId: 'pty-acc-1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel sign in' }));
    expect(s.a.edits).toContainEqual(['closeSignIn', 'pty-acc-1']);
    await s.finish({ ok: false, error: 'Sign-in was cancelled.' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await screen.findByText('Sign-in was cancelled.');
  });

  test('a second press while signing in does not start another login', async () => {
    const s = signingIn();
    render(<HireDetail hireId="h1" api={s.a} now={() => NOW} LoginTerminal={FakeTerminal} />);
    const button = await screen.findByRole('button', { name: 'Sign in again' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(s.a.edits.filter((e) => e[0] === 'signIn')).toHaveLength(1);
  });

  test('leaving the page mid-login ends the login pty', async () => {
    const s = signingIn();
    const view = render(<HireDetail hireId="h1" api={s.a} now={() => NOW} LoginTerminal={FakeTerminal} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    s.start({ accountId: 'acc-1', ptyId: 'pty-acc-1' });
    await screen.findByRole('dialog');
    view.unmount();
    expect(s.a.edits).toContainEqual(['closeSignIn', 'pty-acc-1']);
  });
});

describe('import from Office', () => {
  test('offered only when Office is on this machine, and the result is said plainly', async () => {
    const plain = render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await screen.findByText('Fresh PO');
    expect(screen.queryByText('Import from Office')).toBeNull();
    plain.unmount();

    const a = api({
      officeEmployees: async () => ['fresh-po'],
      importFromOffice: async (...args) => (a.edits.push(['import', ...args]), { ok: true, skills: 3, notes: 1, work: 47, skipped: ['skills/big/SKILL.md'], failed: [] }),
    });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByText('Import fresh-po'));
    await screen.findByText('Imported 3 skill files, 1 notes and 47 work files. Skipped skills/big/SKILL.md.');
    expect(a.edits).toEqual([['import', 'h1', 'fresh-po']]);
  });
});

describe('make this machine home', () => {
  test('offered only for a hire with no home, and it asks for the move card', async () => {
    const plain = render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await screen.findByText('Fresh PO');
    expect(screen.queryByText('Make this machine home')).toBeNull();
    plain.unmount();

    const a = api({ getHire: async () => detail({ state: 'held:no-home' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByText('Make this machine home'));
    await screen.findByText('Asked to move it here. Approve the move card to finish.');
    expect(a.edits).toEqual([['home', 'h1']]);
  });
});

describe("the hire's account on Windows", () => {
  test('an account that still needs Crew sign-in offers Sign in for Crew in the account section', async () => {
    const w = window as unknown as { electronAPI?: unknown };
    const before = w.electronAPI;
    w.electronAPI = { platform: 'win32', crewHireAccounts: async () => [{ id: 'acc-1', label: 'Work', needs: 'crew-token' }] };
    try {
      render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
      const button = await screen.findByText('Sign in for Crew');
      expect(button.closest('section')?.querySelector('h3')?.textContent).toBe('Account');
    } finally {
      w.electronAPI = before;
    }
  });
});

describe("the hire's routines", () => {
  test('adds a routine with the prompt, schedule and the owner\'s time zone by default', async () => {
    const a = api({ getHire: async () => detail({ defaultTimezone: 'Europe/London' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByText('Add routine'));
    const form = screen.getByRole('group', { name: 'New routine' });
    expect((form.querySelectorAll('input')[1] as HTMLInputElement).value).toBe('Europe/London');
    fireEvent.change(form.querySelector('textarea')!, { target: { value: 'Triage the board' } });
    fireEvent.change(form.querySelectorAll('input')[0], { target: { value: '0 8 * * *' } });
    fireEvent.click(screen.getByText('Save routine'));
    await waitFor(() => expect(a.edits).toEqual([['routine-create', 'h1', { prompt: 'Triage the board', cron: '0 8 * * *', timezone: 'Europe/London' }]]));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'New routine' })).toBeNull());
  });

  test('edits and deletes a routine', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByLabelText('Edit routine Morning standup'));
    const form = screen.getByRole('group', { name: 'Edit routine Morning standup' });
    fireEvent.change(form.querySelectorAll('input')[0], { target: { value: '30 9 * * 1-5' } });
    fireEvent.click(screen.getByText('Save routine'));
    await waitFor(() => expect(a.edits[0]).toEqual(['routine-update', 'h1', 'r1', { prompt: 'Morning standup', cron: '30 9 * * 1-5', timezone: 'America/Chicago' }]));
    fireEvent.click(await screen.findByLabelText('Delete routine Morning standup'));
    await waitFor(() => expect(a.edits[1]).toEqual(['routine-delete', 'h1', 'r1']));
  });

  test('a Hub that synced the business-hours flag gets a box for it on edit and on add, and the list says so', async () => {
    const synced = [{ routineId: 'r1', cron: '0 9 * * 1-5', timezone: 'America/Chicago', prompt: 'Morning standup', lastFired: null, businessHoursOnly: true }];
    const a = api({ getHire: async () => detail({ routines: synced }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    expect((await screen.findByText(/business hours only/)).textContent).toContain('0 9 * * 1-5 (America/Chicago) · business hours only');
    fireEvent.click(screen.getByLabelText('Edit routine Morning standup'));
    const hours = screen.getByRole('checkbox', { name: 'Business hours only' }) as HTMLInputElement;
    expect(hours.checked).toBe(true);
    fireEvent.click(hours);
    fireEvent.click(screen.getByText('Save routine'));
    await waitFor(() => expect(a.edits[0]).toEqual(['routine-update', 'h1', 'r1', { prompt: 'Morning standup', cron: '0 9 * * 1-5', timezone: 'America/Chicago', businessHoursOnly: false }]));
    fireEvent.click(await screen.findByText('Add routine'));
    expect((screen.getByRole('checkbox', { name: 'Business hours only' }) as HTMLInputElement).checked).toBe(false);
  });

  test('a routine synced without the flag gets no box, so an older Hub is never sent it', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    fireEvent.click(await screen.findByLabelText('Edit routine Morning standup'));
    expect(screen.queryByRole('checkbox', { name: 'Business hours only' })).toBeNull();
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(screen.getByText('Add routine'));
    expect(screen.queryByRole('checkbox', { name: 'Business hours only' })).toBeNull();
  });

  test('a conflict or a refusal shows inline and keeps the form open', async () => {
    const conflict = 'This routine changed somewhere else since it was shown. It has been refreshed; make the change again.';
    const a = api({ updateRoutine: async () => ({ ok: false, error: conflict }), deleteRoutine: async () => ({ ok: false, error: 'Crew refused the routine (unknown).' }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.click(await screen.findByLabelText('Delete routine Morning standup'));
    expect((await screen.findByRole('alert')).textContent).toBe('Crew refused the routine (unknown).');
    fireEvent.click(screen.getByLabelText('Edit routine Morning standup'));
    fireEvent.click(screen.getByText('Save routine'));
    await waitFor(() => expect(screen.getAllByRole('alert').map((e) => e.textContent)).toContain(conflict));
    expect(screen.getByRole('group', { name: 'Edit routine Morning standup' })).toBeTruthy();
  });
});

describe("the hire's Always allow rules", () => {
  test('lists each rule with a Remove button that removes that rule', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    expect((await screen.findByText('Bash(gh pr view:*)')).tagName).toBe('CODE');
    fireEvent.click(screen.getByLabelText('Remove Read(//Users/a/notes.md)'));
    await waitFor(() => expect(a.edits.filter((e) => e[0] === 'rule-remove')).toEqual([['rule-remove', 'h1', 'Read(//Users/a/notes.md)']]));
  });

  test('a refusal shows on its row, and a hire with no rules says how one is added', async () => {
    render(<HireDetail hireId="h1" api={api({ removeAllowRule: async () => ({ ok: false, error: 'That rule is not on this machine.' }) })} now={() => NOW} />);
    fireEvent.click(await screen.findByLabelText('Remove Bash(gh pr view:*)'));
    expect((await screen.findByRole('alert')).textContent).toBe('That rule is not on this machine.');
    cleanup();
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ allowRules: [] }) })} now={() => NOW} />);
    expect(await screen.findByText(/No Always allow rules/)).toBeTruthy();
  });
});

describe("the hire's products and lead", () => {
  const box = (label: string) => screen.getByRole('checkbox', { name: label }) as HTMLInputElement;

  test('edits the products with Everything standing alone, and saves them', async () => {
    const a = api();
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    await waitFor(() => expect(box('Care').checked).toBe(true));
    fireEvent.click(box('Fresh'));
    fireEvent.click(box('Everything'));
    expect(box('Care').checked).toBe(false);
    expect(box('Fresh').checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save products' }));
    await waitFor(() => expect(a.edits).toContainEqual(['products', 'h1', ['all']]));
  });

  test('no product left keeps Save off', async () => {
    render(<HireDetail hireId="h1" api={api()} now={() => NOW} />);
    await waitFor(() => expect(box('Care').checked).toBe(true));
    fireEvent.click(box('Care'));
    expect((screen.getByRole('button', { name: 'Save products' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('picks a lead from the choices, and lists the reports', async () => {
    const a = api({ getHire: async () => detail({ reports: [{ hireId: 'r1', name: 'Care Helper' }] }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const select = (await screen.findByRole('combobox', { name: 'Reports to' })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['No one', 'Care Lead']);
    fireEvent.change(select, { target: { value: 'hire:lead-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save lead' }));
    await waitFor(() => expect(a.edits).toContainEqual(['lead', 'h1', 'lead-1']));
    expect(screen.getByRole('list', { name: 'Reports' }).textContent).toBe('Care Helper');
  });

  // Picks in the microtask after the commit, ahead of its passive effects. Not a MutationObserver: happy-dom drops one on GC.
  async function pickOnArrival(pick: (select: HTMLSelectElement) => void) {
    let picked = false;
    const onRender = () => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="Reports to"]');
      if (picked || !select) return;
      picked = true;
      queueMicrotask(() => pick(select));
    };
    render(
      <React.Profiler id="hire" onRender={onRender}>
        <HireDetail hireId="h1" api={api()} now={() => NOW} />
      </React.Profiler>,
    );
    await screen.findByRole('combobox', { name: 'Reports to' });
    await act(async () => {});
    expect(picked).toBe(true);
  }

  test('a lead picked the moment the picker appears is kept', async () => {
    await pickOnArrival((select) => fireEvent.change(select, { target: { value: 'hire:lead-1' } }));
    expect((screen.getByRole('combobox', { name: 'Reports to' }) as HTMLSelectElement).value).toBe('hire:lead-1');
    expect((screen.getByRole('button', { name: 'Save lead' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('a product picked the moment the picker appears is kept', async () => {
    await pickOnArrival(() => fireEvent.click(box('Fresh')));
    expect(box('Fresh').checked).toBe(true);
    expect(box('Care').checked).toBe(true);
  });

  const ada = { id: 'p-ada', name: 'Ada Ops', title: 'Head of Ops', githubLogin: null, aliases: [], about: '', responsibilities: '', workingHours: null, timezone: '', managerId: null };

  test('a hire whose body carries a person manager can report to a person from the directory', async () => {
    const a = api({ getHire: async () => detail({ reportsToPersonId: null }), listPeople: async () => [ada], setManager: async (...args) => (a.edits.push(['manager', ...args]), { ok: true }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    await screen.findByRole('option', { name: 'Ada Ops, Head of Ops' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Reports to' }), { target: { value: 'person:p-ada' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save lead' }));
    await waitFor(() => expect(a.edits).toContainEqual(['manager', 'h1', 'p-ada']));
    expect(a.edits.some((e) => e[0] === 'lead')).toBe(false);
  });

  test('a Hub whose hires carry no person manager offers no people', async () => {
    render(<HireDetail hireId="h1" api={api({ listPeople: async () => [ada], setManager: async () => ({ ok: true }) })} now={() => NOW} />);
    const select = (await screen.findByRole('combobox', { name: 'Reports to' })) as HTMLSelectElement;
    await act(async () => {});
    expect([...select.options].map((o) => o.textContent)).toEqual(['No one', 'Care Lead']);
  });

  test('a hire under a person shows them selected, and No one clears the person', async () => {
    const a = api({ getHire: async () => detail({ reportsToPersonId: 'p-ada' }), listPeople: async () => [ada], setManager: async (...args) => (a.edits.push(['manager', ...args]), { ok: true }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    await screen.findByRole('option', { name: 'Ada Ops, Head of Ops' });
    const select = screen.getByRole('combobox', { name: 'Reports to' }) as HTMLSelectElement;
    expect(select.value).toBe('person:p-ada');
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save lead' }));
    await waitFor(() => expect(a.edits).toContainEqual(['manager', 'h1', null]));
  });

  test('a person manager stays selected when the directory cannot be read', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ reportsToPersonId: 'p-ada' }), listPeople: async () => null, setManager: async () => ({ ok: true }) })} now={() => NOW} />);
    const select = (await screen.findByRole('combobox', { name: 'Reports to' })) as HTMLSelectElement;
    expect(select.value).toBe('person:p-ada');
  });

  test('read only, a person manager is shown by name', async () => {
    render(<HireDetail hireId="h1" api={api({ listProducts: async () => null, listPeople: async () => [ada], getHire: async () => detail({ reportsToPersonId: 'p-ada' }) })} now={() => NOW} />);
    await screen.findByText('Ada Ops');
  });

  test('with no catalog from the Hub both are read only', async () => {
    render(<HireDetail hireId="h1" api={api({ listProducts: async () => null, getHire: async () => detail({ leadHireId: 'lead-1' }) })} now={() => NOW} />);
    await screen.findByText('Crew Hub needs an update before products or the lead can change.');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Reports to' })).toBeNull();
    expect(screen.getByText('Care Lead')).toBeTruthy();
  });

  test('a product the catalog does not list is shown as its id', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ products: ['care', 'retired-product'] }) })} now={() => NOW} />);
    expect(await screen.findByText("Not in Crew Hub's list: retired-product")).toBeTruthy();
  });
});

describe('the Chat and Settings tabs', () => {
  function chat(available: boolean) {
    const listeners = new Set<(e: CrewChatEvent) => void>();
    const reads: string[] = [];
    const api: CrewChatApi = {
      available: async () => available,
      read: async (hireId) => (reads.push(hireId), { ok: true, messages: [{ id: 'm1', from: 'hire', text: 'Morning, Ann', at: NOW }], cards: [], more: false }),
      send: async () => ({ ok: true }),
      answer: async () => ({ ok: true }),
      onEvent: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      newId: () => 'id-1',
    };
    return { api, reads, emit: (e: CrewChatEvent) => act(() => listeners.forEach((fn) => fn(e))) };
  }

  test('a Hub with chat opens on Chat, with the hire still named above the tabs', async () => {
    const c = chat(true);
    render(<HireDetail hireId="h1" api={api({ chat: c.api })} now={() => NOW} />);
    expect(await screen.findByText('Morning, Ann')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Fresh PO')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Usage' })).toBeNull();
    expect(c.reads).toEqual(['h1']);
  });

  test('Settings holds what the page showed before', async () => {
    render(<HireDetail hireId="h1" api={api({ chat: chat(true).api })} now={() => NOW} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('heading', { name: 'Usage' })).toBeTruthy();
    expect(screen.queryByText('Morning, Ann')).toBeNull();
  });

  test('a Hub without chat shows no tabs and reads no chat', async () => {
    const c = chat(false);
    render(<HireDetail hireId="h1" api={api({ chat: c.api })} now={() => NOW} />);
    expect(await screen.findByRole('heading', { name: 'Usage' })).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(c.reads).toEqual([]);
  });

  test('chat arriving with a reconnect brings the tabs; a tab the owner chose stays chosen through a drop', async () => {
    const c = chat(false);
    render(<HireDetail hireId="h1" api={api({ chat: c.api })} now={() => NOW} />);
    await screen.findByRole('heading', { name: 'Usage' });
    c.emit({ type: 'resync', available: true });
    expect((await screen.findByRole('tab', { name: 'Chat' })).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    c.emit({ type: 'resync', available: false });
    c.emit({ type: 'resync', available: true });
    expect(screen.getByRole('tab', { name: 'Settings' }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('a draft of a saved value', () => {
  const Field: React.FC<{ saved: string; typeFirst?: string }> = ({ saved, typeFirst }) => {
    const [draft, setDraft, field] = useSavedDraft<HTMLInputElement>(saved);
    React.useLayoutEffect(() => {
      if (typeFirst) setDraft(typeFirst);
    }, []);
    return <input aria-label="draft" ref={field} value={draft} onChange={(e) => setDraft(e.target.value)} />;
  };
  const box = () => screen.getByLabelText('draft') as HTMLInputElement;

  test('keeps an edit made before its first effects run', () => {
    render(<Field saved="Triage." typeFirst="Typed early" />);
    expect(box().value).toBe('Typed early');
  });

  test('follows a saved value that changes and then changes back', () => {
    const { rerender } = render(<Field saved="A" />);
    rerender(<Field saved="B" />);
    expect(box().value).toBe('B');
    rerender(<Field saved="A" />);
    expect(box().value).toBe('A');
  });
});

describe('role text, skills and hire settings', () => {
  const skillsApi = (files: { path: string; content: string }[] | null, save: () => Promise<CrewEditResult> = async () => ({ ok: true })) => {
    const saves: unknown[][] = [];
    return {
      saves,
      getSkillFiles: async () => files,
      saveSkillFiles: async (...args: unknown[]) => (saves.push(args), save()),
    };
  };
  const noSettings = { getSettings: async () => null, editSetting: async () => ({ ok: true }) as CrewEditResult, onChanged: () => () => {} };

  test('a Hub that sends no role text shows no Role or Skills editor, and an old Hub no hire settings', async () => {
    const skills = skillsApi([]);
    render(<HireDetail hireId="h1" api={api({ setRoleText: async () => ({ ok: true }), skills, settings: noSettings })} now={() => NOW} />);
    await screen.findByLabelText('Job description');
    expect(screen.queryByLabelText('Role')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Skills' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Hire settings' })).toBeNull();
  });

  test('the role text is edited live and saved as typed, with Saving while the Hub answers', async () => {
    let answer!: (r: CrewEditResult) => void;
    const sent: [string, string][] = [];
    let stored = 'Triage the inbox.';
    const a = api({
      getHire: async () => detail({ roleText: stored }),
      setRoleText: (id, text) => (sent.push([id, text]), new Promise((r) => (answer = (res) => ((stored = text), r(res))))),
    });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    const box = (await screen.findByLabelText('Role')) as HTMLTextAreaElement;
    expect(box.value).toBe('Triage the inbox.');
    fireEvent.change(box, { target: { value: 'Merge Dependabot patches.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
    expect(sent).toEqual([['h1', 'Merge Dependabot patches.']]);
    const saving = screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);
    await act(async () => answer({ ok: true }));
    await screen.findByText('Role saved. It takes effect on the next run.');
  });

  test('a role that changed since the text was set shows a review hint on the editor, and saving the text unchanged clears it', async () => {
    let behind = true;
    const sent: string[] = [];
    const a = api({ getHire: async () => detail({ roleText: 'Triage.', roleBehind: behind }), setRoleText: async (_id, text) => ((behind = false), sent.push(text), { ok: true }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    expect((await screen.findByRole('status')).textContent).toContain('Role updated — review');
    const save = screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await screen.findByText('Role saved. It takes effect on the next run.');
    expect(sent).toEqual(['Triage.']);
    expect(screen.queryByText(/Role updated — review/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("the Hub's refusal of role text shows beside the box", async () => {
    const a = api({ getHire: async () => detail({ roleText: '' }), setRoleText: async () => ({ ok: false, error: "a hire's run can't edit its role" }) });
    render(<HireDetail hireId="h1" api={a} now={() => NOW} />);
    fireEvent.change(await screen.findByLabelText('Role'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
    expect((await screen.findByRole('alert')).textContent).toBe("a hire's run can't edit its role");
  });

  test('skill files are edited, added and removed, then saved as one new bundle', async () => {
    const skills = skillsApi([{ path: 'triage/SKILL.md', content: 'Triage.' }]);
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ roleText: '' }), skills })} now={() => NOW} />);
    const file = (await screen.findByLabelText('Skill file triage/SKILL.md')) as HTMLTextAreaElement;
    expect(file.value).toBe('Triage.');
    expect((screen.getByRole('button', { name: 'Save skills' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(file, { target: { value: 'Triage daily.' } });
    fireEvent.change(screen.getByLabelText('New skill file path'), { target: { value: 'deps/SKILL.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    fireEvent.change(screen.getByLabelText('Skill file deps/SKILL.md'), { target: { value: 'Dependabot.' } });
    fireEvent.click(screen.getByRole('tab', { name: 'triage/SKILL.md' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove triage/SKILL.md' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
    await screen.findByText('Skills saved. They take effect on the next run.');
    expect(skills.saves).toEqual([['h1', [{ path: 'deps/SKILL.md', content: 'Dependabot.' }]]]);
  });

  test('skills show their empty, missing, saving and refused states', async () => {
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ roleText: '' }), skills: skillsApi([]) })} now={() => NOW} />);
    await screen.findByText('No skill files. Add one below.');
    cleanup();
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ roleText: '' }), skills: skillsApi(null) })} now={() => NOW} />);
    await screen.findByText("The pinned skill bundle hasn't reached this machine, so its files can't be edited here yet.");
    cleanup();
    let answer!: (r: CrewEditResult) => void;
    const slow = skillsApi([{ path: 'a.md', content: 'A' }], () => new Promise((r) => (answer = r)));
    render(<HireDetail hireId="h1" api={api({ getHire: async () => detail({ roleText: '' }), skills: slow })} now={() => NOW} />);
    fireEvent.change(await screen.findByLabelText('Skill file a.md'), { target: { value: 'B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
    expect((screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer({ ok: false, error: 'The skills were not saved (offline).' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The skills were not saved (offline).');
  });

  test("the hire's own settings show under Caps, only its scope, editable by a non-admin owner, with an empty state", async () => {
    const edits: unknown[][] = [];
    const settings = {
      getSettings: async () => ({
        admin: false,
        entries: [
          { scope: 'h1', key: 'fetchHosts', value: ['docs.github.com'], defaultValue: [], updatedBy: null, updatedAt: null },
          { scope: 'org', key: 'gateway.timeoutMs', value: 1, defaultValue: 1, updatedBy: null, updatedAt: null },
        ],
      }),
      editSetting: async (...args: unknown[]) => (edits.push(args), { ok: true }) as CrewEditResult,
      onChanged: () => () => {},
    };
    render(<HireDetail hireId="h1" api={api({ settings })} now={() => NOW} />);
    const hosts = (await screen.findByLabelText('fetchHosts')) as HTMLTextAreaElement;
    expect(hosts.value).toBe('docs.github.com');
    expect(screen.queryByLabelText('gateway.timeoutMs')).toBeNull();
    fireEvent.change(hosts, { target: { value: 'docs.github.com\nnpmjs.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fetchHosts' }));
    await waitFor(() => expect(edits).toEqual([['h1', 'fetchHosts', ['docs.github.com', 'npmjs.com']]]));
    cleanup();
    render(<HireDetail hireId="h1" api={api({ settings: { ...settings, getSettings: async () => ({ admin: false, entries: [] }) } })} now={() => NOW} />);
    await screen.findByText('No settings for this hire yet.');
  });
});
