interface LinkLogger {
  warn(message: string, url: string, err?: unknown): void;
}

/** The slice of a BrowserWindow this needs, so it can be tested without Electron. */
export interface LinkingWindow {
  webContents: {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
  };
}

/** Opens http and https URLs in the default browser, and refuses everything else. */
export function openWebLink(url: string, openExternal: (url: string) => unknown, log: LinkLogger): void {
  const protocol = URL.canParse(url) ? new URL(url).protocol : null;
  if (protocol !== 'https:' && protocol !== 'http:') {
    log.warn('[Main] Blocked opening a non-HTTP URL:', url);
    return;
  }
  Promise.resolve(openExternal(url)).catch((err) => log.warn('[Main] openExternal failed:', url, err));
}

/** Sends anything that would open a new Electron window to the default browser instead. */
export function openNewWindowsInBrowser(
  win: LinkingWindow,
  openExternal: (url: string) => unknown,
  log: LinkLogger,
): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openWebLink(url, openExternal, log);
    return { action: 'deny' };
  });
}
