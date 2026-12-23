import { describe, expect, test } from 'bun:test';
import { cleanGroups } from './incoming-groups';

const colorOf = (color: unknown) => cleanGroups([{ color: color as string }])[0]!.color;

describe('cleanGroups', () => {
  test('keeps hex colours', () => {
    for (const color of ['#fff', '#35c2d1', '#35C2D1', '#35c2d1ff']) expect(colorOf(color)).toBe(color);
  });

  test('replaces anything else with the default', () => {
    for (const color of ['red', 'url(x)', '#fff;top:0', '#fff">', '#fff\n', '', undefined, null, 7, ['#fff']]) {
      expect(colorOf(color)).toBe('#35c2d1');
    }
  });

  test('leaves the other fields alone, and takes a missing list as empty', () => {
    expect(cleanGroups([{ id: 'a', name: 'AI', color: '#fff' }])).toEqual([{ id: 'a', name: 'AI', color: '#fff' }]);
    expect(cleanGroups(undefined)).toEqual([]);
  });
});
