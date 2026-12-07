import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import type { CardAnswerFrame } from '../protocol';
import type { ChatReadAnswer, LiveAnswer } from '../hub-client';
import { cardAnswerOf, chatPageFrom, registerCrewChatIpc, watchChat, type ChatPort } from '../chat';
import { HIRE, uuid } from './crew-db';

type Handler = (...args: unknown[]) => unknown;

function wire(port: Partial<ChatPort> | null, synced: string[] = [HIRE]) {
  const handlers: Record<string, Handler> = {};
  const calls: unknown[][] = [];
  const full: ChatPort = {
    chatRead: async (...a) => (calls.push(['read', ...a]), { state: 'no-answer' }),
    chatSend: async (...a) => (calls.push(['send', ...a]), { state: 'ack' }),
    cardAnswer: async (...a) => (calls.push(['answer', ...a]), { state: 'ack' }),
    ...port,
  };
  registerCrewChatIpc((channel, handler) => (handlers[channel] = handler), () => (port ? full : null), (id): id is string => synced.includes(id as string));
  return { call: (channel: string, ...args: unknown[]) => handlers[channel](...args), calls, channels: Object.keys(handlers) };
}

describe('chat IPC', () => {
  test('registers exactly the three chat handles', () => {
    expect(wire({}).channels.sort()).toEqual(['crew:cardAnswer', 'crew:chatRead', 'crew:chatSend']);
  });

  test('a read returns the page, and before is passed only when it is a message id', async () => {
    const page = { type: 'chat_page', id: uuid(1), hireId: HIRE, messages: [{ id: uuid(2), from: 'hire', text: 'hi', at: 1 }], cards: [], more: true } as const;
    const w = wire({ chatRead: async (...a) => (w.calls.push(['read', ...a]), { state: 'page', frame: page } as ChatReadAnswer) });
    expect(await w.call('crew:chatRead', HIRE)).toEqual({ ok: true, messages: page.messages, cards: [], more: true });
    expect(await w.call('crew:chatRead', HIRE, uuid(2))).toMatchObject({ ok: true });
    expect(await w.call('crew:chatRead', HIRE, 'oldest')).toMatchObject({ ok: false, unavailable: false });
    expect(w.calls).toEqual([['read', HIRE, undefined], ['read', HIRE, uuid(2)]]);
  });

  test('a hire not synced here, or a missing Hub, reaches no Hub at all', async () => {
    const w = wire({}, []);
    expect(await w.call('crew:chatRead', HIRE)).toMatchObject({ ok: false, unavailable: false });
    expect(await w.call('crew:chatSend', uuid(1), HIRE, 'hi')).toMatchObject({ ok: false, retry: false });
    expect(w.calls).toEqual([]);
    const offline = wire(null);
    expect(await offline.call('crew:chatRead', HIRE)).toMatchObject({ ok: false, unavailable: true });
    expect(await offline.call('crew:chatSend', uuid(1), HIRE, 'hi')).toMatchObject({ ok: false, retry: true });
    expect(await offline.call('crew:cardAnswer', { id: uuid(1), cardId: uuid(2), decision: 'approved' })).toMatchObject({ ok: false, retry: true });
  });

  test('a send needs an id, words, and no more than the protocol carries', async () => {
    const w = wire({});
    expect(await w.call('crew:chatSend', 'm1', HIRE, 'hi')).toMatchObject({ ok: false, retry: false });
    expect(await w.call('crew:chatSend', uuid(1), HIRE, '   ')).toMatchObject({ ok: false, retry: false });
    expect(await w.call('crew:chatSend', uuid(1), HIRE, 'x'.repeat(28_001))).toMatchObject({ ok: false, retry: false });
    expect(await w.call('crew:chatSend', uuid(1), HIRE, 'hello')).toEqual({ ok: true });
    expect(w.calls).toEqual([['send', uuid(1), HIRE, 'hello']]);
  });

  test('a lost answer or a rate limit may go again under the same id; any other refusal is final', async () => {
    const answers: LiveAnswer[] = [
      { state: 'unavailable' },
      { state: 'no-answer' },
      { state: 'refused', reason: 'rate-limited' },
      { state: 'refused', reason: 'closed' },
      { state: 'refused', reason: 'unknown' },
    ];
    const results = [];
    for (const answer of answers) results.push(await wire({ chatSend: async () => answer }).call('crew:chatSend', uuid(1), HIRE, 'hi'));
    expect(results.map((r) => (r as { retry: boolean }).retry)).toEqual([true, true, true, false, false]);
    expect((results[3] as { error: string }).error).toBe('This hire has been let go.');
  });

  test('a card refusal is said in the card’s words, and the Hub’s own why wins', async () => {
    const say = async (answer: LiveAnswer) => ((await wire({ cardAnswer: async () => answer }).call('crew:cardAnswer', { id: uuid(1), cardId: uuid(2), decision: 'denied' })) as { error: string }).error;
    expect(await say({ state: 'refused', reason: 'closed' })).toBe('This card was already answered.');
    expect(await say({ state: 'refused', reason: 'unknown' })).toBe('This card is gone, or is not yours to answer.');
    expect(await say({ state: 'refused', reason: 'malformed', why: 'reply needs words' })).toBe('reply needs words');
    expect(await say({ state: 'refused', reason: 'malformed' })).toBe("Crew Hub couldn't read this answer.");
  });

  test('read refusals and silences map to page errors', () => {
    expect(chatPageFrom({ state: 'unavailable' })).toMatchObject({ ok: false, unavailable: true });
    expect(chatPageFrom({ state: 'no-answer' })).toEqual({ ok: false, unavailable: false, error: "Crew Hub didn't answer." });
    expect(chatPageFrom({ state: 'refused', reason: 'unknown' })).toMatchObject({ error: "Crew Hub doesn't know this hire as yours." });
  });
});

