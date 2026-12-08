import { describe, expect, test } from 'bun:test';
import { changedFields, hoursLookup, hoursText, managerCycle, peersOf, personFieldsFrom, speakerFor, speakerLine } from '../people';
import { uuid } from './crew-db';

const person = (n: number, name: string, title = '') => ({
  id: uuid(n), name, upn: null, githubLogin: null, aliases: [], title, about: '', responsibilities: '', workingHours: null, timezone: '', managerId: null,
});

describe('the speaker line', () => {
  const people = [person(1, 'Bea Ortiz', 'CTO'), person(2, 'Cal Diaz'), person(3, 'Zed', 'CEO')];
  const message = { kind: 'message', requestedBy: uuid(1) };

  test('names a person from the directory with their title, or colleague without one', () => {
    expect(speakerFor(message, people, uuid(3))).toBe('Bea Ortiz (CTO) messaged you; your reply goes to them.');
    expect(speakerFor({ ...message, requestedBy: uuid(2) }, people, uuid(3))).toBe('Cal Diaz (colleague) messaged you; your reply goes to them.');
  });

  test('marks the owner', () => {
    expect(speakerFor({ ...message, requestedBy: uuid(3) }, people, uuid(3))).toBe('Zed (CEO, your owner) messaged you; your reply goes to them.');
    expect(speakerLine({ name: 'Zed', title: '' }, true)).toBe('Zed (your owner) messaged you; your reply goes to them.');
  });

  test('gives no line to a hire, an ask answer, a routine, someone unlisted, or with no directory', () => {
    expect(speakerFor({ ...message, fromHireId: uuid(9) }, people, null)).toBe(null);
    expect(speakerFor({ ...message, askId: uuid(9) }, people, null)).toBe(null);
    expect(speakerFor({ ...message, kind: 'routine' }, people, null)).toBe(null);
    expect(speakerFor({ ...message, requestedBy: uuid(8) }, people, null)).toBe(null);
    expect(speakerFor(message, null, null)).toBe(null);
  });
});

describe('peers and hours', () => {
  const hire = (n: number, name: string, over: { leadHireId?: string | null; state?: string } = {}) => ({ hireId: uuid(n), name, state: over.state ?? 'active', leadHireId: over.leadHireId ?? null });

  test('peers share the lead hire, or else the person manager, and are on the team', () => {
    const hires = [hire(1, 'Me', { leadHireId: uuid(9) }), hire(2, 'B', { leadHireId: uuid(9) }), hire(3, 'A', { leadHireId: uuid(9) }), hire(4, 'Gone', { leadHireId: uuid(9), state: 'let_go' }), hire(5, 'Else')];
    expect(peersOf(hires, uuid(1), () => null)).toEqual(['A', 'B']);
    const managers: Record<string, string> = { [uuid(5)]: 'p', [uuid(6)]: 'p', [uuid(7)]: 'q' };
    const byPerson = [hire(5, 'Me'), hire(6, 'Same'), hire(7, 'Other')];
    expect(peersOf(byPerson, uuid(5), (id) => managers[id] ?? null)).toEqual(['Same']);
    expect(peersOf([hire(1, 'Solo'), hire(2, 'Two')], uuid(1), () => null)).toEqual([]);
  });

  test('working hours name the days in order, Sunday as 0', () => {
    expect(hoursText({ days: [5, 0, 1], start: '09:00', end: '17:00' }, 'UTC')).toBe('Sun, Mon, Fri 09:00–17:00 (UTC)');
    expect(hoursText({ days: [6], start: '10:00', end: '12:00' }, '')).toBe('Sat 10:00–12:00');
  });
});

