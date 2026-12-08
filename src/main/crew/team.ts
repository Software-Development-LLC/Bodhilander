/** A hire's lead and direct reports, from the synced hires of its owner. */
import type Database from 'better-sqlite3';
import { MAX_LEAD_CHAIN } from './protocol';

export interface TeamMate {
  hireId: string;
  name: string;
  relation: 'lead' | 'report';
}

export interface TeamHire {
  hireId: string;
  name: string;
  state: string;
  leadHireId: string | null;
  reportsToPersonId?: string | null;
}

/** A hire that can lead or report: not let go, and past provisioning. */
export const onTeam = (state: string): boolean => state !== 'let_go' && !state.startsWith('provisioning');

export function teamHires(db: Database.Database): TeamHire[] {
  const rows = db.prepare(`SELECT hire_id, data FROM crew_hire_cache WHERE rev > 0`).all() as { hire_id: string; data: string }[];
  return rows.flatMap((row) => {
    try {
      const body = JSON.parse(row.data) as Record<string, unknown>;
      return [{
        hireId: row.hire_id,
        name: typeof body.name === 'string' ? body.name : row.hire_id,
        state: typeof body.state === 'string' ? body.state : 'active',
        leadHireId: typeof body.leadHireId === 'string' ? body.leadHireId : null,
        reportsToPersonId: typeof body.reportsToPersonId === 'string' ? body.reportsToPersonId : null,
      }];
    } catch {
      return [];
    }
  });
}

/** The lead, when it is still on the team, then the direct reports on the team. */
export function teamOf(hires: TeamHire[], hireId: string): TeamMate[] {
  const self = hires.find((h) => h.hireId === hireId);
  const lead = self?.leadHireId ? hires.find((h) => h.hireId === self.leadHireId && onTeam(h.state)) : undefined;
  const reports = hires.filter((h) => h.hireId !== hireId && h.leadHireId === hireId && onTeam(h.state));
  return [
    ...(lead ? [{ hireId: lead.hireId, name: lead.name, relation: 'lead' as const }] : []),
    ...reports.map((h) => ({ hireId: h.hireId, name: h.name, relation: 'report' as const })),
  ];
}

/** A teammate named by hire id or, ignoring case, by name. */
export function findTeammate(team: TeamMate[], wanted: string): TeamMate | null {
  const key = wanted.trim().toLowerCase();
  return team.find((m) => m.hireId === key) ?? team.find((m) => m.name.toLowerCase() === key) ?? null;
}

/** Hires above this one, nearest first; stops on a cycle. */
function chainAbove(hires: TeamHire[], hireId: string): TeamHire[] {
  const byId = new Map(hires.map((h) => [h.hireId, h]));
  const above: TeamHire[] = [];
  const seen = new Set([hireId]);
  for (let lead = byId.get(hireId)?.leadHireId; lead && !seen.has(lead); lead = byId.get(lead)?.leadHireId) {
    seen.add(lead);
    const hire = byId.get(lead);
    if (!hire || !onTeam(hire.state)) break;
    above.push(hire);
  }
  return above;
}

/** Levels in this hire's subtree, itself included. */
function levelsBelow(hires: TeamHire[], hireId: string, seen = new Set<string>()): number {
  if (seen.has(hireId)) return 0;
  seen.add(hireId);
  const reports = hires.filter((h) => h.leadHireId === hireId && onTeam(h.state));
  return 1 + Math.max(0, ...reports.map((r) => levelsBelow(hires, r.hireId, seen)));
}

/** The hires this one (null for a new hire) may report to: on the team, not itself or below it, and inside the depth limit. */
export function leadChoices(hires: TeamHire[], hireId: string | null): TeamHire[] {
  const height = hireId ? levelsBelow(hires, hireId) : 1;
  return hires
    .filter((h) => onTeam(h.state) && h.hireId !== hireId)
    .filter((h) => !hireId || !chainAbove(hires, h.hireId).some((a) => a.hireId === hireId))
    .filter((h) => chainAbove(hires, h.hireId).length + 1 + height <= MAX_LEAD_CHAIN)
    .sort((a, b) => a.name.localeCompare(b.name));
}
