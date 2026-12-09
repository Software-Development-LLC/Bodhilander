import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountUsageMap,
  ClaudeAccount,
  CrewEditResult,
  CrewHireDetail,
  CrewHireUsage,
  CrewOfficeEmployees,
  CrewOfficeImportResult,
  CrewPerson,
  CrewProduct,
  CrewRoutine,
  CrewRoutineInput,
  CrewSignInStarted,
} from '../../../shared/types';
import { DEFAULT_USAGE_WARN_THRESHOLD } from '../../../shared/usage';
import { activityText, formatTokens, hireTokenTotal, parseDailyCap } from '../../store/crew';
import { UsageMeters } from '../UsageMeters';
import { AppLoginTerminal, SignInTerminal } from './SignInTerminal';
import { WindowsHireSignIn } from './settings/WindowsAccountSignIn';
import { ProductPicker } from './HireModal';
import { HireChat, windowChatApi, type CrewChatApi } from './HireChat';
import { SkillsEditor, type SkillsApi } from './SkillsEditor';
import { SettingsList, windowSettingsApi, type LiveSettingsApi } from './settings/LiveSettings';
import './Crew.css';

export interface HireDetailApi {
  getHire(hireId: string): Promise<CrewHireDetail | null>;
  getHireUsage(hireId: string): Promise<CrewHireUsage>;
  listAccounts(): Promise<ClaudeAccount[]>;
  getAccountUsage(): Promise<AccountUsageMap>;
  setDailyCap(hireId: string, cap: number | null): Promise<CrewEditResult>;
  setName(hireId: string, name: string): Promise<CrewEditResult>;
  setJobDescription(hireId: string, text: string): Promise<CrewEditResult>;
  setTitle(hireId: string, title: string): Promise<CrewEditResult>;
  setBodhiApi(hireId: string, on: boolean): Promise<CrewEditResult>;
  pinSkillBundle(hireId: string, bundleId: string): Promise<CrewEditResult>;
  setRepos(hireId: string, repos: string[]): Promise<CrewEditResult>;
  setProducts(hireId: string, products: string[]): Promise<CrewEditResult>;
  setLead(hireId: string, leadHireId: string | null): Promise<CrewEditResult>;
  listProducts(): Promise<CrewProduct[] | null>;
  /** Absent: this window cannot set a person as the hire's manager. */
  setManager?(hireId: string, personId: string | null): Promise<CrewEditResult>;
  listPeople?(): Promise<CrewPerson[] | null>;
  changeAccount(hireId: string, accountId: string): Promise<CrewEditResult>;
  letGo(hireId: string): Promise<CrewEditResult>;
  rehire(hireId: string): Promise<CrewEditResult>;
  signInAgain(accountId: string): Promise<CrewEditResult>;
  onSignInStarted(fn: (started: CrewSignInStarted) => void): () => void;
  closeSignIn(ptyId: string): Promise<void>;
  officeEmployees(): Promise<CrewOfficeEmployees>;
  makeHome(hireId: string): Promise<CrewEditResult>;
  importFromOffice(hireId: string, handle: string): Promise<CrewOfficeImportResult>;
  createRoutine(hireId: string, input: CrewRoutineInput): Promise<CrewEditResult>;
  updateRoutine(hireId: string, routineId: string, input: CrewRoutineInput): Promise<CrewEditResult>;
  deleteRoutine(hireId: string, routineId: string): Promise<CrewEditResult>;
  removeAllowRule(hireId: string, rule: string): Promise<CrewEditResult>;
  /** Absent: this window cannot edit the hire's role text. */
  setRoleText?(hireId: string, text: string): Promise<CrewEditResult>;
  /** Absent: this window cannot edit the hire's skill files. */
  skills?: SkillsApi;
  /** Absent: this window shows no live settings. */
  settings?: LiveSettingsApi;
  /** Absent: this window has no chat, and the hire shows its settings alone. */
  chat?: CrewChatApi;
}

