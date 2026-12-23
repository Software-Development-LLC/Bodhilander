/**
 * Chart colours in the analytics panel (#223).
 *
 * The three coloured charts (session states pie, tool-usage bars, per-session
 * time-breakdown bars) used to colour their slices with recharts `<Cell>`
 * children, which Recharts 4.0 removes. Colour now rides on a `fill` field of
 * each data row. These tests read the fill off the rendered SVG so a chart that
 * quietly falls back to recharts' default grey fails here.
 */
import { describe, expect, test, mock } from 'bun:test';
import { render } from '@testing-library/react';
import React from 'react';

const realRecharts = await import('recharts');

// ResponsiveContainer measures its parent, which is 0x0 under happy-dom, so it
// renders nothing. Give the chart a fixed size instead.
mock.module('recharts', () => ({
  ...realRecharts,
  ResponsiveContainer: ({ children }: { children: React.ReactElement }) =>
    React.cloneElement(children, { width: 600, height: 300 }),
}));

// Recharts animates marks in on real timers (the pie waits 400 ms before its
// first slice), which a busy CI machine can stretch past any timeout. It draws
// everything at once for a user who prefers reduced motion, so be that user.
window.matchMedia = ((query: string) => ({
  matches: query.includes('prefers-reduced-motion'),
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;

const now = new Date('2026-12-23T10:00:00Z');
const session = (id: string, state: string) => ({
  id, groupId: 'g', name: id, workingDir: '/x', state, shellType: 'bash', order: 0,
  createdAt: now, lastActivityAt: now, claudeSessionId: null, endedAt: null, durationSeconds: 0,
  claudeAccountId: null,
});

let sessions: ReturnType<typeof session>[] = [];
let sessionStats: unknown = null;

mock.module('../../store/analytics', () => ({
  useAnalytics: () => ({
    globalStats: {
      totalSessions: 5, totalEvents: 10, totalDurationSeconds: 100, eventsPerDay: [],
      toolUseCounts: { Bash: 9, Read: 8, Edit: 7, Grep: 6, Write: 5, Glob: 4, Task: 3, WebFetch: 2, Skill: 1 },
    },
    recentEvents: [], loading: false, error: null, refresh: () => {},
  }),
}));
mock.module('../../store/session-stats', () => ({
  useSessionStats: () => ({ stats: sessionStats }),
  formatDuration: (n: number) => String(n),
}));
mock.module('../../store/sessions', () => ({ useSessions: () => ({ sessions }) }));

const { default: AnalyticsPanel } = await import('../panels/AnalyticsPanel');

const fills = (container: HTMLElement, selector: string) =>
  Array.from(container.querySelectorAll(selector)).map(el => el.getAttribute('fill'));

describe('analytics chart colours', () => {
  test('session-state pie colours each slice by state, in count order', () => {
    sessions = [
      session('a', 'working'), session('b', 'working'), session('c', 'working'),
      session('d', 'error'), session('e', 'error'), session('f', 'waiting'),
    ];
    const { container } = render(<AnalyticsPanel onClose={() => {}} />);
    expect(fills(container, '.recharts-pie-sector path')).toEqual(['#4ade80', '#e06c75', '#e5c07b']);
  });

  test('a state with no theme colour falls back to the muted text colour', () => {
    sessions = [session('a', 'mystery')];
    const { container } = render(<AnalyticsPanel onClose={() => {}} />);
    expect(fills(container, '.recharts-pie-sector path')).toEqual(['#888']);
  });

  test('tool-usage bars cycle the palette by rank and show the top eight', () => {
    sessions = [];
    const { container } = render(<AnalyticsPanel onClose={() => {}} />);
    expect(fills(container, '.recharts-bar-rectangle path')).toEqual([
      '#5a7aff', '#c678dd', '#61afef', '#4ade80', '#e5c07b', '#e06c75', '#888', '#888',
    ]);
  });

  test('per-session time-breakdown bars take the state colour, primary when unknown', () => {
    sessions = [];
    sessionStats = {
      totalEvents: 3, totalDurationSeconds: 60, toolUseCounts: {},
      stateBreakdown: { working: 30, waiting: 20, mystery: 10 },
    };
    const { container } = render(<AnalyticsPanel onClose={() => {}} activeSessionId="s1" />);
    // Empty tool usage draws no bars, so every bar here belongs to the time breakdown.
    expect(fills(container, '.recharts-bar-rectangle path')).toEqual(['#4ade80', '#e5c07b', '#5a7aff']);
  });
});
