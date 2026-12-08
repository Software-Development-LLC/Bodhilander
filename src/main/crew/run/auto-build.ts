/**
 * Automatic builds from the board: an open issue on a hire's product board, in its repos, set
 * Build By: Bot and Approved for Development and never built here, is handed to the hire to build.
 * One at a time: the next waits until the hire's last build PRs are green and approved.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { CREW_ORG } from '../gateway/argv';
import { MAX_TOKEN_REPOS, type Product } from '../protocol';
import { openPrsOf } from './build-prs';
import { trustedReview, type GithubReads, type IssueField, type PrReview } from './github-reads';
import { MAX_BUILD_RUNS } from './slots';

export const BUILD_BY_FIELD = 'Build By';
export const BUILD_BY_BOT = 'Bot';
export const APPROVED_FIELD = 'Approved for Development';
export const APPROVED = 'Approved';
export const AUTO_BUILD_EVERY_MS = 10 * 60_000;
const NEVER_BUILT = new Set([`${CREW_ORG}/bodhi-code`]);

export interface AutoHire {
  hireId: string;
  boards: number[];
  /** The repos its board token is asked for. */
  repos: string[];
  buildable(repo: string): boolean;
}

type HireGithub = { access: string; repos: string[]; products: string[] };

const full = (name: string): string => (name.includes('/') ? name : `${CREW_ORG}/${name}`).toLowerCase();
const bare = (repo: string): string => repo.slice(repo.indexOf('/') + 1);

function globMatches(glob: string, name: string): boolean {
  const body = glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`, 'i').test(name);
}

/** In a product's scope the way the Hub reads it: a listed name, or a pattern no exclusion matches. */
function inProduct(p: Product, repo: string): boolean {
  if (full(repo).split('/')[0] !== CREW_ORG) return false;
  const name = bare(full(repo));
  if ((p.repos ?? []).some((r) => r.toLowerCase() === name)) return true;
  return (p.patterns ?? []).some((g) => globMatches(g, name)) && !(p.exclude ?? []).some((g) => globMatches(g, name));
}

/** The hires this machine may build for automatically: write roles whose products have a board. */
export function autoHires(db: Database.Database, catalog: Product[] | null, github: (hireId: string) => HireGithub, runsHere: (hireId: string) => boolean): AutoHire[] {
  const ids = (db.prepare(`SELECT hire_id FROM crew_hire_cache ORDER BY hire_id`).all() as { hire_id: string }[]).map((r) => r.hire_id);
  const out: AutoHire[] = [];
  for (const hireId of ids) {
    if (!runsHere(hireId)) continue;
    const g = github(hireId);
    if (g.access !== 'write') continue;
    const products = (catalog ?? []).filter((p) => g.products.includes(p.id));
    const boards = [...new Set(products.map((p) => p.board).filter((b): b is number => Number.isSafeInteger(b) && (b as number) > 0))];
    if (boards.length === 0) continue;
    const listed = [...new Set([...g.repos.map(full), ...products.flatMap((p) => (p.repos ?? []).map(full))])].filter((r) => !NEVER_BUILT.has(r));
    out.push({
      hireId,
      boards,
      repos: listed.slice(0, MAX_TOKEN_REPOS),
      buildable: (repo) => !NEVER_BUILT.has(full(repo)) && (listed.includes(full(repo)) || products.some((p) => inProduct(p, repo))),
    });
  }
  return out;
}

const option = (fields: IssueField[], name: string): string | null => fields.find((f) => f.name === name)?.option ?? null;

/** Approved by an org reviewer other than its author, with no org reviewer still asking for changes. */
export function approvedByOrg(reviews: PrReview[], author: string | null): boolean {
  const latest = new Map<string, string>();
  const ordered = [...reviews];
  ordered.sort((a, b) => a.id - b.id);
  for (const r of ordered) {
    const login = r.login?.toLowerCase() ?? '';
    if (login && login !== author?.toLowerCase() && trustedReview(r) && r.state !== 'COMMENTED' && r.state !== 'PENDING') latest.set(login, r.state);
  }
  const states = [...latest.values()];
  return states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED');
}

export function autoBuildTurn(repo: string, issue: number): string {
  return (
    `Automatic build: ${repo}#${issue}\n\n` +
    `${repo}#${issue} is on your board, set ${BUILD_BY_FIELD}: ${BUILD_BY_BOT} and ${APPROVED_FIELD}: ${APPROVED}, and has not been built. ` +
    `Start its build now with \`start_build\` (repo ${repo}, issue ${issue}), without asking the owner; say in why that it was handed to you on the board. ` +
    'Then tell the owner in one line that it started.'
  );
}

