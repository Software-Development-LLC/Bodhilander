import React, { useCallback, useEffect, useState } from 'react';
import type { CrewCard, CrewCardKind, CrewCardList, CrewEditResult, CrewInterruptedRun } from '../../../shared/types';
import './Crew.css';

const KIND_TEXT: Record<CrewCardKind, string> = {
  permission: 'Permission',
  outbound: 'Send outside the circle',
  skill_change: 'Skill change',
  note_patch: 'Shared note change',
  move: 'Move home machine',
  grant: 'Repo access',
  needs_you: 'Needs you',
  build: 'Build',
  deploy: 'Deploy',
};

type ShownState = NonNullable<CrewCard['state']>;

function shownState(card: CrewCard): ShownState {
  if (card.decision !== null) return 'decided';
  return card.state && card.state !== 'decided' ? card.state : 'waiting';
}

function stateText(card: CrewCard, state: ShownState): string {
  if (state === 'decided') {
    const by = card.decidedBy ? ` by ${card.decidedBy}` : '';
    return card.decision === 'denied' ? `Denied${by}` : `Approved${by}`;
  }
  if (state === 'sending') return 'Waiting for Crew Hub…';
  if (state === 'parked') return 'Parked: waiting for a decision, and the run resumes when it comes';
  if (state === 'closed') return 'Closed: the run ended before a decision';
  return 'Waiting for a decision';
}

const STILL_WAITING: ReadonlySet<ShownState> = new Set(['sending', 'waiting', 'parked']);
const OPENABLE: ReadonlySet<ShownState> = new Set(['waiting', 'parked']);

export interface CardsInboxProps {
  load?: () => Promise<CrewCardList>;
  openCard?: (raiseId: string) => Promise<boolean>;
  pinBundle?: (hireId: string, bundleId: string) => Promise<CrewEditResult>;
  loadInterrupted?: () => Promise<CrewInterruptedRun[] | null>;
  decideInterrupted?: (jobId: string, resume: boolean) => Promise<boolean>;
  pollMs?: number;
}

/** The cards Crew raised from this machine. Cards are decided in Teams, at the Hub; this view never decides one. */
export const CardsInbox: React.FC<CardsInboxProps> = ({ load, openCard, pinBundle, loadInterrupted, decideInterrupted, pollMs = 10_000 }) => {
  const [cards, setCards] = useState<CrewCardList | undefined>(undefined);
  const [stopped, setStopped] = useState<CrewInterruptedRun[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setCards(await (load ?? window.electronAPI.crewListCards)());
      const listStopped = loadInterrupted ?? window.electronAPI?.crewListInterrupted;
      setStopped((listStopped ? await listStopped().catch(() => null) : null) ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [load, loadInterrupted]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), pollMs);
    return () => clearInterval(timer);
  }, [refresh, pollMs]);

  const open = async (raiseId: string) => {
    const opened = await (openCard ?? window.electronAPI.crewOpenCard)(raiseId).catch(() => false);
    setNote(opened ? null : 'Decide this card in Teams.');
  };

  const undo = async (c: CrewCard, bundleId: string) => {
    const result = await (pinBundle ?? window.electronAPI.crewPinSkillBundle)(c.hireId, bundleId).catch(
      (err: unknown): CrewEditResult => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    setNote(result.ok ? `${c.hireName} is back on the skills it had before this change.` : `Couldn't undo: ${result.error}`);
    if (result.ok) await refresh();
  };

  const decide = async (run: CrewInterruptedRun, resume: boolean) => {
    const done = await (decideInterrupted ?? window.electronAPI.crewDecideInterrupted)(run.jobId, resume).catch(() => false);
    if (!done) setNote('That run is no longer waiting.');
    else setNote(resume ? `${run.hireName} carries on with it.` : `${run.hireName}'s stopped run is discarded.`);
    await refresh();
  };

  let body: React.ReactNode;
  if (error) {
    body = (
      <p className="crew-cards__error" role="alert">
        Couldn't read cards: {error}
      </p>
    );
  } else if (cards === undefined) {
    body = <p>Loading…</p>;
  } else if (cards === null) {
    body = <p>Cards aren't available on this machine yet. They are in Teams.</p>;
  } else if (cards.length === 0) {
    body = <p>No cards waiting</p>;
  } else {
    const shown = cards.map((c) => ({ c, state: shownState(c) }));
    const done = (s: ShownState) => Number(!STILL_WAITING.has(s));
    shown.sort((a, b) => done(a.state) - done(b.state) || b.c.raisedAt - a.c.raisedAt);
    body = (
      <ul className="crew-cards__list">
        {shown.map(({ c, state }) => (
          <li key={c.raiseId} className={`crew-card crew-card--${state}${STILL_WAITING.has(state) ? ' crew-card--open' : ''}`}>
            <div className="crew-card__head">
              <strong>{KIND_TEXT[c.kind] ?? c.kind}</strong>
              <span className="crew-card__meta">
                {c.hireName} · {new Date(c.raisedAt).toLocaleString()}
              </span>
            </div>
            <div className="crew-card__summary">{c.summary}</div>
            <div className="crew-card__meta">{stateText(c, state)}</div>
            {OPENABLE.has(state) && (
              <button type="button" onClick={() => void open(c.raiseId)}>
                Open in Teams
              </button>
            )}
            {c.undoBundleId && (
              <button type="button" onClick={() => void undo(c, c.undoBundleId!)}>
                Undo skill change
              </button>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="crew-cards">
      <h2>Cards</h2>
      {note && <output className="crew-inbox__note">{note}</output>}
      {stopped.length > 0 && (
        <ul className="crew-cards__list">
          {stopped.map((run) => (
            <li key={run.jobId} className="crew-card crew-card--open">
              <div className="crew-card__head">
                <strong>Stopped mid-task</strong>
                <span className="crew-card__meta">
                  {run.hireName} · {new Date(run.stoppedAt).toLocaleString()}
                </span>
              </div>
              <div className="crew-card__summary">{run.text}</div>
              <div className="crew-card__meta">Crew stopped after this run had changed something. Resume it, or discard it.</div>
              <button type="button" onClick={() => void decide(run, true)}>
                Resume
              </button>
              <button type="button" onClick={() => void decide(run, false)}>
                Discard
              </button>
            </li>
          ))}
        </ul>
      )}
      {body}
    </div>
  );
};
