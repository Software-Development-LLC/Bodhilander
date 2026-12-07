import { afterEach, describe, expect, test } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { CrewCardView } from '../CrewCardView';
import type { CrewChatCard } from '../../../../shared/types';

afterEach(cleanup);

const card = (over: Partial<CrewChatCard> = {}): CrewChatCard => ({
  cardId: 'k1',
  kind: 'permission',
  open: true,
  lines: ['Run `git status` in bodhi-fresh'],
  status: '',
  tainted: false,
  buttons: [{ title: 'Approve', decision: 'approved' }],
  raisedAt: 2_500,
  ...over,
});

describe('a crew card', () => {
  test('a card from untrusted content carries the warning badge and treatment', () => {
    render(<CrewCardView card={card({ tainted: true })} />);
    const shown = screen.getByLabelText('Permission card');
    expect(shown.classList.contains('crew-card--tainted')).toBe(true);
    expect(screen.getByText('From untrusted content').className).toBe('crew-card__taint');
  });

  test('the stylesheet gives both the warning colour', () => {
    const css = readFileSync(join(import.meta.dir, '..', 'Crew.css'), 'utf8');
    for (const rule of ['.crew-card--tainted', '.crew-card__taint']) {
      const body = css.split(`${rule} {`)[1]?.split('}')[0] ?? '';
      expect(body).toContain('var(--warning-color');
    }
  });

  test('a trusted card carries neither', () => {
    render(<CrewCardView card={card()} />);
    expect(screen.getByLabelText('Permission card').classList.contains('crew-card--tainted')).toBe(false);
    expect(screen.queryByText('From untrusted content')).toBeNull();
  });
});
