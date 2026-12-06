import { describe, expect, test } from 'bun:test';
import type { CrewChatCard, CrewChatMessage } from '../../../shared/types';
import { EMPTY_HISTORY, oldestId, upsertCard, upsertMessage, withEarlier, withNewest, type ChatEntry } from '../crewChat';

const msg = (n: number, over: Partial<CrewChatMessage> = {}): CrewChatMessage => ({ id: `m${n}`, from: 'hire', text: `t${n}`, at: n, ...over });
const card = (n: number, over: Partial<CrewChatCard> = {}): CrewChatCard => ({ cardId: `c${n}`, kind: 'needs_you', open: true, lines: [`l${n}`], status: '', tainted: false, buttons: [], raisedAt: n, ...over });
const page = (messages: CrewChatMessage[], more = false, cards: CrewChatCard[] = []) => ({ messages, cards, more });
const ids = (entries: ChatEntry[]) => entries.map((e) => e.id);

describe('the chat history', () => {
  test('the Hub echo of a send replaces the local copy under the same id', () => {
    const local: ChatEntry = { ...msg(5, { id: 'mine', from: 'owner' }), local: { state: 'sending' } };
    const entries = upsertMessage([msg(1), local], { ...msg(4, { id: 'mine', from: 'owner' }) });
    expect(entries).toEqual([msg(1), msg(4, { id: 'mine', from: 'owner' })]);
  });

  test('messages and cards stay in time order however they arrive', () => {
    expect(ids(upsertMessage(upsertMessage([], msg(3)), msg(1)))).toEqual(['m1', 'm3']);
    expect(upsertCard(upsertCard([card(3)], card(1)), card(3, { open: false })).map((c) => [c.cardId, c.open])).toEqual([['c1', true], ['c3', false]]);
  });

  test('Load earlier adds older messages and takes more from the older page', () => {
    const now = { entries: [msg(5), msg(6)], cards: [], more: true };
    const next = withEarlier(now, page([msg(3), msg(4)], false, [card(2)]));
    expect(ids(next.entries)).toEqual(['m3', 'm4', 'm5', 'm6']);
    expect(next.cards).toHaveLength(1);
    expect(next.more).toBe(false);
    expect(oldestId(next.entries)).toBe('m3');
  });

  test('the newest page after a reconnect that overlaps merges, keeping what Load earlier read', () => {
    const held = { entries: [msg(1), msg(2), msg(3)], cards: [card(1)], more: false };
    const next = withNewest(held, page([msg(3), msg(4)], true, [card(1, { open: false, status: 'Done' })]));
    expect(ids(next.entries)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(next.cards[0].open).toBe(false);
    expect(next.more).toBe(false);
  });

  test('a newest page with a gap behind it starts the history again, keeping unsent messages', () => {
    const failed: ChatEntry = { ...msg(2, { id: 'mine', from: 'owner' }), local: { state: 'failed', error: 'x', retry: true } };
    const held = { entries: [msg(1), failed], cards: [card(1)], more: false };
    const next = withNewest(held, page([msg(8), msg(9)], true));
    expect(ids(next.entries)).toEqual(['mine', 'm8', 'm9']);
    expect(next.cards).toEqual([]);
    expect(next.more).toBe(true);
  });

  test('the first read takes the page as it is', () => {
    const next = withNewest(EMPTY_HISTORY, page([msg(1)], true));
    expect(next).toEqual({ entries: [msg(1)], cards: [], more: true });
  });

  test('Load earlier never reads before a message the Hub has not sent', () => {
    expect(oldestId([{ ...msg(0, { id: 'mine' }), local: { state: 'sending' } }, msg(1)])).toBe('m1');
    expect(oldestId([])).toBeUndefined();
  });
});
