/**
 * Clicking a hyperlink a program printed in the terminal. xterm is faked, as in
 * the other Terminal tests; what is under test is the handler it is given.
 */
import React from 'react';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import type { ITerminalOptions } from '@xterm/xterm';

const noop = () => {};
let options: ITerminalOptions | undefined;
let selected = false;

class FakeTerm {
  cols = 120;
  rows = 40;
  buffer = { active: { baseY: 0, viewportY: 0 } };
  loadAddon = noop;
  open = noop;
  write = noop;
  focus = noop;
  scrollToBottom = noop;
  resize = noop;
  getSelection = () => '';
  hasSelection = () => selected;
  attachCustomKeyEventHandler = noop;
  onData = noop;
  dispose = noop;
  constructor(opts: ITerminalOptions) { options = opts; }
}

mock.module('@xterm/xterm', () => ({ Terminal: FakeTerm }));
mock.module('@xterm/addon-fit', () => ({ FitAddon: class { fit = noop; } }));
mock.module('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss = noop; dispose = noop; } }));

const Terminal = (await import('../Terminal')).default;

let opened: string[] = [];

beforeEach(() => {
  opened = [];
  options = undefined;
  selected = false;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe = noop;
    disconnect = noop;
  };
  const noopSub = () => noop;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    createSession: async () => {},
    writeToSession: noop,
    resizeSession: noop,
    primePty: noop,
    killSession: async () => {},
    onPtyData: noopSub,
    onPtyResize: noopSub,
    onRelayResizeRequest: noopSub,
    onProviderInstallHint: noopSub,
    onMenuCopy: noopSub,
    onMenuPaste: noopSub,
    onMenuSelectAll: noopSub,
    onMenuClearTerminal: noopSub,
    openExternal: async (url: string) => { opened.push(url); },
  };
  render(<Terminal sessionId="s1" cwd="/tmp" launchClaude provider="claude" restartKey={0} isActive />);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

function click(button: number) {
  const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };
  options!.linkHandler!.activate(new MouseEvent('mouseup', { button }), 'https://example.com/', range);
}

test('a left click opens the link in the default browser', () => {
  click(0);
  expect(opened).toEqual(['https://example.com/']);
});

test.each([1, 2])('mouse button %d does not open the link', (button) => {
  click(button);
  expect(opened).toEqual([]);
});

test('a click that leaves text selected does not open the link', () => {
  selected = true;
  click(0);
  expect(opened).toEqual([]);
});

test('xterm is left to ignore links that are not http or https', () => {
  expect(options!.linkHandler).toBeDefined();
  expect(options!.linkHandler!.allowNonHttpProtocols).toBeFalsy();
});
