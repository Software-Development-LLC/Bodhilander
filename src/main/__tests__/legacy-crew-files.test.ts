import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));
const { crewDistroDir, crewLeftoverDirs, removeLegacyCrewFiles, unregisterBodhiCrew } = await import('../legacy-crew-files');

function prefs(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial };
  return { store, getPref: (k: string) => store[k] ?? null, setPref: (k: string, v: string) => void (store[k] = v) };
}

describe('crew folders', () => {
  test('app data holds crew and crew-knowledge; the distro folder is named on its own', () => {
    expect(crewLeftoverDirs('/ud')).toEqual([path.join('/ud', 'crew'), path.join('/ud', 'crew-knowledge')]);
    expect(crewDistroDir('C:/la')).toBe(path.join('C:/la', 'Bodhilander', 'crew'));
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
      dirs: ['/ud/crew'],
      distroDir: '/la/crew',
      ...prefs(),
      unregisterDistro: async () => (order.push('unregister'), 'done'),
      rm: async (d) => void order.push(`rm ${d}`),
    });
    expect(order).toEqual(['unregister', 'rm /ud/crew', 'rm /la/crew']);
  });

  test('a failed unregister keeps the distro folder and retries next launch', async () => {
    const p = prefs();
    const removed: string[] = [];
    const deps = { dirs: ['/ud/crew'], distroDir: '/la/crew', ...p, rm: async (d: string) => void removed.push(d) };
    await removeLegacyCrewFiles({ ...deps, unregisterDistro: async () => 'failed' as const });
    expect(removed).toEqual(['/ud/crew']);
    expect(p.store.legacyCrewFilesRemoved).toBeUndefined();
    await removeLegacyCrewFiles({ ...deps, unregisterDistro: async () => 'done' as const });
    expect(removed).toEqual(['/ud/crew', '/ud/crew', '/la/crew']);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
  });

  test('gives up after three launches and tells the user once what is left', async () => {
    const p = prefs();
    const told: string[][] = [];
    const rm = mock(async () => {
      throw new Error('EBUSY');
    });
    const deps = { dirs: ['/locked'], ...p, rm, notifyGaveUp: (left: string[]) => void told.push(left) };
    for (let launch = 1; launch <= 4; launch++) await removeLegacyCrewFiles(deps);
    expect(rm).toHaveBeenCalledTimes(3);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
    expect(told).toEqual([['/locked']]);
  });
});

describe('unregisterBodhiCrew', () => {
  const withDisk = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-distro-'));
    fs.writeFileSync(path.join(root, 'ext4.vhdx'), '');
    return root;
  };
  const runner = (codes: Record<string, number | null>) => {
    const calls: string[] = [];
    const run = async (exe: string) => (calls.push(exe), exe in codes ? codes[exe] : 1);
    return { calls, run };
  };

  test('runs nothing when no distro disk is left', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-distro-'));
    const r = runner({});
    expect(await unregisterBodhiCrew(root, r.run)).toBe('absent');
    expect(await unregisterBodhiCrew(path.join(root, 'missing'), r.run)).toBe('absent');
    expect(r.calls).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['unregister succeeds', { 'wsl.exe': 0 }, 'done', ['wsl.exe']],
    ['WSL is not installed', { 'wsl.exe': null }, 'absent', ['wsl.exe']],
    ['unregister fails and BodhiCrew is still registered', { 'wsl.exe': 1, 'reg.exe': 0 }, 'failed', ['wsl.exe', 'reg.exe']],
    ['unregister fails and no distro names BodhiCrew', { 'wsl.exe': 1, 'reg.exe': 1 }, 'absent', ['wsl.exe', 'reg.exe']],
  ] as const)('%s', async (_name, codes, want, calls) => {
    const root = withDisk();
    const r = runner(codes);
    expect(await unregisterBodhiCrew(root, r.run)).toBe(want);
    expect(r.calls).toEqual([...calls]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
