import { describe, expect, test } from 'bun:test';
import { openNewWindowsInBrowser, openWebLink } from '../external-links';
import type { LinkingWindow } from '../external-links';

const BLOCKED = ['file:///etc/passwd', 'javascript:alert(1)', 'msteams:/', 'about:blank', 'not a url', ''];

function recorder() {
  const opened: string[] = [];
  const warned: string[] = [];
  return {
    opened,
    warned,
    openExternal: (url: string) => opened.push(url),
    log: { warn: (_message: string, url: string) => void warned.push(url) },
  };
}

describe('openWebLink', () => {
  test.each(['https://example.com/a?b=c', 'http://localhost:3000/'])('opens %s in the default browser', (url) => {
    const r = recorder();
    openWebLink(url, r.openExternal, r.log);
    expect(r.opened).toEqual([url]);
    expect(r.warned).toEqual([]);
  });

  test.each(BLOCKED)('does not open "%s"', (url) => {
    const r = recorder();
    openWebLink(url, r.openExternal, r.log);
    expect(r.opened).toEqual([]);
    expect(r.warned).toEqual([url]);
  });
});

test('logs a web link the default browser could not open', async () => {
  const warned: unknown[][] = [];
  const failure = new Error('no browser');
  openWebLink('https://example.com/', () => Promise.reject(failure), { warn: (...args) => void warned.push(args) });
  await new Promise((r) => setTimeout(r, 0));
  expect(warned).toEqual([[expect.any(String), 'https://example.com/', failure]]);
});

describe('openNewWindowsInBrowser', () => {
  function requestWindow(url: string) {
    const r = recorder();
    let handler: Parameters<LinkingWindow['webContents']['setWindowOpenHandler']>[0] | undefined;
    openNewWindowsInBrowser({ webContents: { setWindowOpenHandler: (h) => { handler = h; } } }, r.openExternal, r.log);
    return { result: handler?.({ url }), opened: r.opened };
  }

  test('denies the Electron window and opens a web URL in the default browser', () => {
    expect(requestWindow('https://example.com/')).toEqual({
      result: { action: 'deny' },
      opened: ['https://example.com/'],
    });
  });

  test.each(BLOCKED)('denies the Electron window and opens nothing for "%s"', (url) => {
    expect(requestWindow(url)).toEqual({ result: { action: 'deny' }, opened: [] });
  });
});
