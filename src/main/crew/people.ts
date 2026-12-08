/** The org directory as a hire's handbook and runs see it. */
import { MAX_ALIASES, MAX_NAME, MAX_PERSON_EMAIL, MAX_PERSON_TEXT, MAX_PERSON_TITLE, type DirectoryPerson, type PersonFields, type WorkingHours } from './protocol';
import type { DirectoryLookup } from './schedule/working-hours';
import { onTeam, type TeamHire } from './team';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The owner's view of who a hire works with, beyond its lead and reports. */
export interface PeopleContext {
  people: DirectoryPerson[];
  ownerId: string | null;
  ownerName: string | null;
  /** The person this hire reports to, when it reports to a person rather than a hire. */
  managerId: string | null;
  /** Hires that share this hire's lead or person manager. */
  peers: string[];
}

export function hoursText(h: WorkingHours, timezone: string | null): string {
  const days = [...h.days].sort((a, b) => a - b).map((d) => DAY_NAMES[d] ?? String(d));
  const zone = timezone ? ` (${timezone})` : '';
  return `${days.join(', ')} ${h.start}–${h.end}${zone}`;
}

export const nameAndTitle = (p: Pick<DirectoryPerson, 'name' | 'title'>): string => (p.title ? `${p.name}, ${p.title}` : p.name);

function personSection(p: DirectoryPerson, byId: Map<string, DirectoryPerson>, ownerId: string | null): string[] {
  const boss = p.managerId ? byId.get(p.managerId) : undefined;
  return [
    `### ${nameAndTitle(p)}${p.id === ownerId ? ' (your owner)' : ''}`,
    ...(boss ? [`- Reports to ${boss.name}`] : []),
    ...(p.about ? [`- About: ${p.about}`] : []),
    ...(p.responsibilities ? [`- Responsible for: ${p.responsibilities}`] : []),
    ...(p.workingHours ? [`- Working hours: ${hoursText(p.workingHours, p.timezone)}`] : []),
    '',
  ];
}

/** Every person in the directory, the owner first. */
export function peopleLines(ctx: PeopleContext | undefined): string[] {
  if (!ctx || ctx.people.length === 0) return [];
  const byId = new Map(ctx.people.map((p) => [p.id, p]));
  const ordered = [...ctx.people].sort((a, b) => Number(b.id === ctx.ownerId) - Number(a.id === ctx.ownerId) || a.name.localeCompare(b.name));
  return ['## People', '', ...ordered.flatMap((p) => personSection(p, byId, ctx.ownerId))];
}

/** "Your owner is X, Title." from the directory, else from the name the Hub gave on welcome. */
export function ownerLine(ctx: PeopleContext | undefined): string[] {
  const owner = ctx?.people.find((p) => p.id === ctx.ownerId);
  if (owner) return [`Your owner is ${nameAndTitle(owner)}.`];
  return ctx?.ownerName ? [`Your owner is ${ctx.ownerName}.`] : [];
}

/** The person manager and the people who share them, for the Team section. */
export function managerLines(ctx: PeopleContext | undefined): string[] {
  if (!ctx) return [];
  const manager = ctx.managerId ? ctx.people.find((p) => p.id === ctx.managerId) : undefined;
  const teammates = manager ? ctx.people.filter((p) => p.managerId === manager.id).map((p) => p.name) : [];
  return [
    ...(manager ? [`- You report to ${nameAndTitle(manager)}, a person: ask them with \`ask_person\`.`] : []),
    ...(teammates.length > 0 ? [`- Your teammates under ${manager?.name}: ${teammates.join(', ')}.`] : []),
    ...(ctx.peers.length > 0 ? [`- Hires who share your lead: ${ctx.peers.join(', ')}.`] : []),
  ];
}

