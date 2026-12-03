import React, { useEffect, useRef, useState } from 'react';
import type { CrewHireAccount, CrewHireInput, CrewHireResult, CrewHireSummary, CrewProduct, CrewRole } from '../../../shared/types';
import { SIGN_IN_REPAIR, SignInWaiting, signInRefusal, useWindowsSignIn, type SignInSeams } from './settings/WindowsSignIn';
import './Crew.css';

export interface HireModalApi {
  listRoles(): Promise<CrewRole[]>;
  hireAccounts(): Promise<CrewHireAccount[]>;
  createHire(input: CrewHireInput): Promise<CrewHireResult>;
  listProducts(): Promise<CrewProduct[] | null>;
  listHires(): Promise<CrewHireSummary[]>;
}

export const EVERYTHING = 'all';
export const NO_CATALOG_NOTE = 'Crew Hub needs an update before you can hire.';

/** Everything stands alone: picking it clears the rest, and picking any other product clears it. */
export function toggleProduct(selected: string[], id: string): string[] {
  if (selected.includes(id)) return selected.filter((p) => p !== id);
  if (id === EVERYTHING) return [EVERYTHING];
  return [...selected.filter((p) => p !== EVERYTHING), id];
}

/** Everything when the catalog offers it, else nothing until the owner picks. */
export const defaultProducts = (catalog: CrewProduct[] | null | undefined): string[] => (catalog?.some((p) => p.id === EVERYTHING) ? [EVERYTHING] : []);

export function ProductPicker({ catalog, selected, onChange, disabled }: Readonly<{ catalog: CrewProduct[]; selected: string[]; onChange: (next: string[]) => void; disabled?: boolean }>) {
  return (
    <fieldset className="crew-products" disabled={disabled}>
      <legend>Products</legend>
      <div className="crew-products__grid">
        {catalog.map((p) => (
          <label key={p.id} className="crew-products__option">
            <input type="checkbox" checked={selected.includes(p.id)} onChange={() => onChange(toggleProduct(selected, p.id))} />
            {p.label}
          </label>
        ))}
      </div>
      {selected.length === 0 && <p className="crew-hire-modal__hint">Pick at least one product.</p>}
    </fieldset>
  );
}

const windowApi = (): HireModalApi => ({
  listProducts: () => window.electronAPI.crewListProducts(),
  listHires: () => window.electronAPI.crewListHires(),
  listRoles: () => window.electronAPI.crewListRoles(),
  hireAccounts: () => window.electronAPI.crewHireAccounts(),
  createHire: (input) => window.electronAPI.crewCreateHire(input),
});

const needsNote = (account: CrewHireAccount): string =>
  account.needs === 'crew-token' ? `Set up Crew sign-in for ${account.label} first.` : `Sign in to ${account.label} on this machine first.`;

export const WINDOWS_SIGN_IN_NOTE = 'Windows needs its own sign-in for this account. Hire opens your browser for it.';

export const stillSignedOut = (label: string): string => `${label} still isn't signed in for Crew. Press Hire to try again.`;

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface HireModalProps {
  api?: HireModalApi;
  platform?: string;
  signIn?: SignInSeams;
  onHired: (hireId: string) => void;
  onClose: () => void;
}

/** Hire from this machine. The Hub makes the hire and it syncs back here as provisioning. */
export const HireModal: React.FC<HireModalProps> = ({ api: injected, platform = window.electronAPI?.platform, signIn: seams, onHired, onClose }) => {
  const [api] = useState(() => injected ?? windowApi());
  const signIn = useWindowsSignIn(seams);
  const [roles, setRoles] = useState<CrewRole[] | null>(null);
  const [accounts, setAccounts] = useState<CrewHireAccount[] | null>(null);
  const [roleId, setRoleId] = useState('');
  const [name, setName] = useState('');
  const [accountId, setAccountId] = useState('');
  const [catalog, setCatalog] = useState<CrewProduct[] | null | undefined>(undefined);
  const [products, setProducts] = useState<string[]>([]);
  const [leads, setLeads] = useState<CrewHireSummary[]>([]);
  const [leadHireId, setLeadHireId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listRoles().then(setRoles, () => setRoles([]));
    api.hireAccounts().then(setAccounts, () => setAccounts([]));
    api.listProducts().then(
      (c) => {
        setCatalog(c);
        setProducts(defaultProducts(c));
      },
      () => setCatalog(null),
    );
    api.listHires().then((h) => setLeads(h.filter((x) => x.canLead)), () => setLeads([]));
  }, [api]);

  const onWindows = platform === 'win32';
  const account = accounts?.find((a) => a.id === accountId) ?? null;
  const ready = !!catalog && products.length > 0 && roleId !== '' && name.trim() !== '' && account !== null && (account.needs === null || onWindows) && !busy;

  /** On Windows an account that still needs Crew's sign-in is signed in first; false when it did not finish. */
  const signedInFirst = async (chosen: CrewHireAccount): Promise<boolean> => {
    if (chosen.needs === null) return true;
    let r: Awaited<ReturnType<typeof signIn.run>>;
    try {
      r = await signIn.run(chosen.id);
    } catch {
      if (!signIn.gone.current) setError(SIGN_IN_REPAIR);
      return false;
    }
    if (signIn.gone.current) return false;
    if (!r.ok) {
      if (r.reason !== 'cancelled') setError(signInRefusal(r.reason));
      return false;
    }
    const fresh = await api.hireAccounts();
    setAccounts(fresh);
    if ((fresh.find((a) => a.id === chosen.id)?.needs ?? null) === null) return true;
    setError(stillSignedOut(chosen.label));
    return false;
  };

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (!ready || !account) return;
    setBusy(true);
    setError(null);
    try {
      if (!(await signedInFirst(account))) return;
      const result = await api.createHire({ name: name.trim(), roleId, accountId, products, leadHireId: leadHireId || null });
      if (result.hireId) onHired(result.hireId);
      else if (!result.ok) setError(result.error);
    } catch (err) {
      if (!signIn.gone.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signIn.gone.current) setBusy(false);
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
          {catalog === null && <p className="crew-hire-modal__error">{NO_CATALOG_NOTE}</p>}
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
            <label htmlFor="crew-hire-account">Claude account</label>
            <select id="crew-hire-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">{accounts ? 'Pick an account' : 'Checking accounts…'}</option>
              {(accounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            {account?.needs && <p className="crew-hire-modal__hint">{onWindows ? WINDOWS_SIGN_IN_NOTE : needsNote(account)}</p>}
          </div>
          {catalog && <ProductPicker catalog={catalog} selected={products} onChange={setProducts} />}
          {catalog && (
            <div className="crew-hire-modal__field">
              <label htmlFor="crew-hire-lead">Reports to</label>
              <select id="crew-hire-lead" value={leadHireId} onChange={(e) => setLeadHireId(e.target.value)}>
                <option value="">No one</option>
                {leads.map((h) => (
                  <option key={h.hireId} value={h.hireId}>
                    {h.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {error && (
            <p className="crew-hire-modal__error" role="alert">
              {error}
            </p>
          )}
          {signIn.waiting && account ? (
            <SignInWaiting label={account.label} onCancel={() => void signIn.cancel()} sendCode={signIn.sendCode} />
          ) : (
            <div className="modal-buttons">
              <button type="button" className="cancel-btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="confirm-btn" disabled={!ready}>
                {busy ? 'Hiring…' : 'Hire'}
              </button>
            </div>
          )}
        </form>
      </dialog>
    </div>
  );
};
