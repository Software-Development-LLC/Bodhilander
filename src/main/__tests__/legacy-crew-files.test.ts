import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));
const { crewLeftoverDirs, removeLegacyCrewFiles, unregisterBodhiCrew } = await import('../legacy-crew-files');

function prefs(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial };
  return { store, getPref: (k: string) => store[k] ?? null, setPref: (k: string, v: string) => void (store[k] = v) };
}

describe('crewLeftoverDirs', () => {
  test('adds the Windows folder only when LOCALAPPDATA is set', () => {
    expect(crewLeftoverDirs('/ud', undefined)).toEqual([path.join('/ud', 'crew'), path.join('/ud', 'crew-knowledge')]);
    expect(crewLeftoverDirs('/ud', 'C:/la')).toContain(path.join('C:/la', 'Bodhilander', 'crew'));
  });
});

describe('removeLegacyCrewFiles', () => {
  test('removes the folders, marks done, and never runs again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leftovers-'));
    fs.mkdirSync(path.join(root, 'crew', 'h1', 'repos'), { recursive: true });
    fs.writeFileSync(path.join(root, 'crew', 'h1', 'repos', 'notes.md'), 'x');
    const p = prefs();
    await removeLegacyCrewFiles({ dirs: [path.join(root, 'crew'), path.join(root, 'never-made')], ...p });
    expect(fs.readdirSync(root)).toEqual([]);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
    const rm = mock(async () => {});
    await removeLegacyCrewFiles({ dirs: ['/x'], ...p, rm });
    expect(rm).not.toHaveBeenCalled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('unregisters the distro before deleting the folder holding its disk', async () => {
    const order: string[] = [];
    await removeLegacyCrewFiles({
      dirs: ['/la/crew'],
      ...prefs(),
      unregisterDistro: async () => (order.push('unregister'), 'done'),
      rm: async (d) => void order.push(`rm ${d}`),
    });
    expect(order).toEqual(['unregister', 'rm /la/crew']);
  });

  test('a failed unregister keeps the distro folder and retries next launch', async () => {
    const p = prefs();
    const removed: string[] = [];
    const deps = { dirs: ['/ud/crew', '/la/crew'], distroDir: '/la/crew', ...p, rm: async (d: string) => void removed.push(d) };
    await removeLegacyCrewFiles({ ...deps, unregisterDistro: async () => 'failed' as const });
    expect(removed).toEqual(['/ud/crew']);
    expect(p.store.legacyCrewFilesRemoved).toBeUndefined();
    await removeLegacyCrewFiles({ ...deps, unregisterDistro: async () => 'done' as const });
    expect(removed).toEqual(['/ud/crew', '/ud/crew', '/la/crew']);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
  });

  test('unregisterBodhiCrew runs nothing when no distro disk is left', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-distro-'));
    fs.mkdirSync(path.join(root, 'backup'));
    expect(await unregisterBodhiCrew(root)).toBe('absent');
    expect(await unregisterBodhiCrew(path.join(root, 'missing'))).toBe('absent');
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a locked folder is retried on later launches, then given up after three', async () => {
    const p = prefs();
    const rm = mock(async () => {
      throw new Error('EBUSY');
    });
    for (let launch = 1; launch <= 4; launch++) await removeLegacyCrewFiles({ dirs: ['/locked'], ...p, rm });
    expect(rm).toHaveBeenCalledTimes(3);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
  });
});
