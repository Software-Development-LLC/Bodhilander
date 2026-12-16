/**
 * Bridge release (#514): which link "Download Bodhi Dojo" opens.
 * Run with: bun test src/main/__tests__/dojo-bridge.test.ts
 */
import { describe, expect, test } from 'bun:test';
import {
  DOJO_DOWNLOAD_PAGE,
  chooseDojoLink,
  dojoLink,
  dojoSystem,
  installerLink,
  onReleaseHost,
} from '../dojo-bridge';

const base = 'https://bodhidojoreleases.blob.core.windows.net/releases';
const win = `${base}/BodhiDojo-1.2.0-setup.exe`;
const dmg = `${base}/BodhiDojo-1.2.0.dmg`;
const hash = 'a'.repeat(64);
const listing = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: '1.2.0',
    file: 'BodhiDojo-1.2.0-setup.exe',
    size: 10,
    sha256: hash,
    url: win,
    mac: { file: 'BodhiDojo-1.2.0.dmg', size: 10, sha256: hash, url: dmg },
    ...over,
  });
const stable = `${base}/stable.json`;
const beta = `${base}/beta.json`;

describe('the file for this system', () => {
  test('Windows gets the installer and a Mac the disk image', () => {
    expect(installerLink(listing(), 'windows', stable)).toBe(win);
    expect(installerLink(listing(), 'mac', stable)).toBe(dmg);
  });

  test('a system Dojo has no installer for gets none', () => {
    expect(dojoSystem('linux')).toBeNull();
    expect(installerLink(listing(), null, stable)).toBeNull();
    expect(dojoSystem('win32')).toBe('windows');
    expect(dojoSystem('darwin')).toBe('mac');
  });

  test('a file with nothing for the system gives none', () => {
    expect(installerLink(JSON.stringify({ version: '1.2.0', file: 'BodhiDojo-1.2.0-setup.exe', url: win }), 'mac', stable)).toBeNull();
    expect(installerLink(listing({ file: 'BodhiDojo-1.2.0.dmg' }), 'windows', stable)).toBeNull();
    expect(installerLink(listing({ mac: { file: 'BodhiDojo-1.2.0-setup.exe', url: win } }), 'mac', stable)).toBeNull();
  });

  test('text that is not a version file gives none', () => {
    for (const text of ['', 'nope', '[]', 'null', '{"mac":5}']) expect(installerLink(text, 'mac', stable)).toBeNull();
  });
});

describe('a link must point at Dojo\'s release host, beside the file', () => {
  const bad: Record<string, string> = {
    'another host': 'https://example.com/releases/BodhiDojo-1.2.0-setup.exe',
    'a host that only starts the same': 'https://bodhidojoreleases.blob.core.windows.net.example.com/releases/BodhiDojo-1.2.0-setup.exe',
    'plain http': 'http://bodhidojoreleases.blob.core.windows.net/releases/BodhiDojo-1.2.0-setup.exe',
    'a port': 'https://bodhidojoreleases.blob.core.windows.net:8443/releases/BodhiDojo-1.2.0-setup.exe',
    'a sign-in': 'https://x@bodhidojoreleases.blob.core.windows.net/releases/BodhiDojo-1.2.0-setup.exe',
    'a query': `${win}?next=https://example.com`,
    'a fragment': `${win}#x`,
    'another folder': 'https://bodhidojoreleases.blob.core.windows.net/other/BodhiDojo-1.2.0-setup.exe',
    'another file': `${base}/BodhiDojo-9.9.9-setup.exe`,
    'a file command': 'file:///C:/Windows/System32/calc.exe',
    'not an address': 'BodhiDojo-1.2.0-setup.exe',
  };
  for (const [why, url] of Object.entries(bad)) {
    test(`not with ${why}`, () => {
      expect(installerLink(listing({ url }), 'windows', stable)).toBeNull();
    });
  }

  test('a file name that is not a Dojo download is refused', () => {
    for (const file of ['calc.exe', '../BodhiDojo-1.2.0-setup.exe', 'BodhiDojo-1.2.0-setup.exe.bat']) {
      expect(installerLink(listing({ file, url: `${base}/${file}` }), 'windows', stable)).toBeNull();
    }
  });

  test('the host check', () => {
    expect(onReleaseHost(win)).toBe(true);
    expect(onReleaseHost('https://example.com/')).toBe(false);
  });
});

describe('the link chosen from the two version files', () => {
  test('stable comes first', () => {
    const other = listing({ url: `${base}/BodhiDojo-1.2.0-setup.exe` });
    expect(chooseDojoLink([listing(), other], 'windows')).toEqual({ url: win, installer: true });
  });

  test('beta is used while there is no stable', () => {
    expect(chooseDojoLink([null, listing()], 'mac')).toEqual({ url: dmg, installer: true });
    expect(chooseDojoLink(['garbage', listing()], 'mac')).toEqual({ url: dmg, installer: true });
  });

  test('beta is used when stable has no file for this system', () => {
    const noMac = JSON.stringify({ version: '1.2.0', file: 'BodhiDojo-1.2.0-setup.exe', url: win });
    expect(chooseDojoLink([noMac, listing()], 'mac')).toEqual({ url: dmg, installer: true });
  });

  test('Dojo\'s download page when neither can be read or has a file', () => {
    const page = { url: DOJO_DOWNLOAD_PAGE, installer: false };
    expect(chooseDojoLink([null, null], 'windows')).toEqual(page);
    expect(chooseDojoLink([listing({ url: 'https://example.com/x' }), 'x'], 'windows')).toEqual(page);
    expect(chooseDojoLink([listing(), listing()], null)).toEqual(page);
    expect(chooseDojoLink([], 'mac')).toEqual(page);
  });
});

describe('reading the files', () => {
  const answer = (map: Record<string, Response | Error>) => {
    const asked: { url: string; init?: RequestInit }[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      asked.push({ url, init });
      const got = map[url];
      if (got === undefined) throw new Error('no such file');
      if (got instanceof Error) throw got;
      return got;
    }) as unknown as typeof fetch;
    return { fetcher, asked };
  };

  test('only that host is read, with no redirect followed, and beta only without a stable link', async () => {
    const { fetcher, asked } = answer({ [stable]: new Response(listing()) });
    expect(await dojoLink('win32', fetcher)).toEqual({ url: win, installer: true });
    expect(asked.map((a) => a.url)).toEqual([stable]);
    expect(asked[0].init?.redirect).toBe('error');
  });

  test('a missing stable falls back to beta', async () => {
    const { fetcher, asked } = answer({ [stable]: new Response('', { status: 404 }), [beta]: new Response(listing()) });
    expect(await dojoLink('darwin', fetcher)).toEqual({ url: dmg, installer: true });
    expect(asked.map((a) => a.url)).toEqual([stable, beta]);
  });

  test('a redirect, an error or a failed read ends in the download page', async () => {
    const moved = new Response('', { status: 302, headers: { location: 'https://example.com/' } });
    const { fetcher } = answer({ [stable]: moved, [beta]: new TypeError('redirect mode is set to error') });
    expect(await dojoLink('win32', fetcher)).toEqual({ url: DOJO_DOWNLOAD_PAGE, installer: false });
  });

  test('a system with no installer reads nothing', async () => {
    const { fetcher, asked } = answer({});
    expect(await dojoLink('linux', fetcher)).toEqual({ url: DOJO_DOWNLOAD_PAGE, installer: false });
    expect(asked).toEqual([]);
  });
});
