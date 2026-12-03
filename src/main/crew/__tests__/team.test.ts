import { describe, expect, test } from 'bun:test';
import { findTeammate, leadChoices, onTeam, teamOf, type TeamHire } from '../team';

const h = (hireId: string, leadHireId: string | null = null, state = 'active'): TeamHire => ({ hireId, name: hireId.toUpperCase(), state, leadHireId });

describe('a hire team', () => {
  test('is the lead on the team, then the direct reports on the team', () => {
    const hires = [h('me', 'boss'), h('boss'), h('r1', 'me'), h('r2', 'me', 'let_go'), h('r3', 'me', 'provisioning'), h('peer', 'boss'), h('grand', 'r1')];
    expect(teamOf(hires, 'me')).toEqual([
      { hireId: 'boss', name: 'BOSS', relation: 'lead' },
      { hireId: 'r1', name: 'R1', relation: 'report' },
    ]);
  });

  test('a let-go lead is no lead', () => {
    expect(teamOf([h('me', 'boss'), h('boss', null, 'let_go')], 'me')).toEqual([]);
  });

  test('held and paused hires stay on the team; let go and provisioning do not', () => {
    expect(['active', 'held:signed-out', 'paused:backstop'].every(onTeam)).toBe(true);
    expect(['let_go', 'provisioning', 'provisioning:failed'].some(onTeam)).toBe(false);
  });

  test('a teammate is found by id or by name in any case', () => {
    const team = teamOf([h('me', 'boss'), h('boss')], 'me');
    expect(findTeammate(team, 'boss')?.hireId).toBe('boss');
    expect(findTeammate(team, ' BoSs ')?.hireId).toBe('boss');
    expect(findTeammate(team, 'me')).toBeNull();
  });
});

describe('who a hire may report to', () => {
  const ids = (hires: TeamHire[]) => hires.map((x) => x.hireId);

  test('a new hire may report to anyone on the team at depth 1 or 2', () => {
    const hires = [h('top'), h('mid', 'top'), h('low', 'mid'), h('gone', null, 'let_go')];
    expect(ids(leadChoices(hires, null))).toEqual(['mid', 'top']);
  });

  test('never itself or anyone below it', () => {
    const hires = [h('a'), h('b', 'a'), h('c'), h('d', 'c')];
    expect(ids(leadChoices(hires, 'a'))).toEqual(['c']);
  });

  test('a hire with a report needs a lead at the top', () => {
    const hires = [h('a'), h('b', 'a'), h('x'), h('y', 'x')];
    expect(ids(leadChoices(hires, 'a'))).toEqual(['x']);
  });

  test('a hire two levels deep can have no lead at all', () => {
    const hires = [h('a'), h('b', 'a'), h('c', 'b'), h('x')];
    expect(ids(leadChoices(hires, 'a'))).toEqual([]);
  });

  test('a cycle in synced data does not loop', () => {
    const hires = [h('a', 'b'), h('b', 'a'), h('c')];
    expect(ids(leadChoices(hires, null))).toContain('c');
  });
});
