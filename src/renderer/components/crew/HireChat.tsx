import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CrewCardAnswerInput, CrewChatCard, CrewChatCardButton, CrewChatEvent, CrewChatPage, CrewChatResult } from '../../../shared/types';
import { EMPTY_HISTORY, oldestId, upsertCard, upsertMessage, withEarlier, withNewest, type ChatEntry, type ChatHistory } from '../../store/crewChat';
import { cardKindText, CrewCardView, type CardAnswering } from './CrewCardView';
import './Crew.css';

export interface CrewChatApi {
  available(): Promise<boolean>;
  read(hireId: string, before?: string): Promise<CrewChatPage>;
  send(id: string, hireId: string, text: string): Promise<CrewChatResult>;
  answer(input: CrewCardAnswerInput): Promise<CrewChatResult>;
  onEvent(fn: (event: CrewChatEvent) => void): () => void;
  newId(): string;
}

export const windowChatApi = (): CrewChatApi => ({
  available: () => window.electronAPI.crewGetStatus().then((s) => s.chat === true),
  read: (hireId, before) => window.electronAPI.crewChatRead(hireId, before),
  send: (id, hireId, text) => window.electronAPI.crewChatSend(id, hireId, text),
  answer: (input) => window.electronAPI.crewCardAnswer(input),
  onEvent: (fn) => window.electronAPI.onCrewChatEvent(fn),
  newId: () => crypto.randomUUID(),
});

/** `sent` is the answer the id was sent with; the id is reused only to resend that same answer. */
type Answering = { id: string; sent: string; busy: boolean; answered: boolean; error: string | null };

/** A card the newest page shows is unlocked again, unless an answer to it is still in flight. */
const settledBy = (answering: Record<string, Answering>, cards: CrewChatCard[]): Record<string, Answering> => {
  const next = { ...answering };
  for (const card of cards) if (!card.open || !next[card.cardId]?.busy) delete next[card.cardId];
  return next;
};

