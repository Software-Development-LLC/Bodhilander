import { describe, expect, it } from 'bun:test';
import * as path from 'path';
import type { CleanupOwnerRow } from '../../repositories/runs';
import { createRunOwnership } from '../run-ownership';

const WT = path.resolve('/work/_wt-co-130-api');
const row = (over: Partial<CleanupOwnerRow>): CleanupOwnerRow => ({
  runId: 'r', repo: 'api', worktree: WT, scratch: `${WT}-scratch`, branch: 'feat/CO-130-api', base: 'development', prNumber: 5, prUrl: null, live: false, ...over,
});
const slugify = (k: string): string => k.toLowerCase().replace(/ /g, '-');
const make = (owners: CleanupOwnerRow[], live: string[] = [], caseInsensitive = false) =>
  createRunOwnership({ owners: () => owners, liveInitiativeKeys: () => live, slugify, caseInsensitive });

describe('createRunOwnership', () => {
  it('is none for a folder no run names', () => {
    expect(make([row({})])(path.resolve('/work/_wt-other-api'))).toBe('none');
  });

  it('is finished when only finished runs name the folder, or its scratch sibling', () => {
    const own = make([row({})]);
    expect(own(WT)).toBe('finished');
    expect(own(`${WT}-scratch`)).toBe('finished');
  });

  it('is live when any live run names it, even beside a finished one', () => {
    expect(make([row({ runId: 'old' }), row({ runId: 'new', live: true })])(WT)).toBe('live');
    expect(make([row({ runId: 'new', live: true })])(`${WT}-scratch`)).toBe('live');
  });

  it('is live for a folder under a live initiative before any owner row exists (a run still preparing)', () => {
    const own = make([row({})], ['CO-130']);
    expect(own(WT)).toBe('live');
    expect(own(`${WT}-scratch`)).toBe('live');
    expect(own(path.resolve('/work/_wt-co-130-web'))).toBe('live');
  });

  it('does not hold a folder of another initiative', () => {
    expect(make([], ['CO-130'])(path.resolve('/work/_wt-co-13-api'))).toBe('none');
    expect(make([], ['CO-131'])(WT)).toBe('none');
  });

  it('reads the sources on every call', () => {
    let owners: CleanupOwnerRow[] = [];
    const own = createRunOwnership({ owners: () => owners, liveInitiativeKeys: () => [], slugify, caseInsensitive: false });
    expect(own(WT)).toBe('none');
    owners = [row({ live: true })];
    expect(own(WT)).toBe('live');
  });

  it('compares paths without case where the file system does not care', () => {
    const upper = path.resolve('/WORK/_WT-CO-130-API');
    expect(make([row({ live: true })], [], true)(upper)).toBe('live');
    expect(make([row({ live: true })], [], false)(upper)).toBe('none');
    expect(make([], ['CO-130'], true)(upper)).toBe('live');
  });
});
