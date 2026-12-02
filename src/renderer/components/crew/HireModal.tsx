import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CrewHireAccount, CrewHireInput, CrewHireRepos, CrewHireResult, CrewRole } from '../../../shared/types';
import { WindowsSignIn, type WindowsSignInProps } from './settings/WindowsSignIn';
import './Crew.css';

export interface HireModalApi {
  listRoles(): Promise<CrewRole[]>;
  hireAccounts(): Promise<CrewHireAccount[]>;
  hireRepos(): Promise<CrewHireRepos>;
  createHire(input: CrewHireInput): Promise<CrewHireResult>;
}

const windowApi = (): HireModalApi => ({
  listRoles: () => window.electronAPI.crewListRoles(),
  hireAccounts: () => window.electronAPI.crewHireAccounts(),
  hireRepos: () => window.electronAPI.crewHireRepos(),
  createHire: (input) => window.electronAPI.crewCreateHire(input),
});

export const MAX_PICKED_REPOS = 50;
export const REPOS_HINT = 'Optional. Limits which GitHub repos this hire can see.';
export const WINDOWS_SIGN_IN_WHY = 'On Windows, Crew runs Claude in its own workspace, which needs its own sign-in for this account.';

export const parseRepos = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((r) => r.trim())
    .filter((r) => r !== '');

const needsNote = (account: CrewHireAccount): string =>
  account.needs === 'crew-token' ? `Set up Crew sign-in for ${account.label} first.` : `Sign in to ${account.label} on this machine first.`;

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

interface RepoPickerProps {
  repos: string[];
  picked: string[];
  onChange: (picked: string[]) => void;
}

const RepoPicker: React.FC<RepoPickerProps> = ({ repos, picked, onChange }) => {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const shown = needle ? repos.filter((r) => r.toLowerCase().includes(needle)) : repos;
  const full = picked.length >= MAX_PICKED_REPOS;
  const toggle = (repo: string) => onChange(picked.includes(repo) ? picked.filter((r) => r !== repo) : [...picked, repo]);
  return (
    <>
      <input id="crew-hire-repos" type="search" value={filter} placeholder={picked.length ? `${picked.length} picked. Type to filter` : 'Type to filter'} onChange={(e) => setFilter(e.target.value)} />
      <ul className="crew-hire-modal__repos" aria-label="Repos to pick">
        {shown.length === 0 && <li className="crew-hire-modal__none">No repos match.</li>}
        {shown.map((repo) => {
          const on = picked.includes(repo);
          return (
            <li key={repo}>
              <label title={repo}>
                <input type="checkbox" checked={on} disabled={!on && full} onChange={() => toggle(repo)} />
                {repo.slice(repo.indexOf('/') + 1)}
              </label>
            </li>
          );
        })}
      </ul>
    </>
  );
};

export interface HireModalProps {
  api?: HireModalApi;
  platform?: string;
  signIn?: Pick<WindowsSignInProps, 'start' | 'sendCode' | 'cancel'>;
  onHired: (hireId: string) => void;
  onClose: () => void;
}

/** Hire from this machine. The Hub makes the hire and it syncs back here as provisioning. */
export const HireModal: React.FC<HireModalProps> = ({ api: injected, platform = window.electronAPI?.platform, signIn, onHired, onClose }) => {
  const [api] = useState(() => injected ?? windowApi());
  const [roles, setRoles] = useState<CrewRole[] | null>(null);
  const [accounts, setAccounts] = useState<CrewHireAccount[]>([]);
  const [repoList, setRepoList] = useState<string[] | null | 'typed'>(null);
  const [roleId, setRoleId] = useState('');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [typed, setTyped] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reloadAccounts = useCallback(() => void api.hireAccounts().then(setAccounts, () => {}), [api]);

  useEffect(() => {
    api.listRoles().then(setRoles, () => setRoles([]));
    api.hireAccounts().then(setAccounts, () => setAccounts([]));
    api.hireRepos().then(
      (r) => setRepoList(r.ok && r.repos.length > 0 ? r.repos : 'typed'),
      () => setRepoList('typed'),
    );
  }, [api]);

  const account = accounts.find((a) => a.id === accountId) ?? null;
  const ready = roleId !== '' && name.trim() !== '' && account !== null && account.needs === null && !busy;

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const repos = repoList === 'typed' ? parseRepos(typed) : picked;
      const result = await api.createHire({ name: name.trim(), roleId, repos, accountId });
      if (result.hireId) onHired(result.hireId);
      else if (!result.ok) setError(result.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const overlay = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const back = overlay.current;
    const box = dialog.current;
    if (!back || !box) return;
    let pressedBack = false;
    const onPress = (e: MouseEvent) => {
      pressedBack = e.target === back;
    };
    const onBackdrop = (e: MouseEvent) => {
      if (pressedBack && e.target === back) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusable = box.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    back.addEventListener('mousedown', onPress);
    back.addEventListener('click', onBackdrop);
    box.addEventListener('keydown', onKey);
    return () => {
      back.removeEventListener('mousedown', onPress);
      back.removeEventListener('click', onBackdrop);
      box.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div className="modal-overlay" ref={overlay}>
      <dialog open className="crew-hire-modal" aria-modal="true" aria-labelledby="crew-hire-title" ref={dialog}>
        <h3 id="crew-hire-title">Hire an assistant</h3>
        <form onSubmit={(e) => void submit(e)}>
          {roles?.length === 0 && <p className="crew-hire-modal__empty">No roles have synced to this machine yet.</p>}
          <div className="crew-hire-modal__field">
            <label htmlFor="crew-hire-role">Role</label>
            <select id="crew-hire-role" value={roleId} autoFocus onChange={(e) => setRoleId(e.target.value)}>
              <option value="">Pick a role</option>
              {(roles ?? []).map((r) => (
                <option key={r.roleId} value={r.roleId}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
          <div className="crew-hire-modal__field">
            <label htmlFor="crew-hire-name">Name</label>
            <input id="crew-hire-name" value={name} maxLength={64} placeholder="Fresh PO" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="crew-hire-modal__field">
            <label htmlFor="crew-hire-repos">Repos</label>
            {repoList === null && <p className="crew-hire-modal__hint">Loading repos…</p>}
            {Array.isArray(repoList) && <RepoPicker repos={repoList} picked={picked} onChange={setPicked} />}
            {repoList === 'typed' && <textarea id="crew-hire-repos" value={typed} placeholder="owner/name, one per line" onChange={(e) => setTyped(e.target.value)} />}
            <p className="crew-hire-modal__hint">{REPOS_HINT}</p>
          </div>
          <div className="crew-hire-modal__field">
            <label htmlFor="crew-hire-account">Claude account</label>
            <select id="crew-hire-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Pick an account</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            {account?.needs && platform === 'win32' && (
              <div className="crew-hire-modal__sign-in">
                <p className="crew-hire-modal__hint">{WINDOWS_SIGN_IN_WHY}</p>
                <WindowsSignIn key={account.id} accountId={account.id} label={account.label} onSignedIn={reloadAccounts} {...signIn} />
              </div>
            )}
            {account?.needs && platform !== 'win32' && <p className="crew-hire-modal__hint">{needsNote(account)}</p>}
          </div>
          {error && (
            <p className="crew-hire-modal__error" role="alert">
              {error}
            </p>
          )}
          <div className="modal-buttons">
            <button type="button" className="cancel-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="confirm-btn" disabled={!ready}>
              Hire
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
};