const windowApi = (): HireDetailApi => ({
  getHire: (id) => window.electronAPI.crewGetHire(id),
  getHireUsage: (id) => window.electronAPI.crewGetHireUsage(id),
  listAccounts: () => window.electronAPI.listAccounts(),
  getAccountUsage: () => window.electronAPI.getAccountUsage(),
  setDailyCap: (id, cap) => window.electronAPI.crewSetDailyCap(id, cap),
  setName: (id, name) => window.electronAPI.crewSetName(id, name),
  setJobDescription: (id, text) => window.electronAPI.crewSetJobDescription(id, text),
  setTitle: (id, title) => window.electronAPI.crewSetTitle(id, title),
  setBodhiApi: (id, on) => window.electronAPI.crewSetBodhiApi(id, on),
  pinSkillBundle: (id, bundleId) => window.electronAPI.crewPinSkillBundle(id, bundleId),
  setRepos: (id, repos) => window.electronAPI.crewSetRepos(id, repos),
  setProducts: (id, products) => window.electronAPI.crewSetProducts(id, products),
  setLead: (id, leadHireId) => window.electronAPI.crewSetLead(id, leadHireId),
  listProducts: () => window.electronAPI.crewListProducts(),
  setManager: (id, personId) => window.electronAPI.crewSetManager(id, personId),
  listPeople: () => window.electronAPI.crewListPeople().then((d) => d?.people ?? null),
  changeAccount: (id, accountId) => window.electronAPI.crewChangeAccount(id, accountId),
  letGo: (id) => window.electronAPI.crewLetGo(id),
  rehire: (id) => window.electronAPI.crewRehire(id),
  signInAgain: (accountId) => window.electronAPI.crewSignInAgain(accountId),
  onSignInStarted: (fn) => window.electronAPI.onCrewSignInStarted(fn),
  closeSignIn: (ptyId) => window.electronAPI.cancelAccountLogin(ptyId, false),
  officeEmployees: () => window.electronAPI.crewOfficeEmployees(),
  makeHome: (id) => window.electronAPI.crewMakeHome(id),
  importFromOffice: (id, handle) => window.electronAPI.crewImportFromOffice(id, handle),
  createRoutine: (id, input) => window.electronAPI.crewCreateRoutine(id, input),
  updateRoutine: (id, routineId, input) => window.electronAPI.crewUpdateRoutine(id, routineId, input),
  deleteRoutine: (id, routineId) => window.electronAPI.crewDeleteRoutine(id, routineId),
  removeAllowRule: (id, rule) => window.electronAPI.crewRemoveAllowRule(id, rule),
  setRoleText: (id, text) => window.electronAPI.crewSetRoleText(id, text),
  skills: {
    getSkillFiles: (id) => window.electronAPI.crewGetSkillFiles(id),
    saveSkillFiles: (id, files) => window.electronAPI.crewSaveSkillFiles(id, files),
  },
  settings: windowSettingsApi(),
  chat: windowChatApi(),
});

const JOB_DESCRIPTION_MAX = 8000;
const ROLE_TEXT_MAX = 32000;
const TITLE_MAX = 100;

/** A draft that follows the saved value when it changes, unless its field has focus. */
export function useSavedDraft<T extends HTMLElement>(saved: string) {
  const [draft, setDraft] = useState(saved);
  const field = useRef<T>(null);
  const seen = useRef(saved);
  useEffect(() => {
    if (seen.current === saved) return;
    seen.current = saved;
    if (document.activeElement !== field.current) setDraft(saved);
  }, [saved]);
  return [draft, setDraft, field] as const;
}

const NameField: React.FC<{ hire: CrewHireDetail; apply(result: Promise<CrewEditResult>, done: string): void; api: HireDetailApi }> = ({ hire, apply, api }) => {
  const [draft, setDraft, field] = useSavedDraft<HTMLInputElement>(hire.name);
  const name = draft.trim();
  return (
    <section>
      <div className="crew-detail__row">
        <label htmlFor="crew-name">Name</label>
        <input id="crew-name" ref={field} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="button" disabled={!name || name === hire.name} onClick={() => apply(api.setName(hire.hireId, name), 'Name saved.')}>
          Save name
        </button>
      </div>
    </section>
  );
};

const TitleField: React.FC<{ hire: CrewHireDetail & { title: string }; apply(result: Promise<CrewEditResult>, done: string): void; api: HireDetailApi }> = ({ hire, apply, api }) => {
  const [draft, setDraft, field] = useSavedDraft<HTMLInputElement>(hire.title);
  const title = draft.trim();
  return (
    <section>
      <div className="crew-detail__row">
        <label htmlFor="crew-title">Title</label>
        <input id="crew-title" ref={field} value={draft} maxLength={TITLE_MAX} placeholder="Product Owner, Bodhi Fresh" onChange={(e) => setDraft(e.target.value)} />
        <button type="button" disabled={title === hire.title} onClick={() => apply(api.setTitle(hire.hireId, title), 'Title saved.')}>
          Save title
        </button>
      </div>
      <span className="crew-detail__hint">Shown in the hire's Teams profile when its app is next published. Leave empty for none.</span>
    </section>
  );
};

