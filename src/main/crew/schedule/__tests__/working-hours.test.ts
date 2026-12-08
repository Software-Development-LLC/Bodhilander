import { describe, expect, test } from 'bun:test';
import { DEFAULT_WORKING_HOURS, inWorkingHours, ownerHours } from '../working-hours';
import { zonedToUtc } from '../zoned';

const TZ = 'America/Chicago';
const at = (date: string, hhmm: string) => zonedToUtc(date, hhmm, TZ);
const WEEKDAYS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', tz: TZ };

describe('inWorkingHours', () => {
  test('the start is inside and the end is not, on working days only', () => {
    expect(inWorkingHours(at('2026-12-07', '09:00'), WEEKDAYS)).toBe(true);
    expect(inWorkingHours(at('2026-12-07', '08:59'), WEEKDAYS)).toBe(false);
    expect(inWorkingHours(at('2026-12-07', '16:59'), WEEKDAYS)).toBe(true);
    expect(inWorkingHours(at('2026-12-07', '17:00'), WEEKDAYS)).toBe(false);
    expect(inWorkingHours(at('2026-12-06', '12:00'), WEEKDAYS)).toBe(false);
  });

  test('a shift past midnight belongs to the day it starts', () => {
    const nights = { days: [5], start: '22:00', end: '06:00', tz: TZ };
    expect(inWorkingHours(at('2026-12-11', '23:00'), nights)).toBe(true);
    expect(inWorkingHours(at('2026-12-12', '05:59'), nights)).toBe(true);
    expect(inWorkingHours(at('2026-12-12', '06:00'), nights)).toBe(false);
    expect(inWorkingHours(at('2026-12-12', '23:00'), nights)).toBe(false);
    expect(inWorkingHours(at('2026-12-11', '05:00'), nights)).toBe(false);
  });
});

describe('ownerHours', () => {
  test("the directory's hours in the person's zone", () => {
    expect(ownerHours({ workingHours: { days: [0, 6], start: '10:00', end: '14:00' }, timezone: 'Europe/London' }, TZ)).toEqual({ days: [0, 6], start: '10:00', end: '14:00', tz: 'Europe/London' });
  });

  test('weekdays 9 to 5 when the directory has no hours, in the fallback zone when it has no zone', () => {
    expect(DEFAULT_WORKING_HOURS).toEqual({ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' });
    expect(ownerHours({ workingHours: null, timezone: null }, TZ)).toEqual({ ...DEFAULT_WORKING_HOURS, tz: TZ });
    expect(ownerHours(undefined, TZ)).toEqual({ ...DEFAULT_WORKING_HOURS, tz: TZ });
  });

  test('unreadable hours fall back to the default, and no zone at all is no hours', () => {
    expect(ownerHours({ workingHours: { days: [9], start: '09:00', end: '17:00' }, timezone: TZ }, null)).toEqual({ ...DEFAULT_WORKING_HOURS, tz: TZ });
    expect(ownerHours({ workingHours: { days: [1], start: '9am', end: '17:00' }, timezone: TZ }, null)).toEqual({ ...DEFAULT_WORKING_HOURS, tz: TZ });
    expect(ownerHours({ workingHours: { days: [1], start: '09:00', end: '09:00' }, timezone: TZ }, null)).toEqual({ ...DEFAULT_WORKING_HOURS, tz: TZ });
    expect(ownerHours({ workingHours: null, timezone: 'Mars/Base' }, null)).toBeNull();
    expect(ownerHours(undefined, null)).toBeNull();
  });
});