describe('a card answer from the renderer', () => {
  const base = { id: uuid(1), cardId: uuid(2), decision: 'approved' };
  test('carries only the fields the frame has, and text only on a reply', () => {
    expect(cardAnswerOf(base)).toEqual(base);
    expect(cardAnswerOf({ ...base, choice: 'done', text: 'ignored' })).toEqual({ ...base, choice: 'done' });
    expect(cardAnswerOf({ ...base, choice: 'reply', text: '  shipped  ', personId: 'x' })).toEqual({ ...base, choice: 'reply', text: 'shipped' } as Omit<CardAnswerFrame, 'type'>);
  });

  test('is refused before the Hub when it is not one the card offers', () => {
    for (const bad of [null, [], { ...base, id: 'x' }, { ...base, cardId: undefined }, { ...base, decision: 'maybe' }, { ...base, choice: 'later' }, { ...base, choice: 'reply' }, { ...base, choice: 'reply', text: '   ' }, { ...base, choice: 'reply', text: 'x'.repeat(4001) }, { ...base, choice: 'reply', text: 'a\0b' }, { ...base, text: 5 }]) {
      expect(typeof cardAnswerOf(bad)).toBe('string');
    }
    expect(cardAnswerOf({ ...base, choice: 'reply', text: '   ' })).toBe('Reply needs words.');
  });
});

describe('watchChat', () => {
  test('forwards pushes, re-reads on every welcome and every drop, and stops when unwatched', () => {
    let ready = true;
    const hub = Object.assign(new EventEmitter(), { chatReady: () => ready });
    const seen: unknown[] = [];
    const stop = watchChat(hub, (e) => seen.push(e));
    const message = { id: uuid(3), from: 'hire', text: 'hi', at: 1 };
    hub.emit('chat-message', { type: 'chat_message', hireId: HIRE, message });
    hub.emit('chat-card', { type: 'chat_card', hireId: HIRE, card: { cardId: uuid(4) } });
    hub.emit('welcome');
    hub.emit('status', 'online');
    hub.emit('status', 'connecting');
    ready = false;
    hub.emit('welcome');
    expect(seen).toEqual([
      { type: 'message', hireId: HIRE, message },
      { type: 'card', hireId: HIRE, card: { cardId: uuid(4) } },
      { type: 'resync', available: true },
      { type: 'resync', available: false },
      { type: 'resync', available: false },
    ]);
    stop();
    hub.emit('welcome');
    hub.emit('chat-message', { type: 'chat_message', hireId: HIRE, message });
    expect(seen).toHaveLength(5);
    expect(hub.listenerCount('welcome') + hub.listenerCount('status') + hub.listenerCount('chat-message') + hub.listenerCount('chat-card')).toBe(0);
  });
});