const BodhiApiField: React.FC<{ hire: CrewHireDetail & { bodhiApi: boolean }; apply(result: Promise<CrewEditResult>, done: string): void; api: HireDetailApi }> = ({ hire, apply, api }) => (
  <section>
    <label className="crew-detail__row">
      <input type="checkbox" checked={hire.bodhiApi} onChange={(e) => apply(api.setBodhiApi(hire.hireId, e.target.checked), e.target.checked ? 'Bodhi API access on.' : 'Bodhi API access off.')} />
      <span>Bodhi API access</span>
    </label>
    <span className="crew-detail__hint">Chat runs may reach the Bodhi API, and its answers are treated as outside content. Builds never reach it, nor do runs on Windows.</span>
  </section>
);

interface HireTextProps {
  saved: string;
  title: string;
  max: number;
  rows: number;
  saveLabel: string;
  done: string;
  hint: string;
  save(text: string): Promise<CrewEditResult>;
  onSaved(): Promise<void>;
  /** Shown above the text until it is saved; saving unchanged text clears it. */
  notice?: string;
}

/** A block of the owner's text for one hire, saved as typed; the Hub's answer shows under it. */
const HireText: React.FC<HireTextProps> = ({ saved, title, max, rows, saveLabel, done, hint, save, onSaved, notice }) => {
  const [draft, setDraft, field] = useSavedDraft<HTMLTextAreaElement>(saved);
  const [saving, setSaving] = useState(false);
  const [answer, setAnswer] = useState<{ ok: boolean; text: string } | null>(null);
  const submit = async () => {
    setSaving(true);
    setAnswer(null);
    try {
      const r = await save(draft);
      setAnswer(r.ok ? { ok: true, text: done } : { ok: false, text: r.error });
      if (r.ok) await onSaved();
    } catch (err) {
      setAnswer({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <section>
      <h3>{title}</h3>
      {notice && <p className="crew-detail__hint" role="status">{notice}</p>}
      <textarea ref={field} className="crew-detail__job" aria-label={title} value={draft} onChange={(e) => setDraft(e.target.value)} rows={rows} maxLength={max} disabled={saving} />
      <div className="crew-detail__row">
        <span className="crew-detail__hint">
          {draft.length} / {max}
        </span>
        <button type="button" disabled={saving || (draft === saved && !notice)} onClick={() => void submit()}>
          {saving ? 'Saving…' : saveLabel}
        </button>
      </div>
      <span className="crew-detail__hint">{hint}</span>
      {answer?.ok && <output className="crew-detail__hint">{answer.text}</output>}
      {answer && !answer.ok && (
        <div className="crew-detail__error" role="alert">
          {answer.text}
        </div>
      )}
    </section>
  );
};

const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const RoutineForm: React.FC<{ initial: CrewRoutineInput; label: string; onSave(input: CrewRoutineInput): Promise<string | null>; onCancel(): void }> = ({ initial, label, onSave, onCancel }) => {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (key: keyof CrewRoutineInput) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft({ ...draft, [key]: e.target.value });
  const save = async () => {
    setSaving(true);
    const failed = await onSave(draft);
    setSaving(false);
    setError(failed);
  };
  return (
    <fieldset className="crew-detail__routine-form" aria-label={label}>
      <label>
        {'Prompt '}
        <textarea value={draft.prompt} onChange={set('prompt')} rows={3} />
      </label>
      <label>
        {'Schedule (cron) '}
        <input value={draft.cron} onChange={set('cron')} placeholder="0 8 * * 1-5" />
      </label>
      <label>
        {'Time zone '}
        <input value={draft.timezone} onChange={set('timezone')} />
      </label>
      {draft.businessHoursOnly !== undefined && (
        <label>
          <input type="checkbox" checked={draft.businessHoursOnly} onChange={(e) => setDraft({ ...draft, businessHoursOnly: e.target.checked })} />
          {' Business hours only'}
        </label>
      )}
      <div className="crew-detail__row">
        <button type="button" onClick={() => void save()} disabled={saving}>
          Save routine
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error && (
        <div className="crew-detail__error" role="alert">
          {error}
        </div>
      )}
    </fieldset>
  );
};

/** The owner's routines: each can be edited or deleted, and a new one added; the Hub's answer shows inline. */
const Routines: React.FC<{ hire: CrewHireDetail; api: HireDetailApi; reload(): Promise<void> }> = ({ hire, api, reload }) => {
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const answered = async (result: Promise<CrewEditResult>): Promise<string | null> => {
    try {
      const r = await result;
      if (!r.ok) {
        await reload();
        return r.error;
      }
      setEditing(null);
      setAdding(false);
      await reload();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const remove = async (r: CrewRoutine) => {
    const failed = await answered(api.deleteRoutine(hire.hireId, r.routineId));
    setRowError(failed ? { id: r.routineId, text: failed } : null);
  };
  const hubHasFlag = hire.routines.some((r) => r.businessHoursOnly !== undefined);
  const blank: CrewRoutineInput = { prompt: '', cron: '0 8 * * 1-5', timezone: hire.defaultTimezone ?? localZone(), ...(hubHasFlag ? { businessHoursOnly: false } : {}) };
  return (
    <section>
      <h3>Routines</h3>
      {hire.routines.length === 0 && !adding && <p className="crew-detail__hint">No routines.</p>}
      <ul className="crew-detail__routines">
        {hire.routines.map((r) =>
          editing === r.routineId ? (
            <li key={r.routineId}>
              <RoutineForm
                label={`Edit routine ${r.prompt}`}
                initial={{ prompt: r.prompt, cron: r.cron, timezone: r.timezone, ...(r.businessHoursOnly === undefined ? {} : { businessHoursOnly: r.businessHoursOnly }) }}
                onSave={(input) => answered(api.updateRoutine(hire.hireId, r.routineId, input))}
                onCancel={() => setEditing(null)}
              />
            </li>
          ) : (
            <li key={r.routineId}>
              <div>{r.prompt}</div>
              <div className="crew-detail__hint">
                {r.cron} ({r.timezone}){r.businessHoursOnly ? ' · business hours only' : ''}
                {r.lastFired === null ? '' : ` · last fired ${new Date(r.lastFired).toLocaleString()}`}
              </div>
              <div className="crew-detail__row">
                <button type="button" aria-label={`Edit routine ${r.prompt}`} onClick={() => setEditing(r.routineId)}>
                  Edit
                </button>
                <button type="button" aria-label={`Delete routine ${r.prompt}`} onClick={() => void remove(r)}>
                  Delete
                </button>
              </div>
              {rowError?.id === r.routineId && (
                <div className="crew-detail__error" role="alert">
                  {rowError.text}
                </div>
              )}
            </li>
          ),
        )}
      </ul>
      {adding ? (
        <RoutineForm label="New routine" initial={blank} onSave={(input) => answered(api.createRoutine(hire.hireId, input))} onCancel={() => setAdding(false)} />
      ) : (
        <button type="button" onClick={() => setAdding(true)}>
          Add routine
        </button>
      )}
    </section>
  );
};

/** The Always allow rules kept on this machine for the hire, each removable. */
const AllowRules: React.FC<{ hire: CrewHireDetail; api: HireDetailApi; reload(): Promise<void> }> = ({ hire, api, reload }) => {
  const [rowError, setRowError] = useState<{ rule: string; text: string } | null>(null);
  const remove = async (rule: string) => {
    let failed: string | null;
    try {
      const r = await api.removeAllowRule(hire.hireId, rule);
      failed = r.ok ? null : r.error;
    } catch (err) {
      failed = err instanceof Error ? err.message : String(err);
    }
    setRowError(failed ? { rule, text: failed } : null);
    await reload();
  };
  return (
    <section>
      <h3>Always allowed</h3>
      {hire.allowRules.length === 0 && <p className="crew-detail__hint">No Always allow rules. Choosing Always allow on a permission card adds one here.</p>}
      <ul className="crew-detail__routines">
        {hire.allowRules.map((rule) => (
          <li key={rule}>
            <div className="crew-detail__row">
              <code>{rule}</code>
              <button type="button" aria-label={`Remove ${rule}`} onClick={() => void remove(rule)}>
                Remove
              </button>
            </div>
            {rowError?.rule === rule && (
              <div className="crew-detail__error" role="alert">
                {rowError.text}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};

function importedText(r: CrewOfficeImportResult): string {
  if (!r.ok) return r.error;
  const parts = [`Imported ${r.skills} skill files, ${r.notes} notes and ${r.work} work files.`];
  if (r.skipped.length > 0) parts.push(`Skipped ${r.skipped.join(', ')}.`);
  if (r.failed.length > 0) parts.push(`Not sent: ${r.failed.join(', ')}.`);
  return parts.join(' ');
}

const NOT_AVAILABLE: Record<'offline' | 'unreachable' | 'failed', string> = {
  offline: 'not available (Crew is offline)',
  unreachable: "not available (the Hub didn't answer)",
  failed: 'not available',
};

const HireTokens: React.FC<{ usage: CrewHireUsage | null }> = ({ usage }) => {
  if (usage === null) return <div className="crew-detail__tokens">Last 7 days: reading…</div>;
  const total = hireTokenTotal(usage);
  if (!usage.available || total === null) {
    const reason = usage.available ? 'failed' : usage.reason;
    return (
      <div className="crew-detail__tokens">
        Last 7 days: <span className="crew-detail__na">{NOT_AVAILABLE[reason]}</span>
      </div>
    );
  }
  return (
    <div className="crew-detail__tokens">
      Last 7 days: <strong>{formatTokens(total)}</strong>
      <dl>
        <dt>Input</dt>
        <dd>{usage.inputTokens.toLocaleString('en-US')}</dd>
        <dt>Cache creation</dt>
        <dd>{usage.cacheCreationTokens.toLocaleString('en-US')}</dd>
        <dt>Output</dt>
        <dd>{usage.outputTokens.toLocaleString('en-US')}</dd>
      </dl>
    </div>
  );
};

export interface HireDetailProps {
  hireId: string;
  api?: HireDetailApi;
  now?: () => number;
  onLetGo?: () => void;
  LoginTerminal?: React.FC<{ ptyId: string }>;
}

const NO_REPOS = 'This assistant has no GitHub repos yet.';

function leadValue(hire: CrewHireDetail): string {
  if (hire.leadHireId) return `hire:${hire.leadHireId}`;
  return hire.reportsToPersonId ? `person:${hire.reportsToPersonId}` : '';
}

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/** Products and lead, editable only while the Hub sends a catalog; ids it does not list are shown as they are. */
export const HireTeam: React.FC<{
  hire: CrewHireDetail;
  catalog: CrewProduct[] | null;
  people?: CrewPerson[] | null;
  apply(result: Promise<CrewEditResult>, done: string): void;
  api: HireDetailApi;
}> = ({ hire, catalog, people = null, apply, api }) => {
  const savedLead = leadValue(hire);
  const [draft, setDraft] = useState(hire.products);
  const [lead, setLead] = useState(savedLead);
  const saved = hire.products.join('\n');
  const personChoices = hire.reportsToPersonId !== undefined && api.setManager ? people : null;
  // Reset during render, not in an effect: a mount effect can flush after the first edit and undo it.
  const [shownSaved, setShownSaved] = useState(saved);
  const [shownLead, setShownLead] = useState(savedLead);
  if (shownSaved !== saved) {
    setShownSaved(saved);
    setDraft(saved === '' ? [] : saved.split('\n'));
  }
  if (shownLead !== savedLead) {
    setShownLead(savedLead);
    setLead(savedLead);
  }
  const known = new Set((catalog ?? []).map((p) => p.id));
  const unknown = hire.products.filter((p) => !known.has(p));
  const label = (id: string) => catalog?.find((p) => p.id === id)?.label ?? id;
  const leadName = (id: string | null) => (id ? (hire.leadChoices.find((h) => h.hireId === id)?.name ?? id) : 'No one');
  const personName = (id: string) => people?.find((p) => p.id === id)?.name ?? id;
  const saveLead = () => {
    const [kind, id] = lead.split(':');
    if (kind === 'person' && api.setManager) return apply(api.setManager(hire.hireId, id), 'Manager saved.');
    if (!lead && hire.reportsToPersonId && api.setManager) return apply(api.setManager(hire.hireId, null), 'Lead saved.');
    return apply(api.setLead(hire.hireId, kind === 'hire' ? id : null), 'Lead saved.');
  };
  return (
    <section>
      <h3>Products</h3>
      {catalog ? (
        <>
          <ProductPicker catalog={catalog} selected={draft.filter((p) => known.has(p))} onChange={setDraft} />
          {unknown.length > 0 && <span className="crew-detail__hint">Not in Crew Hub's list: {unknown.join(', ')}</span>}
          <div className="crew-detail__row">
            <button type="button" disabled={draft.length === 0 || sameSet(draft, hire.products)} onClick={() => apply(api.setProducts(hire.hireId, draft), 'Products saved.')}>
              Save products
            </button>
          </div>
        </>
      ) : (
        <p>{hire.products.length > 0 ? hire.products.map(label).join(', ') : 'None'}</p>
      )}
      <h3>Reports to</h3>
      {catalog ? (
        <div className="crew-detail__row">
          <select aria-label="Reports to" value={lead} onChange={(e) => setLead(e.target.value)}>
            <option value="">No one</option>
            <optgroup label="Hires">
              {hire.leadChoices.map((h) => (
                <option key={h.hireId} value={`hire:${h.hireId}`}>
                  {h.name}
                </option>
              ))}
            </optgroup>
            {hire.reportsToPersonId && !personChoices?.some((p) => p.id === hire.reportsToPersonId) && (
              <option value={`person:${hire.reportsToPersonId}`}>{personName(hire.reportsToPersonId)}</option>
            )}
            {personChoices && personChoices.length > 0 && (
              <optgroup label="People">
                {personChoices.map((p) => (
                  <option key={p.id} value={`person:${p.id}`}>
                    {p.title ? `${p.name}, ${p.title}` : p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <button type="button" disabled={lead === savedLead} onClick={() => saveLead()}>
            Save lead
          </button>
        </div>
      ) : (
        <p>{hire.reportsToPersonId ? personName(hire.reportsToPersonId) : leadName(hire.leadHireId)}</p>
      )}
      {!catalog && <span className="crew-detail__hint">Crew Hub needs an update before products or the lead can change.</span>}
      {hire.reports.length > 0 && (
        <>
          <h3>Reports</h3>
          <ul aria-label="Reports" className="crew-detail__repos">
            {hire.reports.map((r) => (
              <li key={r.hireId}>{r.name}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
};
type Tab = 'chat' | 'settings';

/** Chat shows once the Hub has said it has chat, and stays shown through a drop so the history does not vanish. */
function useChatShown(chat: CrewChatApi | undefined): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!chat) return;
    let live = true;
    chat.available().then((on) => live && on && setShown(true), () => {});
    const off = chat.onEvent((event) => {
      if (event.type === 'resync' && event.available) setShown(true);
    });
    return () => {
      live = false;
      off();
    };
  }, [chat]);
  return shown;
}

const CAP_REFUSED = 'A daily cap is a whole number of tokens above 0, or empty for off.';

/** One hire: its account and usage, repos, routines, cap and skill bundle. Shows no cost. */
export const HireDetail: React.FC<HireDetailProps> = ({ hireId, api: injected, now = Date.now, onLetGo, LoginTerminal = AppLoginTerminal }) => {
  const [api] = useState<HireDetailApi>(() => injected ?? windowApi());
  const [hire, setHire] = useState<CrewHireDetail | null | undefined>(undefined);
  const [usage, setUsage] = useState<CrewHireUsage | null>(null);
  const [accounts, setAccounts] = useState<ClaudeAccount[]>([]);
  const [accountUsage, setAccountUsage] = useState<AccountUsageMap>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [capText, setCapText] = useState('');
  const [pinChoice, setPinChoice] = useState<string | null>(null);
  const [confirmingLetGo, setConfirmingLetGo] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [loginPty, setLoginPty] = useState<string | null>(null);
  const [office, setOffice] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [catalog, setCatalog] = useState<CrewProduct[] | null>(null);
  const [people, setPeople] = useState<CrewPerson[] | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const chatShown = useChatShown(api.chat);
  const loginPtyRef = useRef<string | null>(null);

  useEffect(() => {
    loginPtyRef.current = loginPty;
  }, [loginPty]);

  useEffect(
    () => () => {
      if (loginPtyRef.current) void api.closeSignIn(loginPtyRef.current).catch(() => {});
    },
    [api],
  );

  const loadHire = useCallback(async () => {
    try {
      const h = await api.getHire(hireId);
      setHire(h);
      setLoadError(null);
      if (h) {
        setCapText(h.dailyTokenCap === null ? '' : String(h.dailyTokenCap));
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [api, hireId]);

  useEffect(() => {
    let live = true;
    setHire(undefined);
    setUsage(null);
    setMessage(null);
    setConfirmingLetGo(false);
    void loadHire();
    api.getHireUsage(hireId).then(
      (u) => live && setUsage(u),
      () => live && setUsage({ available: false, reason: 'failed' }),
    );
    api.listAccounts().then((a) => live && setAccounts(a), () => {});
    api.getAccountUsage().then((u) => live && setAccountUsage(u), () => {});
    api.officeEmployees().then((e) => live && setOffice(e ?? []), () => {});
    api.listProducts().then((c) => live && setCatalog(c), () => live && setCatalog(null));
    api.listPeople?.().then((p) => live && setPeople(p), () => live && setPeople(null));
    return () => {
      live = false;
    };
  }, [api, hireId, loadHire]);

  const apply = async (result: Promise<CrewEditResult>, done: string) => {
    try {
      const r = await result;
      setMessage(r.ok ? done : r.error);
      if (r.ok) await loadHire();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  if (loadError) return <div className="crew-detail crew-detail__error" role="alert">Couldn't read this hire: {loadError}</div>;
  if (hire === undefined) return <div className="crew-detail">Loading…</div>;
  if (hire === null) return <div className="crew-detail">This hire isn't on this machine.</div>;

  const signInAccount = hire.activity === 'held' && hire.cause === 'signed-out' ? hire.accountId : null;

  const saveCap = () => {
    const parsed = parseDailyCap(capText);
    if (!parsed.ok) return setMessage(CAP_REFUSED);
    void apply(api.setDailyCap(hire.hireId, parsed.cap), 'Cap saved.');
  };
  const pin = () => {
    const bundleId = pinChoice ?? hire.skillBundleId;
    void apply(api.pinSkillBundle(hire.hireId, bundleId), `Pinned ${bundleId}.`);
  };
  const removeRepo = (repo: string) => {
    void apply(api.setRepos(hire.hireId, hire.repos.filter((r) => r !== repo)), `Removed ${repo}.`);
  };
  const signIn = async (accountId: string) => {
    if (signingIn) return;
    setSigningIn(true);
    let ptyId: string | null = null;
    const off = api.onSignInStarted((started) => {
      if (started.accountId !== accountId) return;
      ptyId = started.ptyId;
      setLoginPty(started.ptyId);
    });
    try {
      await apply(api.signInAgain(accountId), 'Signed in.');
    } finally {
      off();
      if (ptyId) void api.closeSignIn(ptyId).catch(() => {});
      loginPtyRef.current = null;
      setLoginPty(null);
      setSigningIn(false);
    }
  };
  const importFrom = async (handle: string) => {
    if (importing) return;
    setImporting(true);
    try {
      setMessage(importedText(await api.importFromOffice(hire.hireId, handle)));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };
  const letGo = async () => {
    setConfirmingLetGo(false);
    try {
      const r = await api.letGo(hire.hireId);
      if (r.ok) onLetGo?.();
      else setMessage(r.error);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const shownTab: Tab = tab ?? (chatShown ? 'chat' : 'settings');
  const settings = (
    <>
      <NameField hire={hire} api={api} apply={(r, done) => void apply(r, done)} />
      {typeof hire.title === 'string' && <TitleField hire={{ ...hire, title: hire.title }} api={api} apply={(r, done) => void apply(r, done)} />}
      {typeof hire.bodhiApi === 'boolean' && <BodhiApiField hire={{ ...hire, bodhiApi: hire.bodhiApi }} api={api} apply={(r, done) => void apply(r, done)} />}

      <section>
        <h3>Usage</h3>
        <HireTokens usage={usage} />
        {hire.accountId ? (
          <UsageMeters usage={accountUsage[hire.accountId] ?? null} threshold={DEFAULT_USAGE_WARN_THRESHOLD} now={now()} />
        ) : (
          <p className="crew-detail__hint">{hire.accountLabel ?? 'The account'} is not on this machine, so its readings can't be shown.</p>
        )}
      </section>

      <section>
        <h3>Account</h3>
        <div className="crew-detail__row">
          <label htmlFor="crew-account">Account</label>
          <select
            id="crew-account"
            value={hire.accountId ?? ''}
            onChange={(e) => e.target.value && void apply(api.changeAccount(hire.hireId, e.target.value), 'Account changed. It takes effect on the next run.')}
          >
            {hire.accountId === null && <option value="">{hire.accountLabel ?? 'None'} (missing)</option>}
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </div>
        <WindowsHireSignIn accountId={hire.accountId} label={hire.accountLabel ?? 'this account'} />
      </section>

      <HireTeam hire={hire} catalog={catalog} people={people} apply={(r, done) => void apply(r, done)} api={api} />

      {typeof hire.roleText === 'string' && api.setRoleText && (
        <HireText
          saved={hire.roleText}
          title="Role"
          max={ROLE_TEXT_MAX}
          rows={12}
          saveLabel="Save role"
          done="Role saved. It takes effect on the next run."
          hint="This hire's instructions, in place of its role template's. Takes effect on the next run."
          save={(text) => api.setRoleText!(hire.hireId, text)}
          onSaved={loadHire}
          notice={hire.roleBehind ? 'Role updated — review. This hire\'s role has changed since this text was set; save it to keep it as it is.' : undefined}
        />
      )}

      {typeof hire.jobDescription === 'string' && (
        <HireText
          saved={hire.jobDescription}
          title="Job description"
          max={JOB_DESCRIPTION_MAX}
          rows={6}
          saveLabel="Save job description"
          done="Job description saved. It takes effect on the next run."
          hint="Added to this hire's instructions after its role. Takes effect on the next run. Leave empty for none."
          save={(text) => api.setJobDescription(hire.hireId, text)}
          onSaved={loadHire}
        />
      )}

      {typeof hire.roleText === 'string' && api.skills && <SkillsEditor hireId={hire.hireId} pinnedHash={hire.skillBundleHash} api={api.skills} onSaved={loadHire} />}

      <section>
        <h3>Repos</h3>
        {hire.repos.length === 0 ? (
          <p>{NO_REPOS}</p>
        ) : (
          <ul aria-label="Repos" className="crew-detail__repos">
            {hire.repos.map((repo) => (
              <li key={repo} className="crew-detail__row">
                <span>{repo}</span>
                <button type="button" aria-label={`Remove ${repo}`} onClick={() => removeRepo(repo)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <span className="crew-detail__hint">Adding a repo needs a grant card, which comes in a later phase.</span>
      </section>

      <Routines hire={hire} api={api} reload={loadHire} />
      <AllowRules hire={hire} api={api} reload={loadHire} />

      <section>
        <h3>Caps</h3>
        <div className="crew-detail__row">
          <label htmlFor="crew-cap">Daily token cap</label>
          <input id="crew-cap" inputMode="numeric" placeholder="Off" value={capText} onChange={(e) => setCapText(e.target.value)} />
          <button type="button" onClick={saveCap}>
            Save cap
          </button>
          <span className="crew-detail__hint">{hire.dailyTokenCap === null ? 'Off' : formatTokens(hire.dailyTokenCap)}</span>
        </div>
      </section>

      {api.settings && <SettingsList scope={hire.hireId} title="Hire settings" empty="No settings for this hire yet." api={api.settings} />}

      <section>
        <h3>Skill bundle</h3>
        <div className="crew-detail__hint">
          {hire.skillBundleId} pinned at {hire.skillBundleHash.slice(0, 12)}
        </div>
        {hire.bundles.length > 0 && (
          <div className="crew-detail__row">
            <select aria-label="Skill bundle to pin" value={pinChoice ?? hire.skillBundleId} onChange={(e) => setPinChoice(e.target.value)}>
              {hire.bundles.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.id} ({b.files} files)
                </option>
              ))}
            </select>
            <button type="button" onClick={pin}>
              Pin
            </button>
          </div>
        )}
      </section>

      {office.length > 0 && (
        <section>
          <h3>Import from Office</h3>
          <div className="crew-detail__row">
            {office.map((handle) => (
              <button key={handle} type="button" disabled={importing} onClick={() => void importFrom(handle)}>
                Import {handle}
              </button>
            ))}
          </div>
        </section>
      )}

      {hire.activity === 'let-go' ? (
        typeof hire.title === 'string' && (
          <section>
            <p className="crew-detail__hint">Brings this hire back with its settings, and sets it up in Teams again.</p>
            <button type="button" onClick={() => void apply(api.rehire(hire.hireId), `Rehired ${hire.name}. It is being set up in Teams again.`)}>
              Rehire {hire.name}
            </button>
          </section>
        )
      ) : (
        <section>
          <p className="crew-detail__hint">Removes this hire for good.</p>
          {confirmingLetGo ? (
            <div className="crew-detail__row">
              <button type="button" className="crew-detail__danger" onClick={() => void letGo()}>
                Let go of {hire.name}
              </button>
              <button type="button" onClick={() => setConfirmingLetGo(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="crew-detail__danger" onClick={() => setConfirmingLetGo(true)}>
              Let go…
            </button>
          )}
        </section>
      )}
    </>
  );

  return (
    <div className="crew-detail">
      <h2>{hire.name}</h2>
      <div className="crew-detail__state">
        {hire.roleId} · {activityText(hire)}
      </div>
      {hire.state.startsWith('held:no-home') && (
        <button type="button" onClick={() => void apply(api.makeHome(hire.hireId), 'Asked to move it here. Approve the move card to finish.')}>
          Make this machine home
        </button>
      )}
      {signInAccount && (
        <button type="button" disabled={signingIn} onClick={() => void signIn(signInAccount)}>
          Sign in again
        </button>
      )}
      {loginPty && (
        <SignInTerminal
          accountLabel={hire.accountLabel ?? 'this account'}
          ptyId={loginPty}
          LoginTerminal={LoginTerminal}
          onCancel={() => void api.closeSignIn(loginPty).catch(() => {})}
        />
      )}
      {message && (
        <output className="crew-detail__hint">
          {message}
        </output>
      )}

      {chatShown && api.chat && (
        <div className="crew-detail__tabs" role="tablist">
          {(['chat', 'settings'] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={shownTab === t} className={shownTab === t ? 'crew-detail__tab--on' : undefined} onClick={() => setTab(t)}>
              {t === 'chat' ? 'Chat' : 'Settings'}
            </button>
          ))}
        </div>
      )}
      {shownTab === 'chat' && chatShown && api.chat ? <HireChat hireId={hire.hireId} hireName={hire.name} api={api.chat} now={now} /> : settings}
    </div>
  );
};
