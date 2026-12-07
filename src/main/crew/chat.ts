/**
 * The owner's chat with a hire, read and sent live through the Hub. Nothing
 * here is stored: the Hub's history is the record, and an open chat re-reads
 * it after every reconnect.
 */
import type { EventEmitter } from 'events';
import type { CrewCardAnswerInput, CrewChatEvent, CrewChatPage, CrewChatResult } from '../../shared/types';
import type { ChatReadAnswer, HubStatus, LiveAnswer } from './hub-client';
import { CARD_DECISIONS, MAX_TEXT, NEEDS_YOU_CHOICES, type CardAnswerFrame, type ChatCardFrame, type ChatMessageFrame } from './protocol';
import { isUuidV4 } from './protocol-parse';

export const MAX_ANSWER_TEXT = 4000;

export interface ChatPort {
  chatRead(hireId: string, before?: string): Promise<ChatReadAnswer>;
  chatSend(id: string, hireId: string, text: string): Promise<LiveAnswer>;
  cardAnswer(answer: Omit<CardAnswerFrame, 'type'>): Promise<LiveAnswer>;
}

/** The part of the Hub client an open chat listens to. */
export type ChatSource = Pick<EventEmitter, 'on' | 'off'> & { chatReady(): boolean };

const UNAVAILABLE = 'Chat needs Crew online, with a Crew Hub that has chat.';
const NO_ANSWER = "Crew Hub didn't answer.";

const CHAT_REFUSALS: Record<string, string> = {
  unknown: "Crew Hub doesn't know this hire as yours.",
  closed: 'This hire has been let go.',
  'rate-limited': 'Too many at once. Try again shortly.',
  'id-in-use': 'That id is already in use here. Send it again as a new message.',
};

const CARD_REFUSALS: Record<string, string> = {
  closed: 'This card was already answered.',
  unknown: 'This card is gone, or is not yours to answer.',
  malformed: "Crew Hub couldn't read this answer.",
  'id-in-use': 'That answer id is already in use here. Answer the card again.',
};

const REPLY_NEEDS_WORDS = 'Reply needs words.';

const refusedText = (texts: Record<string, string>, reason: string, why?: string): string => {
  if (why) return why;
  return texts[reason] ?? `Crew Hub refused it (${reason}).`;
};

export function chatPageFrom(answer: ChatReadAnswer): CrewChatPage {
  switch (answer.state) {
    case 'page':
      return { ok: true, messages: answer.frame.messages, cards: answer.frame.cards, more: answer.frame.more };
    case 'unavailable':
      return { ok: false, unavailable: true, error: UNAVAILABLE };
    case 'no-answer':
      return { ok: false, unavailable: false, error: NO_ANSWER };
    default:
      return { ok: false, unavailable: false, error: refusedText(CHAT_REFUSALS, answer.reason, answer.why) };
  }
}

/** Nothing sent, nothing answered, or a rate limit: the same id may go again. Any other refusal is final. */
function resultFrom(answer: LiveAnswer, texts: Record<string, string>): CrewChatResult {
  switch (answer.state) {
    case 'ack':
      return { ok: true };
    case 'unavailable':
      return { ok: false, retry: true, error: UNAVAILABLE };
    case 'no-answer':
      return { ok: false, retry: true, error: NO_ANSWER };
    default:
      return { ok: false, retry: answer.reason === 'rate-limited', error: refusedText(texts, answer.reason, answer.why) };
  }
}

export const chatResultFrom = (answer: LiveAnswer): CrewChatResult => resultFrom(answer, CHAT_REFUSALS);
export const cardResultFrom = (answer: LiveAnswer): CrewChatResult => resultFrom(answer, CARD_REFUSALS);

const isIn = (set: readonly string[], v: unknown): boolean => typeof v === 'string' && set.includes(v);
const isWellFormed = (v: string): boolean => !v.includes('\0') && v.isWellFormed();

