import { CREW_ORG } from './gateway/argv';
import type { Product } from './protocol';

/** The project boards of a hire's products, each once, with the repos the catalog lists for it. */
export function productBoards(products: readonly string[], catalog: readonly Product[] | null): { label: string; board: number; repos: string[] }[] {
  const seen = new Set<number>();
  const out: { label: string; board: number; repos: string[] }[] = [];
  for (const p of catalog ?? []) {
    if (!products.includes(p.id) || p.board === undefined || seen.has(p.board)) continue;
    seen.add(p.board);
    out.push({ label: p.label, board: p.board, repos: (p.repos ?? []).map((r) => (r.includes('/') ? r : `${CREW_ORG}/${r}`).toLowerCase()) });
  }
  return out;
}
