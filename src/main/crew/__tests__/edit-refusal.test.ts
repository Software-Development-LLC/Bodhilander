import { describe, expect, test } from 'bun:test';
import { editRefusalText } from '../edit-refusal';
import { EDIT_REFUSAL_CODES } from '../protocol';

describe('editRefusalText', () => {
  test("a refusal code becomes a plain sentence, ahead of the Hub's why", () => {
    expect(editRefusalText({ code: 'scope-empty', why: 'a hire needs a product or a repo' }, 'fallback')).toBe('Give the hire at least one product or repo.');
  });

  test('every code the Hub sends has a sentence of its own', () => {
    const texts = EDIT_REFUSAL_CODES.map((code) => editRefusalText({ code }, 'fallback'));
    expect(texts).not.toContain('fallback');
    expect(new Set(texts).size).toBe(EDIT_REFUSAL_CODES.length);
  });

  test('with no code, or one this machine does not know, the why is shown, then the fallback', () => {
    expect(editRefusalText({ why: 'not the owner' }, 'fallback')).toBe('not the owner');
    expect(editRefusalText({ code: 'newer-code' as never, why: 'from a newer Hub' }, 'fallback')).toBe('from a newer Hub');
    expect(editRefusalText({ code: 'toString' as never }, 'fallback')).toBe('fallback');
    expect(editRefusalText({}, 'fallback')).toBe('fallback');
  });
});
