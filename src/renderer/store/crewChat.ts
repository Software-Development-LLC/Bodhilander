import type { CrewChatCard, CrewChatMessage } from '../../shared/types';

/** A message as the chat holds it. `local` is set only on a send the Hub has not echoed back yet. */
export type ChatEntry = CrewChatMessage & { local?: { state: 'sending' | 'failed'; error?: string; retry?: boolean } };

export interface ChatHistory {
  entries: ChatEntry[];
  cards: CrewChatCard[];
  more: boolean;
}

export const EMPTY_HISTORY: ChatHistory = { entries: [], cards: [], more: false };

const byTime = (a: { at: number; id: string }, b: { at: number; id: string }) => a.at - b.at || a.id.localeCompare(b.id);

/** The Hub's copy of a message replaces the local one with the same id. */
export function upsertMessage(entries: ChatEntry[], message: ChatEntry): ChatEntry[] {
  return [...entries.filter((e) => e.id !== message.id), message].sort(byTime);
}

export function upsertCard(cards: CrewChatCard[], card: CrewChatCard): CrewChatCard[] {
  return [...cards.filter((c) => c.cardId !== card.cardId), card].sort((a, b) => a.raisedAt - b.raisedAt);
}

/** Older messages, as Load earlier read them; `more` then speaks for the oldest page. */
export function withEarlier(history: ChatHistory, page: { messages: CrewChatMessage[]; cards: CrewChatCard[]; more: boolean }): ChatHistory {
  let entries = history.entries;
  for (const m of page.messages) if (!entries.some((e) => e.id === m.id)) entries = upsertMessage(entries, m);
  let cards = history.cards;
  for (const c of page.cards) cards = upsertCard(cards, c);
  return { entries, cards, more: page.more };
}

/**
 * The newest page merged into what the chat holds. A page that shares no message with it
 * leaves a gap behind, so the held history is dropped and the page starts it again; sends
 * the Hub has not echoed are kept either way.
 */
export function withNewest(history: ChatHistory, page: { messages: CrewChatMessage[]; cards: CrewChatCard[]; more: boolean }): ChatHistory {
  const held = history.entries.filter((e) => !e.local);
  const overlaps = held.length === 0 || !page.more || page.messages.some((m) => held.some((e) => e.id === m.id));
  const kept = overlaps ? history.entries : history.entries.filter((e) => e.local);
  let entries = kept;
  for (const m of page.messages) entries = upsertMessage(entries, m);
  let cards = overlaps ? history.cards : [];
  for (const c of page.cards) cards = upsertCard(cards, c);
  return { entries, cards, more: page.more && overlaps && held.length > 0 ? history.more : page.more };
}

/** The id Load earlier reads before: the oldest message the Hub sent. */
export const oldestId = (entries: ChatEntry[]): string | undefined => entries.find((e) => !e.local)?.id;