describe("an owner's person input", () => {
  test('is trimmed and normalised', () => {
    const out = personFieldsFrom({ name: ' Ada ', githubLogin: '@ada-l', aliases: ['A', 'A', ' '], workingHours: { days: [5, 1], start: '09:00', end: '17:00' }, timezone: 'Europe/London' }, null);
    expect(out).toEqual({ fields: { name: 'Ada', title: '', about: '', responsibilities: '', aliases: ['A'], githubLogin: 'ada-l', timezone: 'Europe/London', workingHours: { days: [1, 5], start: '09:00', end: '17:00' }, managerId: null } });
    expect(personFieldsFrom({ name: 'Ada', timezone: ' ' }, null)).toMatchObject({ fields: { timezone: null } });
  });

  test('an email is sent only when given, so a blank field leaves the stored one alone', () => {
    expect(personFieldsFrom({ name: 'Ada', email: ' ada@example.com ' }, null)).toMatchObject({ fields: { email: 'ada@example.com' } });
    expect(personFieldsFrom({ name: 'Ada', email: '  ' }, null)).not.toHaveProperty('fields.email');
    for (const bad of ['ada', 'ada@example', 'a b@example.com', `${'x'.repeat(250)}@e.co`]) {
      expect(personFieldsFrom({ name: 'Ada', email: bad }, null)).toEqual({ error: "That isn't an email address." });
    }
  });

  test('an edit leaves out the admin-only fields it did not change', () => {
    const current = { name: 'Ada', aliases: ['A'], githubLogin: 'ada-l' };
    const fields = { name: 'Ada', title: 'CTO', about: '', responsibilities: '', aliases: ['A'], githubLogin: 'ada-l', timezone: null, workingHours: null, managerId: null };
    expect(changedFields(fields, current)).toEqual({ title: 'CTO', about: '', responsibilities: '', timezone: null, workingHours: null, managerId: null });
    expect(changedFields({ ...fields, name: 'Ada L', aliases: ['A', 'Al'], githubLogin: null, email: 'a@b.co' }, current)).toEqual({ ...fields, name: 'Ada L', aliases: ['A', 'Al'], githubLogin: null, email: 'a@b.co' });
  });

  test('each problem says what it is', () => {
    const err = (v: Record<string, unknown>, id: string | null = null) => ('error' in personFieldsFrom({ name: 'Ada', ...v }, id) ? (personFieldsFrom({ name: 'Ada', ...v }, id) as { error: string }).error : null);
    expect(err({ name: '' })).toMatch(/name/);
    expect(err({ aliases: Array.from({ length: 11 }, (_, i) => `a${i}`) })).toBe('Give at most 10 other names.');
    expect(err({ aliases: ['x'.repeat(65)] })).toBe('Each other name is at most 64 characters.');
    expect(err({ githubLogin: 'no spaces' })).toBe("That isn't a GitHub username.");
    expect(err({ timezone: 'Mars/Base' })).toMatch(/isn't a time zone/);
    expect(err({ workingHours: { days: [1], start: '17:00', end: '09:00' } })).toBe('Working hours end after they start.');
    const self = uuid(7);
    expect(err({ managerId: self }, self)).toBe('Pick a manager from the list.');
  });
});

describe('a manager cycle', () => {
  test('is found up a long chain, and a directory that already loops still ends', () => {
    const chain = [{ id: 'a', managerId: null }, { id: 'b', managerId: 'a' }, { id: 'c', managerId: 'b' }, { id: 'd', managerId: 'c' }];
    expect(managerCycle(chain, 'a', 'd')).toBe(true);
    expect(managerCycle(chain, 'd', 'a')).toBe(false);
    const looped = [{ id: 'x', managerId: 'y' }, { id: 'y', managerId: 'x' }, { id: 'z', managerId: null }];
    expect(managerCycle(looped, 'z', 'x')).toBe(false);
  });
});

describe("a person's hours for the scheduler", () => {
  test('are the directory entry, and undefined for anyone unlisted or with no directory', () => {
    const hours = { days: [1, 2], start: '08:00', end: '16:00' };
    const lookup = hoursLookup(() => [{ id: 'p1', name: 'Ada', title: '', githubLogin: null, aliases: [], about: '', responsibilities: '', workingHours: hours, timezone: 'Europe/London', managerId: null }]);
    expect(lookup('p1')).toEqual({ workingHours: hours, timezone: 'Europe/London' });
    expect(lookup('p2')).toBeUndefined();
    expect(hoursLookup(() => null)('p1')).toBeUndefined();
  });

  test('an entry with no zone gives null, so the hire falls back to its own', () => {
    const lookup = hoursLookup(() => [{ id: 'p1', name: 'Ada', title: '', githubLogin: null, aliases: [], about: '', responsibilities: '', workingHours: null, timezone: '', managerId: null }]);
    expect(lookup('p1')).toEqual({ workingHours: null, timezone: null });
  });
});
