import React, { useState } from 'react';
import type { CrewChatCard, CrewChatCardButton } from '../../../shared/types';
import './Crew.css';

const KIND_TEXT: Record<string, string> = {
  link: 'Link a machine',
  permission: 'Permission',
  outbound: 'Send outside the circle',
  skill_change: 'Skill change',
  note_patch: 'Shared note change',
  move: 'Move home machine',
  retry: 'Retry',
  grant: 'Repo access',
  needs_you: 'Needs you',
  build: 'Build',
  deploy: 'Deploy',
};

export const cardKindText = (kind: string): string => KIND_TEXT[kind] ?? kind;

export interface CardAnswering {
  busy: boolean;
  /** The Hub took an answer; the card stays unanswerable until its next render arrives. */
  answered: boolean;
  error: string | null;
  disabled?: boolean;
  onAnswer(button: CrewChatCardButton, text?: string): void;
}

export interface CrewCardViewProps {
  card: CrewChatCard;
  /** Absent: the card is shown as a record, without its buttons. */
  answering?: CardAnswering;
  /** A record of a card that is still open says where to answer it. */
  openHint?: string;
}

/** One card in the Hub's own words: its lines, its state, and while open the answers Teams offers. */
export const CrewCardView: React.FC<CrewCardViewProps> = ({ card, answering, openHint }) => {
  const [replying, setReplying] = useState<CrewChatCardButton | null>(null);
  const [words, setWords] = useState('');
  const locked = !answering || answering.busy || answering.answered || !!answering.disabled;
  const tap = (button: CrewChatCardButton) => {
    if (button.choice === 'reply') return setReplying(button);
    answering?.onAnswer(button);
  };
  const sendReply = () => {
    if (!replying || words.trim() === '') return;
    answering?.onAnswer(replying, words.trim());
  };
  const state = card.open ? 'open' : 'closed';
  return (
    <div className={`crew-card crew-card--${state}${card.tainted ? ' crew-card--tainted' : ''}`} aria-label={`${cardKindText(card.kind)} card`}>
      <div className="crew-card__head">
        <strong>{cardKindText(card.kind)}</strong>
        {card.tainted && <span className="crew-card__taint">From untrusted content</span>}
        <span className="crew-card__meta">{new Date(card.raisedAt).toLocaleString()}</span>
      </div>
      <p className="crew-card__summary">{card.lines.join('\n')}</p>
      {card.status && <div className="crew-card__meta">{card.status}</div>}
      {card.open && !answering && openHint && <div className="crew-card__meta">{openHint}</div>}
      {card.open && answering && (
        <>
          <div className="crew-card__buttons">
            {card.buttons.map((b) => (
              <button key={`${b.decision}:${b.choice ?? ''}`} type="button" disabled={locked} onClick={() => tap(b)}>
                {b.title}
              </button>
            ))}
          </div>
          {replying && !answering.answered && (
            <div className="crew-card__reply">
              <textarea aria-label="Reply text" rows={2} value={words} onChange={(e) => setWords(e.target.value)} />
              <button type="button" disabled={locked || words.trim() === ''} onClick={sendReply}>
                Send reply
              </button>
              <button type="button" disabled={answering.busy} onClick={() => setReplying(null)}>
                Cancel
              </button>
            </div>
          )}
          {answering.answered && <div className="crew-card__meta">Answered. Waiting for Crew Hub…</div>}
          {answering.error && (
            <div className="crew-detail__error" role="alert">
              {answering.error}
            </div>
          )}
        </>
      )}
    </div>
  );
};
