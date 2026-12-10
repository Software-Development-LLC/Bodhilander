import { describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

mock.module('electron-log', () => ({ default: { info() {}, warn() {}, error() {} } }));
const { crewDistroDir, crewDistroDirFor, crewLeftoverDirs, describeCrewLeftovers, removeLegacyCrewFiles, unregisterBodhiCrew } = await import('../legacy-crew-files');

function prefs(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial };
  return { store, getPref: (k: string) => store[k] ?? null, setPref: (k: string, v: string) => void (store[k] = v) };
}

describe('crew folders', () => {
  test('app data holds crew and crew-knowledge; the distro folder is named on its own', () => {
    expect(crewLeftoverDirs('/ud')).toEqual([path.join('/ud', 'crew'), path.join('/ud', 'crew-knowledge')]);
    expect(crewDistroDir('C:/la')).toBe(path.join('C:/la', 'Bodhilander', 'crew'));
  });

  test('only Windows has a distro folder, under userData when LOCALAPPDATA is unset', () => {
    expect(crewDistroDirFor('win32', 'C:/la', 'C:/ud')).toBe(crewDistroDir('C:/la'));
    expect(crewDistroDirFor('win32', undefined, 'C:/ud')).toBe(crewDistroDir('C:/ud'));
    expect(crewDistroDirFor('darwin', '/la', '/ud')).toBeUndefined();
  });
});

const yes = async () => 'delete' as const;

describe('removeLegacyCrewFiles', () => {
  test('asks, removes what is there, marks done, and never runs again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leftovers-'));
    fs.mkdirSync(path.join(root, 'crew', 'h1', 'repos'), { recursive: true });
    fs.writeFileSync(path.join(root, 'crew', 'h1', 'repos', 'notes.md'), 'x');
    const p = prefs();
    const asked: string[][] = [];
    const confirm = async (present: string[]) => (asked.push(present), 'delete' as const);
    await removeLegacyCrewFiles({ dirs: [path.join(root, 'crew'), path.join(root, 'never-made')], ...p, confirm });
    expect(asked).toEqual([[path.join(root, 'crew')]]);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
    const rm = mock(async () => {});
    await removeLegacyCrewFiles({ dirs: ['/x'], ...p, exists: async () => true, rm, confirm });
    expect(rm).not.toHaveBeenCalled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('with nothing on disk it never asks and marks done', async () => {
    const p = prefs();
    const confirm = mock(yes);
    await removeLegacyCrewFiles({ dirs: ['/ud/crew'], ...p, exists: async () => false, confirm });
    expect(confirm).not.toHaveBeenCalled();
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
  });

  test('"Ask me later" deletes nothing and asks again next launch; "Keep them" stops asking', async () => {
    const p = prefs();
    const rm = mock(async () => {});
    const unregisterDistro = mock(async () => 'done' as const);
    const deps = { dirs: ['/ud/crew'], distroDir: '/la/crew', ...p, exists: async () => true, rm, unregisterDistro };
    await removeLegacyCrewFiles({ ...deps, confirm: async () => 'later' as const });
    expect(p.store.legacyCrewFilesRemoved).toBeUndefined();
    expect(p.store.legacyCrewFilesTries).toBeUndefined();
    await removeLegacyCrewFiles({ ...deps, confirm: async () => 'keep' as const });
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
    expect(rm).not.toHaveBeenCalled();
    expect(unregisterDistro).not.toHaveBeenCalled();
  });

  test('unregisters the distro before deleting the folder holding its disk', async () => {
    const order: string[] = [];
    await removeLegacyCrewFiles({
      dirs: ['/ud/crew'],
      distroDir: '/la/crew',
      ...prefs(),
      confirm: yes,
      exists: async () => true,
      unregisterDistro: async () => (order.push('unregister'), 'done'),
      rm: async (d) => void order.push(`rm ${d}`),
    });
    expect(order).toEqual(['unregister', 'rm /ud/crew', 'rm /la/crew']);
  });

  test('a failed unregister keeps the distro folder and retries next launch', async () => {
    const p = prefs();
    const removed: string[] = [];
    const deps = { dirs: ['/ud/crew'], distroDir: '/la/crew', ...p, confirm: yes, exists: async () => true, rm: async (d: string) => void removed.push(d) };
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
    const deps = { dirs: ['/locked'], ...p, confirm: yes, exists: async () => true, rm, notifyGaveUp: (left: string[]) => void told.push(left) };
    for (let launch = 1; launch <= 4; launch++) await removeLegacyCrewFiles(deps);
    expect(rm).toHaveBeenCalledTimes(3);
    expect(p.store.legacyCrewFilesRemoved).toBe('true');
    expect(told).toEqual([['/locked']]);
  });
});

