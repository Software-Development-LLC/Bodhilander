import type { PtyEnding } from './pty-manager';

/** What recordPtyEnded needs from the app; index.ts wires the real ones (#435). */
export interface PtyEndedDeps {
  hasSession(id: string): boolean;
  /** A requested stop: only the session_stop row. */
  recordStop(id: string, data: Record<string, unknown>): void;
  /** An unexpected end: mark the session stopped in the database. */
  markStopped(id: string, at: Date): void;
  /** Tell the window; may throw when it is closing. */
  notifyWindow(id: string, at: Date): void;
  /** state_change + session_stop rows for an unexpected end. */
  logStopped(id: string, data: Record<string, unknown>): void;
  handleStateChange(id: string): void;
  logError(message: string, error: unknown): void;
}

/**
 * A session's pty ended. Record it, and when nobody asked for it mark the
 * session stopped so the tab stops claiming to be live. Each step is guarded
 * on its own so a closing window can never skip the session_stop row.
 */
export function recordPtyEnded(ending: PtyEnding, deps: PtyEndedDeps): void {
  const data = {
    pid: ending.pid,
    exitCode: ending.exitCode,
    signal: ending.signal,
    uptimeMs: ending.uptimeMs,
    lastState: ending.lastState,
    reason: ending.reason,
    unexpected: ending.unexpected,
  };
  const step = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      deps.logError(`[PTY] Failed to ${what} for session ${ending.id}:`, error);
    }
  };
  let known = false;
  try {
    known = deps.hasSession(ending.id);
  } catch (error) {
    deps.logError(`[PTY] Failed to look up the ended session ${ending.id}:`, error);
  }
  if (!known) return; // install / helper ptys have no row
  if (!ending.unexpected) {
    step('record the stop', () => deps.recordStop(ending.id, data));
    return;
  }
  const at = new Date();
  step('mark the session stopped', () => deps.markStopped(ending.id, at));
  step('log the stop', () => deps.logStopped(ending.id, data));
  step('tell the window', () => deps.notifyWindow(ending.id, at));
  step('handle the stop', () => deps.handleStateChange(ending.id));
}
