import { afterAll, describe, expect, test, mock } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The resolution order is the whole contract: preference beats env beats
 * default. A mutable fake preferences store lets one test walk a value down
 * all three rungs deterministically, with no real database in the room.
 */
const store: Record<string, string | null> = {};
const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-config-'));
mock.module('electron', () => ({ app: { isPackaged: false, getAppPath: () => appRoot } }));
mock.module('../../repositories/preferences', () => ({
  getPreference: (key: string) => store[key] ?? null,
}));

// Imported after the mock is registered so its `getPreference` binding is the fake.
const machine = await import('../machine-config');

function clearEnv() {
  for (const k of ['BODHI_CLAUDE', 'BODHI_GH', 'BODHI_PYTHON', 'BODHI_APPROVERS', 'BODHI_ROOT']) {
    delete process.env[k];
  }
  for (const k of Object.keys(store)) delete store[k];
}

describe('machine config resolution', () => {
  test('a preference beats the env var beats the built-in default', () => {
    clearEnv();
    // default
    expect(machine.claudePath()).toBe('claude');
    // env over default
    process.env.BODHI_CLAUDE = '/env/claude';
    expect(machine.claudePath()).toBe('/env/claude');
    // preference over env
    store['runEngine.claudePath'] = '/pref/claude';
    expect(machine.claudePath()).toBe('/pref/claude');
    clearEnv();
  });

  test('a blank preference falls through to env, and a blank env to default', () => {
    clearEnv();
    store['runEngine.ghPath'] = '   ';
    expect(machine.ghPath()).toBe('gh');
    process.env.BODHI_GH = '';
    expect(machine.ghPath()).toBe('gh');
    process.env.BODHI_GH = '/env/gh';
    expect(machine.ghPath()).toBe('/env/gh');
    clearEnv();
  });

  test.skipIf(process.platform === 'win32')('the gh the engine runs is absolute, found off PATH when launchd left Homebrew out', () => {
    clearEnv();
    const found = (...files: string[]) => (f: string) => files.includes(f);
    expect(machine.ghBin('/usr/bin:/bin', 'darwin', found('/opt/homebrew/bin/gh'))).toBe('/opt/homebrew/bin/gh');
    expect(machine.ghBin('/custom/bin:/usr/bin', 'darwin', found('/custom/bin/gh', '/opt/homebrew/bin/gh'))).toBe('/custom/bin/gh');
    expect(machine.ghBin('/usr/bin', 'darwin', found())).toBe('gh');
    process.env.BODHI_GH = '/env/gh';
    expect(machine.ghBin('/usr/bin', 'darwin', found('/opt/homebrew/bin/gh'))).toBe('/env/gh');
    clearEnv();
    expect(machine.ghBin('C:\\bin', 'win32', found('/opt/homebrew/bin/gh'))).toBe('gh');
  });

  test.skipIf(process.platform === 'win32')('the gh the engine runs is never the Crew shim, even first on PATH', () => {
    clearEnv();
    const shim = path.join(appRoot, 'resources', 'crew', 'gh-shim');
    const found = (f: string) => f === path.join(shim, 'gh') || f === '/opt/homebrew/bin/gh';
    expect(machine.ghBin(`${shim}:/usr/bin`, 'darwin', found)).toBe('/opt/homebrew/bin/gh');
  });

  test('approvers split, trim, and drop empties from either source', () => {
    clearEnv();
    expect(machine.approvers()).toEqual([]);
    process.env.BODHI_APPROVERS = 'alice, bob ,, carol';
    expect(machine.approvers()).toEqual(['alice', 'bob', 'carol']);
    store['runEngine.approvers'] = 'dave';
    expect(machine.approvers()).toEqual(['dave']);
    clearEnv();
  });

  test('the prepare paths are null when unset, with bodhiRoot honouring BODHI_ROOT', () => {
    clearEnv();
    expect(machine.harnessPath()).toBeNull();
    expect(machine.bodhiRoot()).toBeNull();
    expect(machine.initiativesRoot()).toBeNull();
    process.env.BODHI_ROOT = 'C:/work/repos';
    expect(machine.bodhiRoot()).toBe('C:/work/repos');
    store['runEngine.harnessPath'] = 'C:/harness';
    expect(machine.harnessPath()).toBe('C:/harness');
    clearEnv();
  });

  test('permission posture defaults to manual, honours a valid value, and rejects an unknown one', () => {
    clearEnv();
    delete process.env.BODHI_PERMISSION_POSTURE;
    expect(machine.permissionPosture()).toBe('manual');
    store['runEngine.permissionPosture'] = 'bypass';
    expect(machine.permissionPosture()).toBe('bypass');
    store['runEngine.permissionPosture'] = 'denyOnPrompt';
    expect(machine.permissionPosture()).toBe('denyOnPrompt');
    // An unrecognized value never loosens the posture — it falls back to manual.
    store['runEngine.permissionPosture'] = 'yolo';
    expect(machine.permissionPosture()).toBe('manual');
    clearEnv();
    delete process.env.BODHI_PERMISSION_POSTURE;
  });
});

afterAll(() => fs.rmSync(appRoot, { recursive: true, force: true }));
