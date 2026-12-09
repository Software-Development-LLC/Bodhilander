import React, { useEffect, useState } from 'react';
import type { CrewEditResult, CrewSkillFile } from '../../../shared/types';

export interface SkillsApi {
  getSkillFiles(hireId: string): Promise<CrewSkillFile[] | null>;
  saveSkillFiles(hireId: string, files: CrewSkillFile[]): Promise<CrewEditResult>;
}

const sameFiles = (a: CrewSkillFile[], b: CrewSkillFile[]): boolean =>
  a.length === b.length && a.every((f, i) => f.path === b[i].path && f.content === b[i].content);

/** The files of the hire's pinned skill bundle; saving makes a new bundle and pins it. */
export const SkillsEditor: React.FC<{ hireId: string; pinnedHash: string; api: SkillsApi; onSaved(): Promise<void> }> = ({ hireId, pinnedHash, api, onSaved }) => {
  const [saved, setSaved] = useState<CrewSkillFile[] | null | undefined>(undefined);
  const [files, setFiles] = useState<CrewSkillFile[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [newPath, setNewPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setSaved(undefined);
    api.getSkillFiles(hireId).then(
      (read) => {
        if (!live) return;
        setSaved(read);
        setFiles(read ?? []);
        setOpen(read?.[0]?.path ?? null);
      },
      (err) => live && (setSaved(null), setError(err instanceof Error ? err.message : String(err))),
    );
    return () => {
      live = false;
    };
  }, [api, hireId, pinnedHash]);

  const shown = files.find((f) => f.path === open) ?? null;
  const add = () => {
    const path = newPath.trim().replace(/^\/+/, '');
    if (!path) return;
    if (files.some((f) => f.path === path)) return setError(`"${path}" is already a skill file.`);
    setFiles([...files, { path, content: '' }]);
    setOpen(path);
    setNewPath('');
    setError(null);
  };
  const remove = (path: string) => {
    const left = files.filter((f) => f.path !== path);
    setFiles(left);
    setOpen(left[0]?.path ?? null);
  };
  const save = async () => {
    setSaving(true);
    setError(null);
    setNote(null);
    try {
      const r = await api.saveSkillFiles(hireId, files);
      if (r.ok) {
        setNote('Skills saved. They take effect on the next run.');
        await onSaved();
      } else setError(r.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Skills">
      <h3>Skills</h3>
      {saved === undefined && <p className="crew-detail__hint">Reading skill files…</p>}
      {saved === null && !error && <p className="crew-detail__hint">The pinned skill bundle hasn't reached this machine, so its files can't be edited here yet.</p>}
      {saved && (
        <>
          {files.length === 0 ? (
            <p className="crew-detail__hint">No skill files. Add one below.</p>
          ) : (
            <div className="crew-detail__row" role="tablist" aria-label="Skill files">
              {files.map((f) => (
                <button key={f.path} type="button" role="tab" aria-selected={f.path === open} className={f.path === open ? 'crew-detail__tab--on' : undefined} onClick={() => setOpen(f.path)}>
                  {f.path}
                </button>
              ))}
            </div>
          )}
          {shown && (
            <>
              <textarea
                className="crew-detail__job"
                aria-label={`Skill file ${shown.path}`}
                rows={10}
                value={shown.content}
                disabled={saving}
                onChange={(e) => setFiles(files.map((f) => (f.path === shown.path ? { ...f, content: e.target.value } : f)))}
              />
              <button type="button" disabled={saving} onClick={() => remove(shown.path)}>
                Remove {shown.path}
              </button>
            </>
          )}
          <div className="crew-detail__row">
            <input aria-label="New skill file path" placeholder="my-skill/SKILL.md" value={newPath} disabled={saving} onChange={(e) => setNewPath(e.target.value)} />
            <button type="button" disabled={saving || !newPath.trim()} onClick={add}>
              Add file
            </button>
          </div>
          <div className="crew-detail__row">
            <button type="button" disabled={saving || files.length === 0 || sameFiles(files, saved)} onClick={() => void save()}>
              {saving ? 'Saving…' : 'Save skills'}
            </button>
          </div>
          <span className="crew-detail__hint">Saving makes a new skill bundle for this hire alone and pins it.</span>
        </>
      )}
      {note && <output className="crew-detail__hint">{note}</output>}
      {error && (
        <div className="crew-detail__error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
};