export interface AutoBuildDeps {
  db: Database.Database;
  reads: GithubReads;
  /** Whether the connected Hub reads boards and takes builds. */
  enabled(): boolean;
  hires(): AutoHire[];
  token(hireId: string, repos: string[]): Promise<string | null>;
  /** The org boards token minted beside a repo token for `repos`; a repo token never reads a board. */
  boardsToken(hireId: string, repos: string[]): Promise<string | null>;
  /** Queues a turn for the hire once per key: its job id, or null when it cannot run here now. */
  queue(hireId: string, key: string, text: string): string | null;
  maxBuildRuns?: number;
  now?(): number;
}

export class AutoBuilder {
  private busy = false;

  constructor(private readonly deps: AutoBuildDeps) {}

  private everBuilt(repo: string, issue: number): boolean {
    const { db } = this.deps;
    return !!db.prepare(`SELECT 1 FROM crew_build WHERE lower(repo) = ? AND issue = ?`).get(repo, issue) || !!db.prepare(`SELECT 1 FROM crew_auto_build WHERE repo = ? AND issue = ?`).get(repo, issue);
  }

  private async prHolds(hireId: string, pr: { repo: string; number: number }): Promise<boolean> {
    const token = await this.deps.token(hireId, [pr.repo]);
    if (!token) return true;
    const snap = await this.deps.reads.pr(token, pr.repo, pr.number);
    if (snap.closed) return false;
    if (!approvedByOrg(snap.reviews, snap.author) || !snap.headSha) return true;
    return !(await this.deps.reads.checksGreen(token, pr.repo, snap.headSha));
  }

  /** A build of the hire waits, runs or is still handed over, or one of its PRs is not green and approved. */
  private async held(hireId: string): Promise<boolean> {
    const { db } = this.deps;
    if (db.prepare(`SELECT 1 FROM crew_build WHERE hire_id = ? AND state IN ('queued', 'running')`).get(hireId)) return true;
    const handed = db.prepare(`SELECT 1 FROM crew_auto_build a JOIN crew_job j ON j.id = a.job_id WHERE a.hire_id = ? AND j.state IN ('queued', 'running', 'parked')`).get(hireId);
    if (handed) return true;
    for (const pr of openPrsOf(db, hireId)) {
      const holds = await this.prHolds(hireId, pr).catch((err) => {
        writeAudit(db, hireId, 'auto-build-read-failed', { repo: pr.repo, number: pr.number, error: String(err instanceof Error ? err.message : err).slice(0, 200) });
        return true;
      });
      if (holds) return true;
    }
    return false;
  }

  private machineFull(): boolean {
    const row = this.deps.db.prepare(`SELECT COUNT(*) AS n FROM crew_build WHERE job_id IS NOT NULL AND state IN ('queued', 'running')`).get() as { n: number };
    return row.n >= (this.deps.maxBuildRuns ?? MAX_BUILD_RUNS);
  }

  private async fieldsOf(hireId: string, repo: string, issue: number): Promise<IssueField[] | null> {
    const token = await this.deps.token(hireId, [repo]);
    return token ? this.deps.reads.issueFields(token, repo, issue).catch(() => null) : null;
  }

  /** True when an issue was handed over. */
  private async forHire(hire: AutoHire): Promise<boolean> {
    if (hire.repos.length === 0 || (await this.held(hire.hireId)) || this.machineFull()) return false;
    const boardsToken = await this.deps.boardsToken(hire.hireId, hire.repos);
    if (!boardsToken) return false;
    for (const board of hire.boards) {
      const { issues, redacted } = await this.deps.reads.boardIssues(boardsToken, board);
      if (redacted > 0) writeAudit(this.deps.db, hire.hireId, 'auto-build-board-redacted', { board, redacted });
      for (const i of issues) {
        if (!hire.buildable(i.repo) || this.everBuilt(i.repo, i.number)) continue;
        const fields = await this.fieldsOf(hire.hireId, i.repo, i.number);
        if (!fields || option(fields, BUILD_BY_FIELD) !== BUILD_BY_BOT || option(fields, APPROVED_FIELD) !== APPROVED) continue;
        const jobId = this.deps.queue(hire.hireId, `auto-build:${i.repo}#${i.number}`, autoBuildTurn(i.repo, i.number));
        if (!jobId) return false;
        this.deps.db.prepare(`INSERT OR IGNORE INTO crew_auto_build (repo, issue, hire_id, job_id, created_at) VALUES (?, ?, ?, ?, ?)`).run(i.repo, i.number, hire.hireId, jobId, (this.deps.now ?? Date.now)());
        writeAudit(this.deps.db, hire.hireId, 'auto-build-handed', { repo: i.repo, issue: i.number });
        return true;
      }
    }
    return false;
  }

  async poll(): Promise<number> {
    if (this.busy || !this.deps.enabled()) return 0;
    this.busy = true;
    let handed = 0;
    try {
      for (const hire of this.deps.hires()) {
        try {
          if (await this.forHire(hire)) handed += 1;
        } catch (err) {
          writeAudit(this.deps.db, hire.hireId, 'auto-build-read-failed', { error: String(err instanceof Error ? err.message : err).slice(0, 200) });
        }
      }
    } finally {
      this.busy = false;
    }
    return handed;
  }
}