/** The renderer's card answer as a frame body, or why it is not one. */
export function cardAnswerOf(input: unknown): Omit<CardAnswerFrame, 'type'> | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'The answer sent nothing.';
  const { id, cardId, decision, choice, text } = input as Partial<CrewCardAnswerInput>;
  if (!isUuidV4(id) || !isUuidV4(cardId)) return 'That card is not one Crew Hub sent.';
  if (!isIn(CARD_DECISIONS, decision)) return 'Choose one of the card’s answers.';
  if (choice !== undefined && !isIn(NEEDS_YOU_CHOICES, choice)) return 'Choose one of the card’s answers.';
  if (text !== undefined && (typeof text !== 'string' || text.length > MAX_ANSWER_TEXT || !isWellFormed(text))) return `A reply is up to ${MAX_ANSWER_TEXT} characters.`;
  const words = text?.trim() ?? '';
  if (choice === 'reply' && words === '') return REPLY_NEEDS_WORDS;
  return {
    id,
    cardId,
    decision: decision as CardAnswerFrame['decision'],
    ...(choice === undefined ? {} : { choice }),
    ...(choice === 'reply' ? { text: words } : {}),
  };
}

const refuse = (error: string, retry = false) => ({ ok: false as const, retry, error });

export function registerCrewChatIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  port: () => ChatPort | null,
  known: (hireId: unknown) => hireId is string,
): void {
  handle('crew:chatRead', async (hireId, before): Promise<CrewChatPage> => {
    if (!known(hireId)) return { ok: false, unavailable: false, error: 'This hire has not synced to this machine yet.' };
    if (before !== undefined && before !== null && !isUuidV4(before)) return { ok: false, unavailable: false, error: 'That is not a message Crew Hub sent.' };
    const hub = port();
    if (!hub) return { ok: false, unavailable: true, error: UNAVAILABLE };
    return chatPageFrom(await hub.chatRead(hireId, before ?? undefined));
  });

  handle('crew:chatSend', async (id, hireId, text): Promise<CrewChatResult> => {
    if (!known(hireId)) return refuse('This hire has not synced to this machine yet.');
    if (!isUuidV4(id)) return refuse('That message has no id.');
    if (typeof text !== 'string' || text.trim() === '') return refuse('Write something to send.');
    if (text.length > MAX_TEXT) return refuse(`A message is up to ${MAX_TEXT.toLocaleString('en-US')} characters.`);
    const hub = port();
    if (!hub) return refuse(UNAVAILABLE, true);
    return chatResultFrom(await hub.chatSend(id, hireId, text));
  });

  handle('crew:cardAnswer', async (input): Promise<CrewChatResult> => {
    const answer = cardAnswerOf(input);
    if (typeof answer === 'string') return refuse(answer);
    const hub = port();
    if (!hub) return refuse(UNAVAILABLE, true);
    return cardResultFrom(await hub.cardAnswer(answer));
  });
}

/** Forward the Hub's live chat pushes, and tell open chats to re-read on every welcome and every drop. */
export function watchChat(hub: ChatSource, emit: (event: CrewChatEvent) => void): () => void {
  const onMessage = (frame: ChatMessageFrame) => emit({ type: 'message', hireId: frame.hireId, message: frame.message });
  const onCard = (frame: ChatCardFrame) => emit({ type: 'card', hireId: frame.hireId, card: frame.card });
  const onWelcome = () => emit({ type: 'resync', available: hub.chatReady() });
  const onStatus = (status: HubStatus) => {
    if (status !== 'online') emit({ type: 'resync', available: false });
  };
  hub.on('chat-message', onMessage);
  hub.on('chat-card', onCard);
  hub.on('welcome', onWelcome);
  hub.on('status', onStatus);
  return () => {
    hub.off('chat-message', onMessage);
    hub.off('chat-card', onCard);
    hub.off('welcome', onWelcome);
    hub.off('status', onStatus);
  };
}
