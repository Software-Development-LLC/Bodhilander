import { Database as BunDatabase } from 'bun:sqlite';
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'index-spec-'));
// Startup removes Crew's old folders, so point every place it looks at this temp dir.
const realLocalAppData = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = userData;
const realOs = { ...os };
// Startup edits ~/.claude, so it gets a home of its own until every test here is done.
const fakeOs = { ...realOs, homedir: () => userData };
mock.module('os', () => ({ ...fakeOs, default: fakeOs }));
afterAll(() => {
  mock.module('os', () => ({ ...realOs, default: realOs }));
  if (realLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = realLocalAppData;
  fs.rmSync(userData, { recursive: true, force: true });
});
const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
const stub: unknown = new Proxy(function () {}, {
  get: (_t, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => 0 : key === Symbol.iterator ? [][Symbol.iterator] : stub),
  apply: () => stub,
  construct: () => stub as object,
});
let ready: (() => void) | null = null;
const app = new Proxy(
  {
    whenReady: () => ({ then: (fn: () => void) => ((ready = fn), { catch: () => {} }) }),
    on: (event: string, fn: (...args: unknown[]) => void) => (handlers[event] ??= []).push(fn),
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
  } as Record<string | symbol, unknown>,
  { get: (t, key) => (key in t ? t[key] : stub) },
);
const ELECTRON = ['BrowserWindow', 'ipcMain', 'dialog', 'shell', 'crashReporter', 'Notification', 'screen', 'safeStorage', 'powerMonitor', 'nativeTheme', 'Menu', 'MenuItem', 'Tray', 'clipboard', 'nativeImage', 'net', 'session', 'webContents', 'protocol', 'globalShortcut', 'systemPreferences', 'autoUpdater', 'utilityProcess', 'MessageChannelMain', 'desktopCapturer', 'powerSaveBlocker', 'inAppPurchase', 'contentTracing', 'netLog', 'pushNotifications', 'TouchBar', 'ShareMenu', 'webFrameMain', 'contextBridge', 'ipcRenderer'];
const ipc: Record<string, (...args: unknown[]) => unknown> = {};
const ipcMain = new Proxy({ handle: (channel: string, fn: (...args: unknown[]) => unknown) => void (ipc[channel] = fn) } as Record<string | symbol, unknown>, {
  get: (t, key) => (key in t ? t[key] : stub),
});
let windowOpen: ((details: { url: string }) => unknown) | null = null;
const webContents = new Proxy({ setWindowOpenHandler: (fn: typeof windowOpen) => void (windowOpen = fn) } as Record<string | symbol, unknown>, {
  get: (t, key) => (key in t ? t[key] : stub),
});
const BrowserWindow = new Proxy(function () {}, {
  get: () => stub,
  construct: () => new Proxy({}, { get: (_t, key) => (key === 'webContents' ? webContents : stub) }),
});
const opened: string[] = [];
const shell = { openExternal: async (url: string) => void opened.push(url) };
const electron: Record<string, unknown> = { app, ...Object.fromEntries(ELECTRON.map((k) => [k, stub])), ipcMain, BrowserWindow, shell };
mock.module('electron', () => ({ ...electron, default: electron }));
mock.module('electron-log', () => ({ default: stub }));
mock.module('node-pty', () => ({ spawn: stub }));
class MemoryDb extends BunDatabase {
  constructor() {
    super(':memory:');
  }
  pragma(sql: string) {
    return this.query(`PRAGMA ${sql}`).all();
  }
}
mock.module('better-sqlite3', () => ({ default: MemoryDb }));
mock.module('sodium-native', () => ({ default: stub }));
describe('the main process', () => {
  // The first import loads the whole main process, which a cold Windows runner can take seconds over.
  test('window.open in the main window never creates an Electron window', async () => {
    await import('../index');
    if (!windowOpen) ready?.();
    opened.length = 0;
    expect(windowOpen?.({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(windowOpen?.({ url: 'about:blank' })).toEqual({ action: 'deny' });
    expect(opened).toEqual(['https://example.com/']);
  }, 30_000);

  test('shell:openExternal opens web links and nothing else', async () => {
    await import('../index');
    opened.length = 0;
    for (const url of ['https://example.com/', 'file:///etc/passwd']) await ipc['shell:openExternal']({}, url);
    expect(opened).toEqual(['https://example.com/']);
  });
});
