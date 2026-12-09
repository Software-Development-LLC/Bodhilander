import type Database from 'better-sqlite3';

/** The Bodhi API, reachable with no credential from the chat runs of a hire opted in to it. Its answers carry customer-entered text. */
export const BODHI_API_DOMAIN = 'api.gobodhi.com';
/** Taints on use, when a command names the domain, never at run start; a command that hides the domain is a known gap. */
export const BODHI_API_TAINT = 'gobodhi-api';

/** Off unless the hire's record says true. */
export function hireUsesBodhiApi(db: Database.Database, hireId: string): boolean {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    return (JSON.parse(row?.data ?? '{}') as { bodhiApi?: unknown }).bodhiApi === true;
  } catch {
    return false;
  }
}
