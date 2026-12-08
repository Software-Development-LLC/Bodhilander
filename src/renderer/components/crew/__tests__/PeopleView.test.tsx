import { afterEach, describe, expect, test } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { orgChart, PeopleView, type PeopleApi } from '../PeopleView';
import type { CrewEditResult, CrewHireSummary, CrewPeople, CrewPerson, CrewPersonInput } from '../../../../shared/types';

afterEach(cleanup);

const person = (over: Partial<CrewPerson>): CrewPerson => ({
  id: 'p-owner',
  name: 'Brannon Bowden',
  title: 'Founder',
  githubLogin: null,
  aliases: [],
  about: '',
  responsibilities: '',
  workingHours: null,
  timezone: '',
  managerId: null,
  ...over,
});

const hire = (over: Partial<CrewHireSummary>): CrewHireSummary => ({
  hireId: 'h1',
  name: 'Care PO',
  roleId: 'care-po',
  state: 'active',
  activity: 'idle',
  cause: null,
  accountLabel: 'Work',
  leadHireId: null,
  canLead: true,
  ...over,
});

const owner = person({});
const ada = person({ id: 'p-ada', name: 'Ada Ops', title: 'Head of Ops', managerId: 'p-owner' });
const hires = [hire({ reportsToPersonId: 'p-ada' }), hire({ hireId: 'h2', name: 'Care Dev', roleId: 'care-dev', leadHireId: 'h1' }), hire({ hireId: 'h3', name: 'Loose', roleId: 'misc' })];

function api(over: Partial<PeopleApi> = {}, people: CrewPeople = { people: [owner, ada], ownerId: 'p-owner' }) {
  const writes: [string | null, CrewPersonInput][] = [];
  const a: PeopleApi & { writes: typeof writes } = {
    writes,
    listPeople: async () => people,
    listHires: async () => hires,
    writePerson: async (id, input): Promise<CrewEditResult> => (writes.push([id, input]), { ok: true }),
    ...over,
  };
  return a;
}

describe('the org chart', () => {
  test('people sit under their manager, hires under their person, and reports under their lead', () => {
    const rows = orgChart([owner, ada], hires, 'p-owner').map((r) => `${'  '.repeat(r.depth)}${r.name}${r.owner ? ' *' : ''}`);
    expect(rows).toEqual(['Brannon Bowden *', '  Ada Ops', '    Care PO', '      Care Dev', 'Loose']);
  });

  test('a let-go hire is left off the chart', () => {
    const rows = orgChart([owner, ada], [...hires, hire({ hireId: 'h-gone', name: 'Gone PO', activity: 'let-go' })], 'p-owner').map((r) => r.name);
    expect(rows).not.toContain('Gone PO');
    expect(rows).toContain('Care PO');
  });

  test('a manager cycle or an unknown manager still lists everyone once', () => {
    const a = person({ id: 'a', name: 'A', managerId: 'b' });
    const b = person({ id: 'b', name: 'B', managerId: 'a' });
    const c = person({ id: 'c', name: 'C', managerId: 'gone' });
    const rows = orgChart([a, b, c], [hire({ reportsToPersonId: 'gone' })], null);
    expect(rows.map((r) => r.name).sort()).toEqual(['A', 'B', 'C', 'Care PO']);
  });
});

describe('the People screen', () => {
  test('shows the chart, with the owner marked', async () => {
    render(<PeopleView api={api()} />);
    const chart = await screen.findByRole('list', { name: 'Org chart' });
    expect(within(chart).getByText('Founder · you')).toBeTruthy();
    expect(within(chart).getByText('care-dev · hire')).toBeTruthy();
  });

  test('says so when the Hub serves no directory', async () => {
    render(<PeopleView api={api({}, null)} />);
    await screen.findByText('People appear here once Crew Hub serves a directory.');
  });

  test('adds a person through the form, and the input reaches writePerson', async () => {
    const a = api();
    render(<PeopleView api={a} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add a person' }));
    const form = screen.getByRole('group', { name: 'Add a person' });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: 'Grace' } });
    fireEvent.change(within(form).getByLabelText(/^Title/), { target: { value: 'QA lead' } });
    fireEvent.change(within(form).getByLabelText(/^Reports to/), { target: { value: 'p-ada' } });
    fireEvent.change(within(form).getByLabelText(/^Other names/), { target: { value: 'G, Gracie' } });
    fireEvent.change(within(form).getByLabelText(/^Email/), { target: { value: 'grace@example.com' } });
    fireEvent.click(within(form).getByLabelText(/Set working hours/));
    fireEvent.click(within(form).getByLabelText('Fri'));
    fireEvent.click(within(form).getByRole('button', { name: 'Add person' }));
    await waitFor(() => expect(a.writes.length).toBe(1));
    const [id, input] = a.writes[0];
    expect(id).toBeNull();
    expect(input).toMatchObject({ name: 'Grace', title: 'QA lead', managerId: 'p-ada', aliases: ['G', 'Gracie'], email: 'grace@example.com', workingHours: { days: [1, 2, 3, 4], start: '09:00', end: '17:00' } });
    await screen.findByText('Added Grace.');
  });

  test('edits a person from the chart, and a refusal shows in the form', async () => {
    const a = api({ writePerson: async () => ({ ok: false, error: 'That would put Ada Ops under themselves.' }) });
    render(<PeopleView api={a} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ada Ops' }));
    const form = screen.getByRole('group', { name: 'Edit Ada Ops' });
    expect((within(form).getByLabelText(/^Title/) as HTMLInputElement).value).toBe('Head of Ops');
    expect((within(form).getByLabelText(/^Email/) as HTMLInputElement).value).toBe('');
    const manager = within(form).getByLabelText(/^Reports to/) as HTMLSelectElement;
    expect([...manager.options].map((o) => o.textContent)).toEqual(['No one', 'Brannon Bowden']);
    fireEvent.click(within(form).getByRole('button', { name: 'Save person' }));
    expect((await within(form).findByRole('alert')).textContent).toBe('That would put Ada Ops under themselves.');
  });

  test('a saved edit sends the person id and reloads the chart', async () => {
    let reads = 0;
    const a = api({ listPeople: async () => (reads++, { people: [owner, ada], ownerId: 'p-owner' }) });
    render(<PeopleView api={a} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ada Ops' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save person' }));
    await screen.findByText('Saved Ada Ops.');
    expect(a.writes[0][0]).toBe('p-ada');
    expect(reads).toBe(2);
    expect(screen.queryByRole('group', { name: 'Edit Ada Ops' })).toBeNull();
  });
});
