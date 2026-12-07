import { afterEach, describe, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { HireChat, type CrewChatApi } from '../HireChat';
import { CrewCardView } from '../CrewCardView';
import type { CrewCardAnswerInput, CrewChatCard, CrewChatEvent, CrewChatMessage, CrewChatPage, CrewChatResult } from '../../../../shared/types';

afterEach(cleanup);

const HIRE = 'h1';
const msg = (n: number, over: Partial<CrewChatMessage> = {}): CrewChatMessage => ({ id: `m${n}`, from: 'hire', text: `hire says ${n}`, at: 1_000 * n, ...over });
const needsYou = (over: Partial<CrewChatCard> = {}): CrewChatCard => ({
  cardId: 'c1',
  kind: 'needs_you',
  open: true,
  lines: ['Pick the release window'],
  status: '',
  tainted: false,
  buttons: [
    { title: 'Done', decision: 'approved', choice: 'done' },
    { title: 'Reply', decision: 'approved', choice: 'reply' },
  ],
  raisedAt: 2_500,
  ...over,
});

function fakeChat(pages: CrewChatPage[] = [{ ok: true, messages: [msg(1), msg(2)], cards: [], more: false }]) {
  const listeners = new Set<(e: CrewChatEvent) => void>();
  const reads: (string | undefined)[] = [];
  const sends: [string, string, string][] = [];
  const answers: CrewCardAnswerInput[] = [];
  let n = 0;
  const state = {
    sendResult: [{ ok: true }] as CrewChatResult[],
    answerResult: [{ ok: true }] as CrewChatResult[],
  };
  const api: CrewChatApi = {
    available: async () => true,
    read: async (_hire, before) => (reads.push(before), pages[Math.min(reads.length - 1, pages.length - 1)]),
    send: async (...args) => (sends.push(args), state.sendResult.shift() ?? { ok: true }),
    answer: async (input) => (answers.push(input), state.answerResult.shift() ?? { ok: true }),
    onEvent: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    newId: () => `id-${++n}`,
  };
  const emit = (e: CrewChatEvent) => act(() => listeners.forEach((fn) => fn(e)));
  return { api, reads, sends, answers, state, emit, listeners };
}

/** Reads that wait until the test answers them, in any order. */
function heldReads() {
  const f = fakeChat();
  const held: ((page: CrewChatPage) => void)[] = [];
  const reads: (string | undefined)[] = [];
  f.api.read = (_hire, before) => new Promise((resolve) => (reads.push(before), held.push(resolve)));
  return { ...f, reads, answer: (n: number, page: CrewChatPage) => held[n](page) };
}

const composer = () => screen.getByRole('textbox', { name: 'Message Fresh PO' }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });

describe('the chat with a hire', () => {
  test('reads the newest page on open and shows both sides', async () => {
    const f = fakeChat([{ ok: true, messages: [msg(1), msg(2, { from: 'owner', text: 'from my phone', via: 'teams' })], cards: [], more: false }]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    expect(await screen.findByText('hire says 1')).toBeTruthy();
    expect(screen.getByText('from my phone')).toBeTruthy();
    expect(screen.getByText(/You, in Teams/)).toBeTruthy();
    expect(f.reads).toEqual([undefined]);
  });

  test('a send shows at once, under a new id, and settles on the ack', async () => {
    const f = fakeChat();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} now={() => 9_000} />);
    await screen.findByText('hire says 1');
    type('  ship it  ');
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(screen.getByText('ship it')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Sending…')).toBeNull());
    expect(f.sends).toEqual([['id-1', HIRE, 'ship it']]);
    expect(composer().value).toBe('');
  });

  test('Shift+Enter is a new line, not a send', async () => {
    const f = fakeChat();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await screen.findByText('hire says 1');
    type('line one');
    fireEvent.keyDown(composer(), { key: 'Enter', shiftKey: true });
    expect(f.sends).toEqual([]);
  });

  test('a lost send offers Retry under the same id; a final refusal offers Remove', async () => {
    const f = fakeChat();
    f.state.sendResult = [{ ok: false, retry: true, error: "Crew Hub didn't answer." }, { ok: true }, { ok: false, retry: false, error: 'This hire has been let go.' }];
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await screen.findByText('hire says 1');
    type('first');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(f.sends.map((s) => s[0])).toEqual(['id-1', 'id-1']);

    type('second');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/This hire has been let go/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('second')).toBeNull();
  });

  test('the Hub echo of a send takes its place, and a message for another hire is ignored', async () => {
    const f = fakeChat();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await screen.findByText('hire says 1');
    f.emit({ type: 'message', hireId: HIRE, message: msg(3, { text: 'live reply' }) });
    f.emit({ type: 'message', hireId: 'other', message: msg(4, { text: 'not ours' }) });
    expect(screen.getByText('live reply')).toBeTruthy();
    expect(screen.queryByText('not ours')).toBeNull();
  });

  test('an open card waits on you with its buttons, and the timeline only points at it', async () => {
    const f = fakeChat([{ ok: true, messages: [msg(1), msg(3)], cards: [needsYou()], more: false }]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    const strip = await screen.findByRole('region', { name: 'Waiting on you' });
    expect(within(strip).getByRole('button', { name: 'Done' })).toBeTruthy();
    expect(screen.getAllByText('Pick the release window')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Done' })).toHaveLength(1);
    const list = screen.getByLabelText('Chat with Fresh PO');
    expect(within(list).queryByLabelText('Needs you card')).toBeNull();
    const texts = [...list.children].map((c) => c.textContent);
    expect(texts).toEqual(['hire says 1', 'Needs you card: waiting on you, above.', 'hire says 3'].map((t) => expect.stringContaining(t)));
  });

  test('once the card closes, the timeline shows it in full', async () => {
    const f = fakeChat([{ ok: true, messages: [msg(1)], cards: [needsYou({ open: false, status: 'Done, by Ann', buttons: [] })], more: false }]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    const list = await screen.findByLabelText('Chat with Fresh PO');
    await within(list).findByLabelText('Needs you card');
    expect(within(list).getByText('Pick the release window')).toBeTruthy();
    expect(screen.queryByText(/waiting on you, above/)).toBeNull();
  });

  test('an answer locks the card until the Hub renders it closed; the strip then empties', async () => {
    const f = fakeChat([{ ok: true, messages: [msg(1)], cards: [needsYou()], more: false }]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Answered. Waiting for Crew Hub…')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement).disabled).toBe(true);
    expect(f.answers).toEqual([{ id: 'id-1', cardId: 'c1', decision: 'approved', choice: 'done' }]);
    f.emit({ type: 'card', hireId: HIRE, card: needsYou({ open: false, status: 'Done, by Ann', buttons: [] }) });
    expect(screen.queryByRole('region', { name: 'Waiting on you' })).toBeNull();
    expect(screen.getByText('Done, by Ann')).toBeTruthy();
  });

  test('Reply asks for words, and a lost answer is retried under the same id', async () => {
    const f = fakeChat([{ ok: true, messages: [], cards: [needsYou()], more: false }]);
    f.state.answerResult = [{ ok: false, retry: true, error: "Crew Hub didn't answer." }, { ok: true }];
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    const send = screen.getByRole('button', { name: 'Send reply' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply text' }), { target: { value: ' Thursday ' } });
    fireEvent.click(send);
    expect(await screen.findByText("Crew Hub didn't answer.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await screen.findByText('Answered. Waiting for Crew Hub…');
    expect(f.answers).toEqual([
      { id: 'id-1', cardId: 'c1', decision: 'approved', choice: 'reply', text: 'Thursday' },
      { id: 'id-1', cardId: 'c1', decision: 'approved', choice: 'reply', text: 'Thursday' },
    ]);
  });

  test('a lost Approve followed by Deny goes out under a new id', async () => {
    const f = fakeChat([{ ok: true, messages: [], cards: [needsYou({ buttons: [{ title: 'Approve', decision: 'approved' }, { title: 'Deny', decision: 'denied' }] })], more: false }]);
    f.state.answerResult = [{ ok: false, retry: true, error: "Crew Hub didn't answer." }, { ok: true }];
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText("Crew Hub didn't answer.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await screen.findByText('Answered. Waiting for Crew Hub…');
    expect(f.answers).toEqual([
      { id: 'id-1', cardId: 'c1', decision: 'approved' },
      { id: 'id-2', cardId: 'c1', decision: 'denied' },
    ]);
  });

  test('a resync unlocks an answered card the page still shows open, and lets a closed one show its status', async () => {
    const two = [needsYou(), needsYou({ cardId: 'c2', lines: ['Second ask'] })];
    const f = fakeChat([
      { ok: true, messages: [], cards: two, more: false },
      { ok: true, messages: [], cards: [needsYou(), needsYou({ cardId: 'c2', open: false, status: 'Done, by Ann', buttons: [] })], more: false },
    ]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    const [first, second] = await screen.findAllByRole('button', { name: 'Done' });
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(screen.getAllByText('Answered. Waiting for Crew Hub…').length).toBe(2));
    f.emit({ type: 'resync', available: true });
    expect(await screen.findByText('Done, by Ann')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Answered. Waiting for Crew Hub…')).toBeNull());
    expect((screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('a resync leaves a card locked while its answer is still in flight', async () => {
    const f = fakeChat([
      { ok: true, messages: [], cards: [needsYou()], more: false },
      { ok: true, messages: [], cards: [needsYou()], more: false },
    ]);
    let land: (r: CrewChatResult) => void = () => {};
    f.api.answer = (input) => (f.answers.push(input), new Promise((resolve) => (land = resolve)));
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    f.emit({ type: 'resync', available: true });
    await waitFor(() => expect(f.reads.length).toBe(2));
    await act(async () => {});
    expect((screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => land({ ok: true }));
    expect(screen.getByText('Answered. Waiting for Crew Hub…')).toBeTruthy();
  });

  test('Load earlier reads before the oldest message and disappears when there is no more', async () => {
    const f = fakeChat([
      { ok: true, messages: [msg(5), msg(6)], cards: [], more: true },
      { ok: true, messages: [msg(3), msg(4)], cards: [], more: false },
    ]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load earlier' }));
    expect(await screen.findByText('hire says 3')).toBeTruthy();
    expect(f.reads).toEqual([undefined, 'm5']);
    expect(screen.queryByRole('button', { name: 'Load earlier' })).toBeNull();
  });

  test('offline disables sending and answering; a resync re-reads and opens it again', async () => {
    const f = fakeChat([
      { ok: true, messages: [msg(1)], cards: [needsYou()], more: false },
      { ok: true, messages: [msg(1), msg(2, { text: 'said while away' })], cards: [needsYou()], more: false },
    ]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await screen.findByText('hire says 1');
    f.emit({ type: 'resync', available: false });
    expect(screen.getByText('Crew is offline. Chat comes back when it reconnects.')).toBeTruthy();
    expect(composer().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('hire says 1')).toBeTruthy();
    f.emit({ type: 'resync', available: true });
    expect(await screen.findByText('said while away')).toBeTruthy();
    expect(composer().disabled).toBe(false);
    expect(f.reads).toEqual([undefined, undefined]);
  });

  test('a read with no chat to reach says offline once; any other failure says why', async () => {
    const f = fakeChat([{ ok: false, unavailable: true, error: 'Chat needs Crew online, with a Crew Hub that has chat.' }]);
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    expect(await screen.findByText('Crew is offline. Chat comes back when it reconnects.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(composer().disabled).toBe(true);
    cleanup();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={fakeChat([{ ok: false, unavailable: false, error: "Crew Hub doesn't know this hire as yours." }]).api} />);
    expect((await screen.findByRole('alert')).textContent).toContain("doesn't know this hire");
    expect(composer().disabled).toBe(false);
  });

  test('a newest read that lands after a later one is dropped', async () => {
    const f = heldReads();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    f.emit({ type: 'resync', available: true });
    expect(f.reads.length).toBe(2);
    await act(async () => f.answer(1, { ok: true, messages: [msg(7), msg(8)], cards: [], more: true }));
    expect(screen.getByText('hire says 8')).toBeTruthy();
    await act(async () => f.answer(0, { ok: true, messages: [msg(1)], cards: [], more: true }));
    expect(screen.getByText('hire says 8')).toBeTruthy();
    expect(screen.queryByText('hire says 1')).toBeNull();
  });

  test('a read started for the previous hire never lands in the next one', async () => {
    const f = heldReads();
    const { rerender } = render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await act(async () => f.answer(0, { ok: true, messages: [msg(5)], cards: [], more: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }));
    rerender(<HireChat hireId="h2" hireName="Fresh PO" api={f.api} />);
    await act(async () => f.answer(2, { ok: true, messages: [msg(9)], cards: [], more: false }));
    await act(async () => f.answer(1, { ok: true, messages: [msg(4)], cards: [], more: false }));
    expect(screen.getByText('hire says 9')).toBeTruthy();
    expect(screen.queryByText('hire says 4')).toBeNull();
    expect(screen.queryByText('hire says 5')).toBeNull();
  });

  test('changing hire mid Load earlier leaves the next hire able to load earlier', async () => {
    const f = heldReads();
    const { rerender } = render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await act(async () => f.answer(0, { ok: true, messages: [msg(5)], cards: [], more: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }));
    rerender(<HireChat hireId="h2" hireName="Fresh PO" api={f.api} />);
    await act(async () => f.answer(2, { ok: true, messages: [msg(9)], cards: [], more: true }));
    await act(async () => f.answer(1, { ok: true, messages: [msg(4)], cards: [], more: false }));
    expect((screen.getByRole('button', { name: 'Load earlier' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('Load earlier is dropped when a newer read replaced what it extended', async () => {
    const f = heldReads();
    render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await act(async () => f.answer(0, { ok: true, messages: [msg(5)], cards: [], more: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }));
    f.emit({ type: 'resync', available: true });
    await act(async () => f.answer(2, { ok: true, messages: [msg(20)], cards: [], more: true }));
    await act(async () => f.answer(1, { ok: true, messages: [msg(4)], cards: [], more: false }));
    expect(screen.getByText('hire says 20')).toBeTruthy();
    expect(screen.queryByText('hire says 4')).toBeNull();
    expect(screen.getByRole('button', { name: 'Load earlier' })).toBeTruthy();
  });

  test('stops listening when closed', async () => {
    const f = fakeChat();
    const { unmount } = render(<HireChat hireId={HIRE} hireName="Fresh PO" api={f.api} />);
    await screen.findByText('hire says 1');
    unmount();
    expect(f.listeners.size).toBe(0);
  });
});

describe('a card as a record', () => {
  test('shows no buttons without an answerer, even while open', () => {
    render(<CrewCardView card={needsYou()} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  test('a closed card shows its status and never its buttons', () => {
    render(<CrewCardView card={needsYou({ open: false, status: 'Denied by Ann' })} answering={{ busy: false, answered: false, error: null, onAnswer: () => {} }} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Denied by Ann')).toBeTruthy();
  });
});
