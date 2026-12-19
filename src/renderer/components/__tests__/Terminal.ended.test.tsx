/**
 * A session whose process died on its own says so (#435): the tab used to keep
 * looking live. Main marks the session stopped and sends the exit with its code
 * or signal; the stopped placeholder shows how it ended and offers to resume.
 *
 * Run with: bun test src/renderer/components/__tests__/Terminal.ended.test.tsx
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';

class FakeBuffer {
  active = { baseY: 0, viewportY: 0 };
}

/**
 * The xterm surface Terminal.tsx calls but these tests never assert on. Shared
 * so the fakes below declare which calls they tolerate without each one being
 * an empty body.
 */
const noop = () => {};

class FakeTerm {
  cols = 120;
  rows = 40;
  buffer = new FakeBuffer();
  disposed = false;
  loadAddon = noop;
  open = noop;
  write = noop;
  clear = noop;
  focus = noop;
  selectAll = noop;
  scrollToBottom = noop;
  resize = noop;
  getSelection = () => '';
  attachCustomKeyEventHandler = noop;
  onData = noop;
  dispose = () => { this.disposed = true; };
}

mock.module('@xterm/xterm', () => ({ Terminal: FakeTerm }));
mock.module('@xterm/addon-fit', () => ({ FitAddon: class { fit = noop; } }));
mock.module('@xterm/addon-webgl', () => ({
  // Terminal loads this one behind a try/catch inside a rAF; throwing here
  // would exercise the fallback path rather than the restart path.
  WebglAddon: class { onContextLoss = noop; dispose = noop; },
}));

const Terminal = (await import('../Terminal')).default;


const { describeEnd } = await import('../Terminal');

type ExitCb = (id: string, code: number, signal?: number | null, unexpected?: boolean) => void;
let exitCb: ExitCb | null = null;

beforeEach(() => {
  exitCb = null;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe = noop;
    disconnect = noop;
  };
  const noopSub = () => () => {};
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    createSession: async () => {},
    writeToSession: () => {},
    resizeSession: () => {},
    primePty: () => {},
    killSession: async () => {},
    onPtyData: noopSub,
    onPtyExit: (cb: ExitCb) => { exitCb = cb; return () => {}; },
    onPtyResize: noopSub,
    onRelayResizeRequest: noopSub,
    onProviderInstallHint: noopSub,
    onMenuCopy: noopSub,
    onMenuPaste: noopSub,
    onMenuSelectAll: noopSub,
    onMenuClearTerminal: noopSub,
    openExternal: () => {},
    runProviderInstall: async () => ({ ptyId: 'x', command: 'x' }),
  };
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('describeEnd', () => {
  test('names the signal, the code, or the absence of both', () => {
    expect(describeEnd(0, 9)).toContain('signal 9');
    expect(describeEnd(137, null)).toContain('code 137');
    expect(describeEnd(null, null)).toContain('disappeared');
  });
});

describe('a session that ended on its own (#435)', () => {
  test('the stopped tab says how it ended and offers Resume', async () => {
    const { container, rerender } = render(
      <Terminal sessionId="s1" cwd="/tmp" launchClaude provider="claude" isActive />
    );
    await act(async () => { exitCb!('s1', 0, 9, true); });
    await act(async () => {
      rerender(<Terminal sessionId="s1" cwd="/tmp" launchClaude provider="claude" isStopped isActive />);
    });

    expect(container.textContent).toContain('Session stopped');
    expect(container.textContent).toContain('signal 9');
    expect(container.textContent).toContain('Resume Session');
  });

  test('an exit the user asked for adds no note', async () => {
    const { container, rerender } = render(
      <Terminal sessionId="s1" cwd="/tmp" launchClaude provider="claude" isActive />
    );
    await act(async () => { exitCb!('s1', 0, null, false); });
    await act(async () => {
      rerender(<Terminal sessionId="s1" cwd="/tmp" launchClaude provider="claude" isStopped isActive />);
    });

    expect(container.textContent).toContain('Session stopped');
    expect(container.textContent).not.toContain('on its own');
    expect(container.textContent).toContain('Start Session');
  });
});
