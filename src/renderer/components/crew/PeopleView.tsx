import React, { useCallback, useEffect, useState } from 'react';
import type { CrewEditResult, CrewHireSummary, CrewPeople, CrewPerson, CrewPersonInput } from '../../../shared/types';
import './Crew.css';

export interface PeopleApi {
  listPeople(): Promise<CrewPeople>;
  writePerson(personId: string | null, input: CrewPersonInput): Promise<CrewEditResult>;
  listHires(): Promise<CrewHireSummary[]>;
}

const windowApi = (): PeopleApi => ({
  listPeople: () => window.electronAPI.crewListPeople(),
  writePerson: (personId, input) => window.electronAPI.crewWritePerson(personId, input),
  listHires: () => window.electronAPI.crewListHires(),
});

export type ChartRow = { kind: 'person' | 'hire'; id: string; name: string; title: string; depth: number; owner: boolean };

/** People under their managers, each person's hires under them, and each hire's reports under it; anyone unplaced starts a tree. */
export function orgChart(people: CrewPerson[], allHires: CrewHireSummary[], ownerId: string | null): ChartRow[] {
  const hires = allHires.filter((h) => h.activity !== 'let-go');
  const rows: ChartRow[] = [];
  const placed = new Set<string>();
  const personIds = new Set(people.map((p) => p.id));
  const hireIds = new Set(hires.map((h) => h.hireId));
  const byName = <T extends { name: string }>(list: T[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));
  const visitHire = (h: CrewHireSummary, depth: number) => {
    if (placed.has(h.hireId)) return;
    placed.add(h.hireId);
    rows.push({ kind: 'hire', id: h.hireId, name: h.name, title: h.roleId, depth, owner: false });
    for (const r of byName(hires.filter((x) => x.leadHireId === h.hireId))) visitHire(r, depth + 1);
  };
  const visitPerson = (p: CrewPerson, depth: number) => {
    if (placed.has(p.id)) return;
    placed.add(p.id);
    rows.push({ kind: 'person', id: p.id, name: p.name, title: p.title, depth, owner: p.id === ownerId });
    for (const h of byName(hires.filter((x) => x.reportsToPersonId === p.id && !x.leadHireId))) visitHire(h, depth + 1);
    for (const r of byName(people.filter((x) => x.managerId === p.id))) visitPerson(r, depth + 1);
  };
  for (const p of byName(people.filter((x) => !x.managerId || !personIds.has(x.managerId)))) visitPerson(p, 0);
  for (const p of byName(people)) visitPerson(p, 0);
  const rootHire = (h: CrewHireSummary) => (!h.leadHireId || !hireIds.has(h.leadHireId)) && (!h.reportsToPersonId || !personIds.has(h.reportsToPersonId));
  for (const h of byName(hires.filter(rootHire))) visitHire(h, 0);
  for (const h of byName(hires)) visitHire(h, 0);
  return rows;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const blank = (): CrewPersonInput => ({ name: '', githubLogin: null, aliases: [], title: '', about: '', responsibilities: '', workingHours: null, timezone: '', managerId: null, email: '' });
const inputOf = (p: CrewPerson): CrewPersonInput => ({
  name: p.name, githubLogin: p.githubLogin, aliases: p.aliases, title: p.title, about: p.about, responsibilities: p.responsibilities, workingHours: p.workingHours, timezone: p.timezone, managerId: p.managerId, email: '',
});
const NEW = 'new';
const DEFAULT_HOURS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

const PersonForm: React.FC<{
  person: CrewPerson | null;
  people: CrewPerson[];
  onSave(input: CrewPersonInput): Promise<string | null>;
  onCancel(): void;
}> = ({ person, people, onSave, onCancel }) => {
  const [draft, setDraft] = useState<CrewPersonInput>(person ? inputOf(person) : blank());
  const [aliases, setAliases] = useState((person?.aliases ?? []).join(', '));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (key: 'name' | 'title' | 'about' | 'responsibilities' | 'timezone') => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setDraft({ ...draft, [key]: e.target.value });
  const hours = draft.workingHours;
  const setHours = (next: Partial<NonNullable<CrewPersonInput['workingHours']>>) => hours && setDraft({ ...draft, workingHours: { ...hours, ...next } });
  const toggleDay = (d: number) => hours && setHours({ days: hours.days.includes(d) ? hours.days.filter((x) => x !== d) : [...hours.days, d] });
  const save = async () => {
    setSaving(true);
    const failed = await onSave({ ...draft, aliases: aliases.split(',').map((a) => a.trim()).filter(Boolean) });
    setSaving(false);
    setError(failed);
  };
  const managers = people.filter((p) => p.id !== person?.id);
  return (
    <fieldset className="crew-people__form" aria-label={person ? `Edit ${person.name}` : 'Add a person'}>
      <label>
        {'Name '}
        <input value={draft.name} onChange={set('name')} />
      </label>
      <label>
        {'Title '}
        <input value={draft.title} onChange={set('title')} placeholder="Engineering lead" />
      </label>
      <label>
        {'Reports to '}
        <select value={draft.managerId ?? ''} onChange={(e) => setDraft({ ...draft, managerId: e.target.value || null })}>
          <option value="">No one</option>
          {managers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {'GitHub username '}
        <input value={draft.githubLogin ?? ''} onChange={(e) => setDraft({ ...draft, githubLogin: e.target.value || null })} placeholder="Not a member" />
      </label>
      <label>
        {'Email '}
        <input type="email" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} placeholder={person ? 'Unchanged' : 'Matches their Teams sign-in'} />
      </label>
      <label>
        {'Other names '}
        <input value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder="Comma separated" />
      </label>
      <label>
        {'About '}
        <textarea className="crew-detail__job" value={draft.about} onChange={set('about')} rows={2} />
      </label>
      <label>
        {'Responsible for '}
        <textarea className="crew-detail__job" value={draft.responsibilities} onChange={set('responsibilities')} rows={2} />
      </label>
      <label>
        {'Time zone '}
        <input value={draft.timezone} onChange={set('timezone')} placeholder="America/New_York" />
      </label>
      <div className="crew-detail__row">
        <label>
          <input type="checkbox" checked={hours !== null} onChange={(e) => setDraft({ ...draft, workingHours: e.target.checked ? DEFAULT_HOURS : null })} />
          {' Set working hours'}
        </label>
      </div>
      {hours && (
        <fieldset className="crew-detail__row crew-people__hours" aria-label="Working hours">
          {DAYS.map((name, d) => (
            <label key={name}>
              <input type="checkbox" checked={hours.days.includes(d)} onChange={() => toggleDay(d)} />
              {name}
            </label>
          ))}
          <input aria-label="Start" type="time" value={hours.start} onChange={(e) => setHours({ start: e.target.value })} />
          <input aria-label="End" type="time" value={hours.end} onChange={(e) => setHours({ end: e.target.value })} />
        </fieldset>
      )}
      <div className="crew-detail__row">
        <button type="button" onClick={() => void save()} disabled={saving}>
          {person ? 'Save person' : 'Add person'}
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

/** The owner's org: people and the hires that report to them, and the form that adds or edits a person. */
export const PeopleView: React.FC<{ api?: PeopleApi }> = ({ api: given }) => {
  const [api] = useState(() => given ?? windowApi());
  const [directory, setDirectory] = useState<CrewPeople | undefined>(undefined);
  const [hires, setHires] = useState<CrewHireSummary[]>([]);
  /** A person's id, NEW for the add form, or null when no form is open. */
  const [editing, setEditing] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [people, list] = await Promise.all([api.listPeople(), api.listHires()]);
      setDirectory(people);
      setHires(list);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) return <div className="crew-detail crew-detail__error" role="alert">Couldn't read the directory: {loadError}</div>;
  if (directory === undefined) return <div className="crew-detail">Loading…</div>;
  if (directory === null) return <div className="crew-detail">People appear here once Crew Hub serves a directory.</div>;

  const save = async (personId: string | null, input: CrewPersonInput): Promise<string | null> => {
    try {
      const r = await api.writePerson(personId, input);
      if (!r.ok) return r.error;
      setEditing(null);
      setMessage(personId ? `Saved ${input.name}.` : `Added ${input.name}.`);
      await load();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const editedPerson = editing && editing !== NEW ? (directory.people.find((p) => p.id === editing) ?? null) : null;

  return (
    <div className="crew-detail">
      <h2>People</h2>
      <div className="crew-detail__state">Who your hires work with. Hires read this in every run.</div>
      {message && <output className="crew-detail__hint">{message}</output>}
      <section>
        <h3>Org chart</h3>
        <ul aria-label="Org chart" className="crew-people__chart">
          {orgChart(directory.people, hires, directory.ownerId).map((row) => (
            <li key={`${row.kind}:${row.id}`} className={`crew-people__${row.kind}`} style={{ paddingLeft: row.depth * 16 }}>
              {row.kind === 'person' ? (
                <button type="button" className="crew-people__name" onClick={() => setEditing(row.id)}>
                  {row.name}
                </button>
              ) : (
                <span className="crew-people__name">{row.name}</span>
              )}
              <span className="crew-detail__hint">
                {[row.title, row.kind === 'hire' ? 'hire' : '', row.owner ? 'you' : ''].filter(Boolean).join(' · ')}
              </span>
            </li>
          ))}
        </ul>
        {editing === null && (
          <div className="crew-detail__row">
            <button type="button" onClick={() => setEditing(NEW)}>
              Add a person
            </button>
          </div>
        )}
      </section>
      {editing !== null && (
        <section>
          <h3>{editedPerson ? editedPerson.name : 'New person'}</h3>
          <PersonForm
            key={editing}
            person={editedPerson}
            people={directory.people}
            onSave={(input) => save(editedPerson?.id ?? null, input)}
            onCancel={() => setEditing(null)}
          />
        </section>
      )}
    </div>
  );
};
