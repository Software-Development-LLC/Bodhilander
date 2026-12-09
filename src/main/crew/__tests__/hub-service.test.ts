import { describe, expect, mock, test } from 'bun:test';
import { crewDb } from './crew-db';

const prefs = new Map<string, string>();
const powerHandlers: Record<string, (() => void)[]> = {};
const appHandlers: Record<string, (() => void)[]> = {};
const sockets: { url: string; closed: boolean }[] = [];
const { db } = crewDb();

const app = { isPackaged: true, on: (e: string, cb: () => void) => (appHandlers[e] ??= []).push(cb) };
mock.module('electron', () => ({
  app,
  powerMonitor: { on: (e: string, cb: () => void) => (powerHandlers[e] ??= []).push(cb) },
  shell: { openExternal: async () => {} },
}));
mock.module('electron-log', () => ({ default: { warn: () => {}, info: () => {}, error: () => {} } }));
mock.module('ws', () => ({
  WebSocket: class {
    constructor(url: string) {
      sockets.push({ url, closed: false });
    }
    on() {}
    send() {}
    close() {
      sockets[sockets.length - 1].closed = true;
    }
  },
}));
mock.module('../../database', () => ({ getDatabase: () => db }));
mock.module('../../repositories/preferences', () => ({
  getPreference: (k: string) => prefs.get(k) ?? null,
  setPreference: (k: string, v: string) => prefs.set(k, v),
  deletePreference: (k: string) => prefs.delete(k),
}));
mock.module('../../api/relay/relay-identity', () => ({
  ensureIdentity: () => ({ ed25519Pub: 'ED', x25519Pub: 'X' }),
  signWithIdentity: () => Buffer.from('s'),
}));

const { crewHubUrl, newLinkFlow, restartCrewHub, startCrewHub, stopCrewHub } = await import('../hub-service');
const { githubTrust } = await import('../github-trust');
const { liveSettings } = await import('../live-settings');
import * as os from 'os';

describe('the app Crew connection', () => {
  test('a packaged build talks to production whatever crew.hubUrl says; an unpackaged one takes the override', () => {
    expect(crewHubUrl()).toBe('https://crew.gobodhi.com');
    prefs.set('crew.hubUrl', 'https://h.example');
    expect(crewHubUrl()).toBe('https://crew.gobodhi.com');
    app.isPackaged = false;
    expect(crewHubUrl()).toBe('https://h.example');
    app.isPackaged = true;
    prefs.delete('crew.hubUrl');
  });

  test('an unlinked machine opens nothing; a linked one connects, wires resume and quit', () => {
    const hub = startCrewHub();
    expect(sockets).toEqual([]);
    prefs.set('crew.machineId', '44444444-4444-4444-8444-444444444444');
    expect(startCrewHub()).toBe(hub);
    expect(sockets.map((s) => s.url)).toEqual(['wss://crew.gobodhi.com/ws']);
    let resumed = 0;
    const original = hub.onResume.bind(hub);
    hub.onResume = () => {
      resumed += 1;
      original();
    };
    for (const cb of powerHandlers.resume ?? []) cb();
    expect(resumed).toBe(1);
    stopCrewHub();
    expect(sockets[0].closed).toBe(true);
  });

  test('a changed crew.hubUrl or a new link starts a fresh connection', () => {
    app.isPackaged = false;
    const first = startCrewHub();
    prefs.set('crew.hubUrl', 'https://other.example');
    const moved = startCrewHub();
    expect(moved).not.toBe(first);
    expect(moved.hubUrl).toBe('https://other.example');
    expect(sockets.at(-2)?.closed).toBe(true);
    expect(sockets.at(-1)?.url).toBe('wss://other.example/ws');
    const relinked = (newLinkFlow() as unknown as { deps: { connect: () => unknown } }).deps.connect();
    expect(relinked).not.toBe(moved);
    expect(sockets.at(-2)?.closed).toBe(true);
    let resumed = 0;
    (relinked as { onResume: () => void }).onResume = () => {
      resumed += 1;
    };
    for (const cb of powerHandlers.resume ?? []) cb();
    expect(resumed).toBe(1);
    expect(powerHandlers.resume).toHaveLength(1);
    prefs.delete('crew.hubUrl');
    stopCrewHub();
    app.isPackaged = true;
  });

    test('the link request names the machine as the relay does, else by host name', () => {
    const nameOf = () => (newLinkFlow() as unknown as { deps: { name: string } }).deps.name;
    expect(nameOf()).toBe(os.hostname());
    prefs.set('relay.machineName', '  Studio  ');
    expect(nameOf()).toBe('Studio');
    prefs.set('relay.machineName', '   ');
    expect(nameOf()).toBe(os.hostname());
  });

  test("a new Hub or a new link starts with none of the last Hub's trust, settings or admin flag", () => {
    for (const next of [restartCrewHub, () => (prefs.set('crew.hubUrl', 'https://other.example'), (app.isPackaged = false), startCrewHub())]) {
      githubTrust.applyTrust({ cleanRepos: ['software-development-llc/app'], at: Date.now() });
      liveSettings.apply({ entries: [], at: Date.now(), admin: true });
      next();
      expect(githubTrust.isClean('software-development-llc/app')).toBe(false);
      expect(liveSettings.isAdmin()).toBe(false);
      expect(liveSettings.received()).toBe(false);
    }
    app.isPackaged = true;
    prefs.delete('crew.hubUrl');
    stopCrewHub();
  });
});
