import React, { useCallback, useEffect, useState } from 'react';
import type { CrewEditResult, CrewSetting, CrewSettingValue, CrewSettingsView } from '../../../../shared/types';

export interface LiveSettingsApi {
  getSettings(): Promise<CrewSettingsView | null>;
  editSetting(scope: string, key: string, value: CrewSettingValue | null): Promise<CrewEditResult>;
  onChanged(fn: () => void): () => void;
}

export const windowSettingsApi = (): LiveSettingsApi => ({
  getSettings: () => window.electronAPI.crewGetSettings(),
  editSetting: (scope, key, value) => window.electronAPI.crewEditSetting(scope, key, value),
  onChanged: (fn) => window.electronAPI.onCrewChanged(fn),
});

/** undefined while reading; null when the Hub does not serve live settings. */
export function useLiveSettings(api: LiveSettingsApi | undefined) {
  const [view, setView] = useState<CrewSettingsView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    if (!api) return setView(null);
    try {
      setView(await api.getSettings());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);
  useEffect(() => {
    void read();
    return api?.onChanged(() => void read());
  }, [api, read]);
  return { entries: view === undefined ? undefined : (view?.entries ?? null), admin: view?.admin === true, error };
}

const shown = (v: CrewSettingValue): string => (Array.isArray(v) ? v.join('\n') : String(v));

const same = (a: CrewSettingValue, b: CrewSettingValue): boolean => shown(a) === shown(b) && Array.isArray(a) === Array.isArray(b);

/** The typed text as a value of the default's type, or an error to show. */
export function parseSetting(text: string, like: CrewSettingValue): { value: CrewSettingValue } | { error: string } {
  if (typeof like === 'number') {
    const n = text.trim() === '' ? NaN : Number(text);
    return Number.isFinite(n) ? { value: n } : { error: 'Enter a number.' };
  }
  if (Array.isArray(like)) return { value: text.split('\n').map((l) => l.trim()).filter(Boolean) };
  if (typeof like === 'boolean') return { value: text === 'true' };
  return { value: text };
}

function changedLine(s: CrewSetting): string {
  if (s.updatedAt === null) return 'Never changed';
  const when = new Date(s.updatedAt).toLocaleString();
  return s.updatedBy ? `Changed by ${s.updatedBy}, ${when}` : `Changed ${when}`;
}

const SettingRow: React.FC<{ setting: CrewSetting; api: LiveSettingsApi; editable: boolean }> = ({ setting, api, editable }) => {
  const [draft, setDraft] = useState(shown(setting.value));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = `crew-setting-${setting.scope}-${setting.key}`;
  const send = async (value: CrewSettingValue | null) => {
    setSaving(true);
    setError(null);
    try {
      const r = await api.editSetting(setting.scope, setting.key, value);
      if (!r.ok) setError(r.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    const parsed = parseSetting(draft, setting.defaultValue);
    if ('error' in parsed) return setError(parsed.error);
    void send(parsed.value);
  };
  const flag = typeof setting.defaultValue === 'boolean';
  const list = Array.isArray(setting.defaultValue);
  const typed = parseSetting(draft, setting.defaultValue);
  const unchanged = 'value' in typed && same(typed.value, setting.value);
  if (!editable) {
    return (
      <li className="crew-settings__row">
        <div className="crew-detail__row">
          <code>{setting.key}</code>
          <span>{list ? shown(setting.value).split('\n').join(', ') || 'none' : shown(setting.value)}</span>
        </div>
        <span className="crew-detail__hint">
          Default {list ? shown(setting.defaultValue).split('\n').join(', ') || 'none' : shown(setting.defaultValue)} · {changedLine(setting)}
        </span>
      </li>
    );
  }
  return (
    <li className="crew-settings__row">
      <div className="crew-detail__row">
        <label htmlFor={id}>
          <code>{setting.key}</code>
        </label>
        {flag && <input id={id} type="checkbox" checked={draft === 'true'} disabled={saving} onChange={(e) => setDraft(String(e.target.checked))} />}
        {list && <textarea id={id} rows={3} value={draft} disabled={saving} onChange={(e) => setDraft(e.target.value)} />}
        {!flag && !list && (
          <input id={id} inputMode={typeof setting.defaultValue === 'number' ? 'numeric' : undefined} value={draft} disabled={saving} onChange={(e) => setDraft(e.target.value)} />
        )}
        <button type="button" disabled={saving || unchanged} onClick={save} aria-label={`Save ${setting.key}`}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" disabled={saving || setting.updatedAt === null} onClick={() => void send(null)} aria-label={`Reset ${setting.key}`}>
          Reset
        </button>
      </div>
      <span className="crew-detail__hint">
        Default {list ? shown(setting.defaultValue).split('\n').join(', ') || 'none' : shown(setting.defaultValue)} · {changedLine(setting)}
      </span>
      {error && (
        <div className="crew-detail__error" role="alert">
          {error}
        </div>
      )}
    </li>
  );
};

/** The Hub's live settings for one scope, editable inline unless adminOnly and the Hub did not say admin; nothing when it serves none. */
export const SettingsList: React.FC<{ scope: string; title: string; hint?: string; empty: string; api: LiveSettingsApi; adminOnly?: boolean }> = ({
  scope,
  title,
  hint,
  empty,
  api,
  adminOnly = false,
}) => {
  const { entries, admin, error } = useLiveSettings(api);
  if (error) {
    return (
      <section aria-label={title}>
        <h3>{title}</h3>
        <div className="crew-detail__error" role="alert">
          Couldn't read the settings: {error}
        </div>
      </section>
    );
  }
  if (!entries) return null;
  const mine = entries.filter((e) => e.scope === scope).sort((a, b) => a.key.localeCompare(b.key));
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {hint && <span className="crew-detail__hint">{hint}</span>}
      {mine.length === 0 ? (
        <p className="crew-detail__hint">{empty}</p>
      ) : (
        <ul className="crew-settings__list">
          {mine.map((s) => (
            <SettingRow key={`${s.key}:${s.updatedAt ?? 'default'}:${shown(s.value)}`} setting={s} api={api} editable={!adminOnly || admin} />
          ))}
        </ul>
      )}
    </section>
  );
};