/** Other hires on the team under the same lead hire or the same person. */
export function peersOf(hires: TeamHire[], hireId: string, managerOf: (hireId: string) => string | null): string[] {
  const self = hires.find((h) => h.hireId === hireId);
  if (!self) return [];
  const lead = self.leadHireId;
  const manager = managerOf(hireId);
  if (!lead && !manager) return [];
  return hires
    .filter((h) => h.hireId !== hireId && onTeam(h.state))
    .filter((h) => (lead ? h.leadHireId === lead : managerOf(h.hireId) === manager))
    .map((h) => h.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Each person's working hours and zone for the scheduler; undefined while there is no directory or no such person. */
export function hoursLookup(people: () => DirectoryPerson[] | null): DirectoryLookup {
  return (personId) => {
    const person = people()?.find((p) => p.id === personId);
    return person ? { workingHours: person.workingHours, timezone: person.timezone === '' ? null : person.timezone } : undefined;
  };
}

/** A person's message job, named from the directory; a hire's message, an ask's answer and anyone unlisted get no line. */
export function speakerFor(
  job: { kind: string; requestedBy: string; fromHireId?: string | null; askId?: string | null },
  people: DirectoryPerson[] | null,
  ownerId: string | null,
): string | null {
  if (job.kind !== 'message' || job.fromHireId || job.askId) return null;
  const person = people?.find((p) => p.id === job.requestedBy);
  return person ? speakerLine(person, person.id === ownerId) : null;
}

/** The line a run sees above a message, naming who wrote it. */
export function speakerLine(person: Pick<DirectoryPerson, 'name' | 'title'>, isOwner: boolean): string {
  const role = [person.title, isOwner ? 'your owner' : ''].filter(Boolean).join(', ') || 'colleague';
  return `${person.name} (${role}) messaged you; your reply goes to them.`;
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function hoursProblem(h: unknown): string | null {
  if (h === null) return null;
  const v = h as Partial<WorkingHours> | undefined;
  const days = Array.isArray(v?.days) ? v.days : [];
  if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6) || new Set(days).size !== days.length) return 'Pick the days they work.';
  if (typeof v?.start !== 'string' || typeof v.end !== 'string' || !HH_MM.test(v.start) || !HH_MM.test(v.end)) return 'Working hours are HH:MM, such as 09:00.';
  return v.start < v.end ? null : 'Working hours end after they start.';
}

/** The fields person_write carries, or why the owner's input can't be sent. */
export function personFieldsFrom(input: unknown, personId: string | null): { fields: PersonFields } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'The person form sent nothing.' };
  const v = input as Record<string, unknown>;
  const text = (k: string) => {
    const value = v[k];
    return typeof value === 'string' ? value.trim() : '';
  };
  const name = text('name');
  if (!name || name.length > MAX_NAME) return { error: `A name is 1 to ${MAX_NAME} characters.` };
  const title = text('title');
  if (title.length > MAX_PERSON_TITLE) return { error: `A title is at most ${MAX_PERSON_TITLE} characters.` };
  const about = text('about');
  const responsibilities = text('responsibilities');
  if (about.length > MAX_PERSON_TEXT || responsibilities.length > MAX_PERSON_TEXT) return { error: `About and responsibilities are at most ${MAX_PERSON_TEXT} characters each.` };
  const aliases = Array.isArray(v.aliases) ? [...new Set(v.aliases.filter((a): a is string => typeof a === 'string').map((a) => a.trim()).filter(Boolean))] : [];
  if (aliases.length > MAX_ALIASES) return { error: `Give at most ${MAX_ALIASES} other names.` };
  if (aliases.some((a) => a.length > MAX_NAME)) return { error: `Each other name is at most ${MAX_NAME} characters.` };
  const login = text('githubLogin').replace(/^@/, '');
  if (login && !GITHUB_LOGIN.test(login)) return { error: "That isn't a GitHub username." };
  const email = text('email');
  if (email && (email.length > MAX_PERSON_EMAIL || !EMAIL.test(email))) return { error: "That isn't an email address." };
  const timezone = text('timezone');
  if (timezone && !knownZone(timezone)) return { error: `${timezone} isn't a time zone, such as America/New_York.` };
  const hours = v.workingHours ?? null;
  const problem = hoursProblem(hours);
  if (problem) return { error: problem };
  const managerId = v.managerId ?? null;
  if (managerId !== null && (typeof managerId !== 'string' || !UUID.test(managerId) || managerId === personId)) return { error: 'Pick a manager from the list.' };
  const workingHours = hours === null ? null : { days: [...(hours as WorkingHours).days].sort((a, b) => a - b), start: (hours as WorkingHours).start, end: (hours as WorkingHours).end };
  return { fields: { name, title, about, responsibilities, aliases, githubLogin: login || null, timezone: timezone || null, workingHours, managerId, ...(email ? { email } : {}) } };
}

/** Only an admin may send a name, other names or GitHub login, so an edit leaves out the ones it did not change. */
export function changedFields(fields: PersonFields, current: Pick<DirectoryPerson, 'name' | 'aliases' | 'githubLogin'>): PersonFields {
  const { name, aliases, githubLogin, ...rest } = fields;
  return {
    ...rest,
    ...(name === current.name ? {} : { name }),
    ...(aliases && aliases.join('\n') === current.aliases.join('\n') ? {} : { aliases }),
    ...(githubLogin === current.githubLogin ? {} : { githubLogin }),
  };
}

/** Whether making managerId this person's manager would put them under themselves. */
export function managerCycle(people: Pick<DirectoryPerson, 'id' | 'managerId'>[], personId: string, managerId: string): boolean {
  const byId = new Map(people.map((p) => [p.id, p.managerId]));
  const seen = new Set<string>();
  for (let at: string | null | undefined = managerId; at && !seen.has(at); at = byId.get(at)) {
    if (at === personId) return true;
    seen.add(at);
  }
  return false;
}
