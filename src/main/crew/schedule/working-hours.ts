/** The owner's working hours, from the Crew directory, and whether a moment falls inside them. */
import { addDays, isZone, zonedDate, zonedTime } from './zoned';

/** days: 0 is Sunday; start and end are HH:MM in tz. */
export type WorkingHours = { days: number[]; start: string; end: string; tz: string };

/** A directory entry's hours and zone, as the Hub lists the person. */
export interface DirectoryHours {
  workingHours: { days: unknown; start: unknown; end: unknown } | null;
  timezone: string | null;
}

/** The entry for a person id, or undefined while this machine has no directory. */
export type DirectoryLookup = (personId: string) => DirectoryHours | undefined;

export const DEFAULT_WORKING_HOURS: Omit<WorkingHours, 'tz'> = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const weekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

function readable(h: DirectoryHours['workingHours']): Omit<WorkingHours, 'tz'> | null {
  if (!h || !Array.isArray(h.days) || typeof h.start !== 'string' || typeof h.end !== 'string') return null;
  const days = h.days as unknown[];
  if (days.length === 0 || !days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) return null;
  if (!HHMM.test(h.start) || !HHMM.test(h.end) || h.start === h.end) return null;
  return { days: days as number[], start: h.start, end: h.end };
}

/** The person's hours in their zone, weekdays 9 to 5 when they have none, or null when no zone is known. */
export function ownerHours(entry: DirectoryHours | undefined, fallbackTz: string | null): WorkingHours | null {
  const tz = entry?.timezone ?? fallbackTz;
  if (!tz || !isZone(tz)) return null;
  return { ...(readable(entry?.workingHours ?? null) ?? DEFAULT_WORKING_HOURS), tz };
}

/** The local date a shift starts on: the day before, in the part of an overnight shift after midnight. */
export function shiftDate(at: Date, hours: WorkingHours): string {
  const date = zonedDate(at, hours.tz);
  const start = minutes(hours.start);
  return start > minutes(hours.end) && minutes(zonedTime(at, hours.tz)) < start ? addDays(date, -1) : date;
}

/** Inside a shift, start inclusive and end exclusive; a shift past midnight belongs to the day it starts. */
export function inWorkingHours(at: Date, hours: WorkingHours): boolean {
  const date = zonedDate(at, hours.tz);
  const now = minutes(zonedTime(at, hours.tz));
  const start = minutes(hours.start);
  const end = minutes(hours.end);
  if (start < end) return hours.days.includes(weekday(date)) && now >= start && now < end;
  return (hours.days.includes(weekday(date)) && now >= start) || (hours.days.includes(weekday(addDays(date, -1))) && now < end);
}