describe('describeCrewLeftovers', () => {
  test('names the WSL distro only when its folder is there', () => {
    expect(describeCrewLeftovers(['/ud/crew'], undefined)).not.toContain('WSL');
    expect(describeCrewLeftovers(['/ud/crew'], '/la/crew')).not.toContain('WSL');
    expect(describeCrewLeftovers(['/ud/crew', '/la/crew'], '/la/crew')).toContain('BodhiCrew WSL distro');
  });
});

describe('unregisterBodhiCrew', () => {
  const withDisk = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-distro-'));
    fs.writeFileSync(path.join(root, 'ext4.vhdx'), '');
    return root;
  };
  type Answer = { code: number | null; out?: string };
  const runner = (answers: Record<string, Answer>) => {
    const calls: string[] = [];
    const run = async (exe: string) => {
      calls.push(exe);
      const a = answers[exe] ?? { code: 1 };
      return { code: a.code, out: a.out ?? '' };
    };
    return { calls, run };
  };
  const lxss = (...names: string[]) =>
    names.map((n, i) => `HKEY_CURRENT_USER\\...\\Lxss\\{${i}}\r\n    DistributionName    REG_SZ    ${n}\r\n`).join('\r\n');

  test('runs nothing when no distro disk is left', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-distro-'));
    const r = runner({});
    expect(await unregisterBodhiCrew(root, r.run)).toBe('absent');
    expect(await unregisterBodhiCrew(path.join(root, 'missing'), r.run)).toBe('absent');
    expect(r.calls).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['unregister succeeds', { 'wsl.exe': { code: 0 } }, 'done', ['wsl.exe']],
    ['WSL is not installed', { 'wsl.exe': { code: null } }, 'absent', ['wsl.exe']],
    ['unregister fails and BodhiCrew is still listed', { 'wsl.exe': { code: 1 }, 'reg.exe': { code: 0, out: lxss('Ubuntu', 'BodhiCrew') } }, 'failed', ['wsl.exe', 'reg.exe']],
    ['unregister fails and only other distros are listed', { 'wsl.exe': { code: 1 }, 'reg.exe': { code: 0, out: lxss('Ubuntu', 'BodhiCrew-old') } }, 'absent', ['wsl.exe', 'reg.exe']],
    ['unregister fails and reg.exe errors', { 'wsl.exe': { code: 1 }, 'reg.exe': { code: 1 } }, 'failed', ['wsl.exe', 'reg.exe']],
    ['unregister fails and reg.exe times out', { 'wsl.exe': { code: -1 }, 'reg.exe': { code: -1 } }, 'failed', ['wsl.exe', 'reg.exe']],
    ['unregister fails and reg.exe is missing', { 'wsl.exe': { code: 1 }, 'reg.exe': { code: null } }, 'failed', ['wsl.exe', 'reg.exe']],
  ] as const)('%s', async (_name, codes, want, calls) => {
    const root = withDisk();
    const r = runner(codes);
    expect(await unregisterBodhiCrew(root, r.run)).toBe(want);
    expect(r.calls).toEqual([...calls]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
