import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { attentionNews, createAnnouncer } from './attention';

const api = { id: 'a', name: 'api' };
const web = { id: 'w', name: 'web' };
const ids = (...list: Array<{ id: string }>) => new Set(list.map((s) => s.id));

describe('attentionNews', () => {
  test('names the one session that starts to wait', () => {
    expect(attentionNews(ids(), [api], false)).toBe('api needs you.');
    expect(attentionNews(ids(web), [api, web], false)).toBe('api needs you. 2 sessions need you.');
  });

  test('counts when several start at once', () => {
    expect(attentionNews(ids(), [api, web], false)).toBe('2 sessions need you.');
  });

  test('says so when the count goes down', () => {
    expect(attentionNews(ids(api, web), [web], false)).toBe('1 session needs you.');
    expect(attentionNews(ids(api), [], false)).toBe('No sessions need you now.');
  });

  test('one answered as another starts is news, though the count is the same', () => {
    expect(attentionNews(ids(api), [web], false)).toBe('web needs you.');
  });

  test('says nothing when nothing changed', () => {
    expect(attentionNews(ids(), [], false)).toBeNull();
    expect(attentionNews(ids(api, web), [web, api], false)).toBeNull();
  });

  test('never tells a guest, who can only watch, that they are needed', () => {
    const said = [
      attentionNews(ids(), [api], true),
      attentionNews(ids(), [api, web], true),
      attentionNews(ids(api, web), [web], true),
      attentionNews(ids(api), [], true),
    ];
    expect(said).toEqual([
      'api is waiting for a response.',
      '2 sessions are waiting for a response.',
      '1 session is waiting for a response.',
      'No sessions are waiting now.',
    ]);
  });
});

describe('createAnnouncer', () => {
  test('a polite region that is there before it speaks, and keeps the last words', async () => {
    const doc = new Window().document as unknown as Document;
    const announce = createAnnouncer(doc);
    const region = doc.querySelector('[data-live]')!;
    expect([region.getAttribute('role'), region.getAttribute('aria-live'), region.textContent]).toEqual(['status', 'polite', '']);
    announce('first');
    announce('second');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(region.textContent).toBe('second');
  });
});
