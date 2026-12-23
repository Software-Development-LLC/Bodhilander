/**
 * What the app does when a session's pty ends (#435). Run with:
 * bun test --isolate src/main/__tests__/pty-ended.test.ts
 */
import { describe, expect, test } from 'bun:test';

import { recordPtyEnded, type PtyEndedDeps } from '../pty-ended';
import type { PtyEnding } from '../pty-manager';

function ending(over: Partial<PtyEnding> = {}): PtyEnding {
  return {
    id: 's1', pid: 42, exitCode: 1, signal: null, uptimeMs: 5000,
    lastState: 'working', provider: 'claude', unexpected: true, reason: 'exit', ...over,
  };
}

function deps(over: Partial<PtyEndedDeps> = {}) {
  const calls: string[] = [];
  const errors: string[] = [];
  const d: PtyEndedDeps = {
    hasSession: () => true,
    recordStop: (id, data) => { calls.push(`recordStop ${id} ${JSON.stringify(data)}`); },
    markStopped: id => { calls.push(`markStopped ${id}`); },
    notifyWindow: id => { calls.push(`notifyWindow ${id}`); },
    logStopped: (id, data) => { calls.push(`logStopped ${id} ${JSON.stringify(data)}`); },
    handleStateChange: id => { calls.push(`handleStateChange ${id}`); },
    logError: message => { errors.push(message); },
    ...over,
  };
  return { d, calls, errors };
}

describe('recordPtyEnded', () => {
  test('an unexpected end marks the session stopped and records how it ended', () => {
    const { d, calls } = deps();
    recordPtyEnded(ending(), d);
    expect(calls.map(c => c.split(' ')[0])).toEqual(['markStopped', 'logStopped', 'notifyWindow', 'handleStateChange']);
    expect(calls[1]).toContain('"exitCode":1');
    expect(calls[1]).toContain('"unexpected":true');
  });

  test('a requested end only gets its session_stop row', () => {
    const { d, calls } = deps();
    recordPtyEnded(ending({ unexpected: false }), d);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toStartWith('recordStop s1');
  });

  test('a pty with no session row (install, helper) records nothing', () => {
    const { d, calls } = deps({ hasSession: () => false });
    recordPtyEnded(ending(), d);
    expect(calls).toEqual([]);
  });

  test('a closing window cannot skip the session_stop row or the state handling', () => {
    const { d, calls, errors } = deps({
      notifyWindow: () => { throw new Error('Object has been destroyed'); },
    });
    recordPtyEnded(ending(), d);
    expect(calls.some(c => c.startsWith('logStopped'))).toBe(true);
    expect(calls).toContain('handleStateChange s1');
    expect(errors).toHaveLength(1);
  });

  test('a failing database update does not stop the stop being logged', () => {
    const { d, calls } = deps({ markStopped: () => { throw new Error('db'); } });
    recordPtyEnded(ending(), d);
    expect(calls.some(c => c.startsWith('logStopped'))).toBe(true);
  });
});