type Row = { key: string; at: number } & ({ entry: ChatEntry } | { card: CrewChatCard });

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const MessageView: React.FC<{ entry: ChatEntry; hireName: string; onRetry(): void; onRemove(): void }> = ({ entry, hireName, onRetry, onRemove }) => {
  const mine = entry.from === 'owner';
  let who = hireName;
  if (mine) who = entry.via === 'teams' ? 'You, in Teams' : 'You';
  const classes = ['crew-chat__msg', mine ? 'crew-chat__msg--owner' : 'crew-chat__msg--hire'];
  if (entry.local) classes.push(`crew-chat__msg--${entry.local.state}`);
  return (
    <div className={classes.join(' ')}>
      <div className="crew-chat__who">
        {who} · {new Date(entry.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
      </div>
      <div className="crew-chat__text">{entry.text}</div>
      {entry.local?.state === 'sending' && <div className="crew-chat__status">Sending…</div>}
      {entry.local?.state === 'failed' && (
        <div className="crew-chat__status" role="alert">
          Not sent: {entry.local.error}{' '}
          {entry.local.retry ? (
            <button type="button" onClick={onRetry}>
              Retry
            </button>
          ) : (
            <button type="button" onClick={onRemove}>
              Remove
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export interface HireChatProps {
  hireId: string;
  hireName: string;
  api: CrewChatApi;
  now?: () => number;
}

/** The owner's conversation with one hire, live from the Hub and the same conversation Teams shows. Nothing is kept here. */
export const HireChat: React.FC<HireChatProps> = ({ hireId, hireName, api, now = Date.now }) => {
  const [history, setHistory] = useState<ChatHistory>(EMPTY_HISTORY);
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [available, setAvailable] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [draft, setDraft] = useState('');
  const [answering, setAnswering] = useState<Record<string, Answering>>({});
  const listRef = useRef<HTMLDivElement | null>(null);
  /** Bumped when the chat opens and closes, so an answer for an earlier hire or mount is dropped. */
  const generation = useRef(0);
  /** Bumped by every newest read, so only the latest one started may land. */
  const newestRead = useRef(0);

  const readNewest = useCallback(async () => {
    const gen = generation.current;
    const seq = ++newestRead.current;
    const current = () => generation.current === gen && newestRead.current === seq;
    try {
      const page = await api.read(hireId);
      if (!current()) return;
      if (page.ok) {
        setHistory((h) => withNewest(h, page));
        setAnswering((a) => settledBy(a, page.cards));
        setReadError(null);
        setAvailable(true);
      } else if (page.unavailable) {
        setAvailable(false);
      } else {
        setReadError(page.error);
      }
    } catch (err) {
      if (current()) setReadError(errorText(err));
    } finally {
      if (current()) setLoaded(true);
    }
  }, [api, hireId]);

  useEffect(() => {
    generation.current += 1;
    setHistory(EMPTY_HISTORY);
    setLoaded(false);
    setLoadingEarlier(false);
    setReadError(null);
    setAnswering({});
    void readNewest();
    const off = api.onEvent((event) => {
      if (event.type === 'resync') {
        setAvailable(event.available);
        if (event.available) void readNewest();
        return;
      }
      if (event.hireId !== hireId) return;
      if (event.type === 'message') setHistory((h) => ({ ...h, entries: upsertMessage(h.entries, event.message) }));
      else setHistory((h) => ({ ...h, cards: upsertCard(h.cards, event.card) }));
    });
    return () => {
      generation.current += 1;
      off();
    };
  }, [api, hireId, readNewest]);

  const newest = history.entries.at(-1)?.id;
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [newest]);

  const loadEarlier = async () => {
    const gen = generation.current;
    const basis = newestRead.current;
    setLoadingEarlier(true);
    try {
      const page = await api.read(hireId, oldestId(history.entries));
      if (generation.current !== gen || newestRead.current !== basis) return;
      if (page.ok) setHistory((h) => withEarlier(h, page));
      else setReadError(page.error);
    } catch (err) {
      if (generation.current === gen) setReadError(errorText(err));
    } finally {
      if (generation.current === gen) setLoadingEarlier(false);
    }
  };

  const setLocal = (id: string, local: ChatEntry['local'] | null) =>
    setHistory((h) => ({
      ...h,
      entries: h.entries.map((e) => (e.id === id && e.local ? { ...e, local: local ?? undefined } : e)),
    }));

  const deliver = async (id: string, text: string) => {
    const gen = generation.current;
    setLocal(id, { state: 'sending' });
    let result: CrewChatResult;
    try {
      result = await api.send(id, hireId, text);
    } catch (err) {
      result = { ok: false, retry: true, error: errorText(err) };
    }
    if (generation.current !== gen) return;
    setLocal(id, result.ok ? null : { state: 'failed', error: result.error, retry: result.retry });
  };

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    const id = api.newId();
    setHistory((h) => ({ ...h, entries: upsertMessage(h.entries, { id, from: 'owner', text, at: now(), via: 'bodhilander', local: { state: 'sending' } }) }));
    setDraft('');
    void deliver(id, text);
  };

  const remove = (id: string) => setHistory((h) => ({ ...h, entries: h.entries.filter((e) => e.id !== id || !e.local) }));

  const answer = async (card: CrewChatCard, button: CrewChatCardButton, text?: string) => {
    const gen = generation.current;
    const sent = JSON.stringify([button.decision, button.choice ?? null, text ?? null]);
    const held = answering[card.cardId];
    const id = held?.sent === sent ? held.id : api.newId();
    const set = (next: Omit<Answering, 'id' | 'sent'>) => setAnswering((a) => ({ ...a, [card.cardId]: { id, sent, ...next } }));
    set({ busy: true, answered: false, error: null });
    let result: CrewChatResult;
    try {
      result = await api.answer({ id, cardId: card.cardId, decision: button.decision, ...(button.choice ? { choice: button.choice } : {}), ...(text ? { text } : {}) });
    } catch (err) {
      result = { ok: false, retry: true, error: errorText(err) };
    }
    if (generation.current !== gen) return;
    if (result.ok) set({ busy: false, answered: true, error: null });
    else set({ busy: false, answered: !result.retry, error: result.error });
  };

  const answeringFor = (card: CrewChatCard): CardAnswering => {
    const a = answering[card.cardId];
    return {
      busy: a?.busy ?? false,
      answered: a?.answered ?? false,
      error: a?.error ?? null,
      disabled: !available,
      onAnswer: (button, text) => void answer(card, button, text),
    };
  };

  const waiting = history.cards.filter((c) => c.open);
  const rows: Row[] = [
    ...history.entries.map((entry) => ({ key: `m:${entry.id}`, at: entry.at, entry })),
    ...history.cards.map((card) => ({ key: `c:${card.cardId}`, at: card.raisedAt, card })),
  ].sort((a, b) => a.at - b.at);

  return (
    <div className="crew-chat">
      {!available && <output className="crew-chat__notice">Crew is offline. Chat comes back when it reconnects.</output>}
      {waiting.length > 0 && (
        <section className="crew-chat__waiting" aria-label="Waiting on you">
          <h3>Waiting on you</h3>
          {waiting.map((card) => (
            <CrewCardView key={card.cardId} card={card} answering={answeringFor(card)} />
          ))}
        </section>
      )}
      <div className="crew-chat__list" ref={listRef} aria-label={`Chat with ${hireName}`}>
        {history.more && (
          <button type="button" className="crew-chat__earlier" disabled={loadingEarlier || !available} onClick={() => void loadEarlier()}>
            {loadingEarlier ? 'Loading…' : 'Load earlier'}
          </button>
        )}
        {!loaded && <p className="crew-detail__hint">Loading…</p>}
        {loaded && rows.length === 0 && !readError && <p className="crew-detail__hint">No messages yet. Say hello to {hireName}.</p>}
        {rows.map((row) => {
          if ('card' in row && row.card.open) {
            return (
              <p key={row.key} className="crew-chat__pointer">
                {cardKindText(row.card.kind)} card: waiting on you, above.
              </p>
            );
          }
          if ('card' in row) return <CrewCardView key={row.key} card={row.card} />;
          const { entry } = row;
          return <MessageView key={row.key} entry={entry} hireName={hireName} onRetry={() => void deliver(entry.id, entry.text)} onRemove={() => remove(entry.id)} />;
        })}
        {readError && (
          <p className="crew-detail__error" role="alert">
            Couldn't read the chat: {readError}
          </p>
        )}
      </div>
      <div className="crew-chat__composer">
        <textarea
          aria-label={`Message ${hireName}`}
          rows={2}
          value={draft}
          disabled={!available}
          placeholder={available ? `Message ${hireName}` : 'Chat is offline'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button type="button" disabled={!available || draft.trim() === ''} onClick={send}>
          Send
        </button>
      </div>
    </div>
  );
};
