import React, { useEffect, useState } from 'react';
import type { CrewEditResult, CrewHireSummary, CrewLinkView, CrewStatus } from '../../../shared/types';
import { activityText, availabilityText } from '../../store/crew';
import './Crew.css';

interface CrewLinkProps {
  beginLink: () => Promise<CrewLinkView>;
  confirmLinkOwner: (isMe: boolean) => Promise<boolean>;
}

const CrewLink: React.FC<CrewLinkProps> = ({ beginLink, confirmLinkOwner }) => {
  const [view, setView] = useState<CrewLinkView | null>(null);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    try {
      setView(await beginLink());
    } catch (err) {
      setView({ step: 'stopped', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const answer = async (isMe: boolean) => {
    setBusy(true);
    try {
      await confirmLinkOwner(isMe);
      setView(null);
    } finally {
      setBusy(false);
    }
  };

  if (view?.step === 'show-codes') {
    return (
      <div className="crew-link">
        <p>Sign in on the page that opened, and check it shows {view.name} with this code:</p>
        <code className="crew-link__code">{view.confirmCode}</code>
      </div>
    );
  }
  if (view?.step === 'confirm-owner') {
    return (
      <div className="crew-link">
        <p>
          This machine is linked to {view.ownerName} ({view.ownerUpn}).
        </p>
        <div className="crew-link__actions">
          <button type="button" disabled={busy} onClick={() => void answer(true)}>
            That's me
          </button>
          <button type="button" disabled={busy} onClick={() => void answer(false)}>
            Not me
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="crew-link">
      <button type="button" disabled={busy} onClick={() => void start()}>
        Link this machine
      </button>
      {view?.step === 'stopped' && <p className="crew-link__stopped">{view.message}</p>}
    </div>
  );
};

export interface CrewPanelProps extends CrewLinkProps {
  status: CrewStatus | null;
  hires: CrewHireSummary[] | null;
  error: string | null;
  selectedHireId: string | null;
  onSelectHire: (hireId: string) => void;
  onOpenCards: () => void;
  onOpenPeople?: () => void;
  onHire?: () => void;
  unlink?: () => Promise<CrewEditResult>;
  removedHires?: RemovedHiresStore;
}

/** Former hires the owner removed from the sidebar, kept in local preferences (not on the Hub, which cannot forget one) and carried in transfer bundles. */
export interface RemovedHiresStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

export const REMOVED_HIRES_PREF = 'crewRemovedHires';

export function parseRemovedHires(raw: string | null): string[] {
  try {
    const ids: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

const LINKABLE = new Set(['unlinked', 'link-again']);

const CrewUnlink: React.FC<{ unlink: () => Promise<CrewEditResult> }> = ({ unlink }) => {
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const go = async () => {
    setConfirming(false);
    try {
      const r = await unlink();
      setMessage(r.ok ? 'Unlinking this machine. Its hires wait for a new home.' : r.error);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="crew-link">
      {confirming ? (
        <>
          <button type="button" className="crew-detail__danger" onClick={() => void go()}>
            Unlink this machine
          </button>
          <button type="button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" onClick={() => setConfirming(true)}>
          Unlink…
        </button>
      )}
      {message && <p className="crew-link__stopped">{message}</p>}
    </div>
  );
};

/** Each lead followed by its reports, depth first; a hire whose lead is not listed starts a tree of its own. */
export function teamOrder(hires: CrewHireSummary[]): { hire: CrewHireSummary; depth: number }[] {
  const listed = new Set(hires.map((h) => h.hireId));
  const out: { hire: CrewHireSummary; depth: number }[] = [];
  const placed = new Set<string>();
  const visit = (hire: CrewHireSummary, depth: number) => {
    if (placed.has(hire.hireId)) return;
    placed.add(hire.hireId);
    out.push({ hire, depth });
    for (const report of hires.filter((h) => h.leadHireId === hire.hireId)) visit(report, depth + 1);
  };
  for (const root of hires.filter((h) => !h.leadHireId || !listed.has(h.leadHireId))) visit(root, 0);
  for (const left of hires) visit(left, 0);
  return out;
}

const FormerHire: React.FC<{ hire: CrewHireSummary; selectedHireId: string | null; onSelectHire(hireId: string): void; onRemove(): void }> = ({ hire, selectedHireId, onSelectHire, onRemove }) => {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <HireButton hire={hire} selectedHireId={selectedHireId} onSelectHire={onSelectHire} />
      <div className="crew-link crew-link__actions">
        {confirming ? (
          <>
            <button
              type="button"
              className="crew-detail__danger"
              onClick={() => {
                setConfirming(false);
                onRemove();
              }}
            >
              Remove {hire.name}
            </button>
            <button type="button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" aria-label={`Remove ${hire.name}…`} onClick={() => setConfirming(true)}>
            Remove…
          </button>
        )}
      </div>
    </>
  );
};

/** The sidebar's Crew section: whether Crew can be reached, and each hire with its state. */
const HireButton: React.FC<{ hire: CrewHireSummary; selectedHireId: string | null; onSelectHire(hireId: string): void }> = ({ hire: h, selectedHireId, onSelectHire }) => (
  <button
    type="button"
    className={`crew-hire crew-hire--${h.activity}${h.hireId === selectedHireId ? ' crew-hire--selected' : ''}`}
    aria-current={h.hireId === selectedHireId ? 'true' : undefined}
    onClick={() => onSelectHire(h.hireId)}
  >
    <span className="crew-hire__name">{h.name}</span>
    <span className="crew-hire__state">{activityText(h)}</span>
  </button>
);

export const CrewPanel: React.FC<CrewPanelProps> = ({ status, hires, error, selectedHireId, onSelectHire, onOpenCards, onOpenPeople, onHire, beginLink, confirmLinkOwner, unlink, removedHires }) => {
  const [removed, setRemoved] = useState<string[]>([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    removedHires?.read().then(
      (raw) => {
        if (!live) return;
        setRemoved((now) => [...new Set([...parseRemovedHires(raw), ...now])]);
        setLoaded(true);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [removedHires]);
  const saveRemoved = (next: string[]) => {
    setRemoved(next);
    removedHires?.write(JSON.stringify(next)).catch(() => {});
  };

  const notice = status ? availabilityText(status.availability) : null;
  const online = status?.availability === 'online';
  const team = (hires ?? []).filter((h) => h.activity !== 'let-go');
  const letGo = (hires ?? []).filter((h) => h.activity === 'let-go');
  const gone = letGo.filter((h) => !removed.includes(h.hireId));
  const hidden = letGo.filter((h) => removed.includes(h.hireId));

  return (
    <section className="crew-panel" aria-labelledby="crew-panel-title">
      <div className="crew-panel__header">
        <h3 id="crew-panel-title">Crew</h3>
        {online && onHire && (
          <button type="button" className="crew-panel__cards" onClick={onHire}>
            Hire
          </button>
        )}
        {online && status?.directory && onOpenPeople && (
          <button type="button" className="crew-panel__cards" onClick={onOpenPeople}>
            People
          </button>
        )}
        <button type="button" className="crew-panel__cards" onClick={onOpenCards}>
          Cards
        </button>
      </div>
      {error && (
        <p className="crew-panel__error" role="alert">
          Couldn't read Crew: {error}
        </p>
      )}
      {notice && (
        <output className="crew-panel__notice">
          {notice}
        </output>
      )}
      {status && LINKABLE.has(status.availability) && <CrewLink beginLink={beginLink} confirmLinkOwner={confirmLinkOwner} />}
      {online && unlink && <CrewUnlink unlink={unlink} />}
      {team.length > 0 && (
        <ul className="crew-panel__hires">
          {teamOrder(team).map(({ hire: h, depth }) => (
            <li key={h.hireId} className={depth > 0 ? `crew-team--depth-${Math.min(depth, 2)}` : undefined}>
              <HireButton hire={h} selectedHireId={selectedHireId} onSelectHire={onSelectHire} />
            </li>
          ))}
        </ul>
      )}
      {online && hires && team.length === 0 && <p className="crew-panel__empty">No hires yet</p>}
      {letGo.length > 0 && <p className="crew-panel__empty">Former hires</p>}
      {gone.length > 0 && (
        <ul className="crew-panel__hires">
          {gone.map((h) => (
            <li key={h.hireId}>
              {removedHires && loaded ? (
                <FormerHire hire={h} selectedHireId={selectedHireId} onSelectHire={onSelectHire} onRemove={() => saveRemoved([...removed, h.hireId])} />
              ) : (
                <HireButton hire={h} selectedHireId={selectedHireId} onSelectHire={onSelectHire} />
              )}
            </li>
          ))}
        </ul>
      )}
      {hidden.length > 0 && (
        <div className="crew-link">
          <button type="button" onClick={() => setShowRemoved(!showRemoved)}>
            {showRemoved ? 'Hide removed' : `Show removed (${hidden.length})`}
          </button>
        </div>
      )}
      {showRemoved && hidden.length > 0 && (
        <ul className="crew-panel__hires">
          {hidden.map((h) => (
            <li key={h.hireId}>
              <HireButton hire={h} selectedHireId={selectedHireId} onSelectHire={onSelectHire} />
              <div className="crew-link">
                <button type="button" aria-label={`Restore ${h.name}`} onClick={() => saveRemoved(removed.filter((id) => id !== h.hireId))}>
                  Restore
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
