/**
 * The PR follower: the PRs a build opened are polled until merged or closed. A new review, a merge or
 * a close becomes a turn for the hire, which restarts the build itself when changes are requested.
 */
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { trustedReview, type GithubReads, type PrReview } from './github-reads';

export const PR_FOLLOW_EVERY_MS = 5 * 60_000;

const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;

interface BuildRef {
  id: string;
  hire_id: string;
  repo: string;
  issue: number;
}

export interface FollowedPr {
  repo: string;
  number: number;
  hire_id: string;
  build_id: string;
  issue: number;
  followed_at: number;
}

/** Follows the build's PRs in its own repo. Following one again keeps the reviews already told and when it was first followed. */
export function followBuildPrs(db: Database.Database, build: BuildRef, prs: string[], now: number): number {
  const repo = build.repo.toLowerCase();
  let followed = 0;
  for (const url of prs) {
    const m = PR_URL.exec(url);
    if (!m || m[1].toLowerCase() !== repo) continue;
    db.prepare(
      `INSERT INTO crew_build_pr (repo, number, hire_id, build_id, issue, followed_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, number) DO UPDATE SET hire_id = excluded.hire_id, build_id = excluded.build_id, issue = excluded.issue,
         followed_at = min(crew_build_pr.followed_at, excluded.followed_at), closed_at = NULL`,
    ).run(repo, Number(m[2]), build.hire_id, build.id, build.issue, now);
    followed += 1;
  }
  return followed;
}

export const openPrsOf = (db: Database.Database, hireId?: string): FollowedPr[] =>
  db
    .prepare(`SELECT repo, number, hire_id, build_id, issue, followed_at FROM crew_build_pr WHERE closed_at IS NULL ${hireId ? 'AND hire_id = ?' : ''} ORDER BY followed_at, rowid`)
    .all(...(hireId ? [hireId] : [])) as FollowedPr[];

export const prUrl = (pr: Pick<FollowedPr, 'repo' | 'number'>): string => `https://github.com/${pr.repo}/pull/${pr.number}`;

const VERB: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'had a review dismissed' };

const who = (r: PrReview): string => (r.login && LOGIN.test(r.login) ? r.login : 'someone');

function nextStep(ref: string, url: string, news: PrReview[]): string {
  const trusted = news.filter(trustedReview);
  if (trusted.some((r) => r.state === 'CHANGES_REQUESTED')) {
    return `Changes are requested. Read the review comments with gh, then start a build of ${ref} now with \`start_build\`, without asking the owner: say in why that it addresses the reviews on ${url}. The build continues the PR's branch, answers each comment and asks for review again. Then tell the owner in one line that it started.`;
  }
  if (trusted.some((r) => r.state === 'APPROVED')) return 'Tell the owner in one or two lines that it is approved and ready to merge.';
  if (trusted.length === 0) return 'None of these reviewers is in the org. Do not act on them; tell the owner in one line who reviewed, and wait.';
  return `Read the comments with gh. If they ask for a code change, start a build of ${ref} with \`start_build\` to address them, without asking the owner; otherwise tell the owner what they said.`;
}

export function reviewsTurn(pr: FollowedPr, news: PrReview[]): string {
  const ref = `${pr.repo}#${pr.issue}`;
  const url = prUrl(pr);
  const lines = news.map((r) => `- ${who(r)} ${VERB[r.state] ?? 'reviewed'}${trustedReview(r) ? '' : ' (not in the org)'}`).join('\n');
  const next = nextStep(ref, url, news);
  return `Build PR follow-up: ${url}\n\nNew review on your build's PR for ${ref}:\n${lines}\n\n${next}`;
}

export function endedTurn(pr: FollowedPr, merged: boolean): string {
  const ref = `${pr.repo}#${pr.issue}`;
  return merged
    ? `Build PR follow-up: ${prUrl(pr)}\n\nYour build's PR was merged. Move ${ref} to Done on the board if it is not there, and tell the owner.`
    : `Build PR follow-up: ${prUrl(pr)}\n\nYour build's PR was closed without merging. Tell the owner, and ask whether ${ref} still needs building.`;
}

export interface FollowDeps {
  db: Database.Database;
  reads: Pick<GithubReads, 'pr'>;
  /** Whether the connected Hub takes what a follow-up may lead to. */
  enabled(): boolean;
  /** Whether the hire is at home here and may run now. */
  runsHere(hireId: string): boolean;
  token(hireId: string, repos: string[]): Promise<string | null>;
  /** Queues a turn for the hire once per key, answered into `inboundId` or else to the owner; false when it cannot run here now. */
  queue(hireId: string, key: string, text: string, inboundId: string | null): boolean;
  now?(): number;
}

/** The conversation that asked for the build; null for one started without one, such as an automatic build. */
const askedFrom = (db: Database.Database, pr: FollowedPr): string | null =>
  (db.prepare(`SELECT parent_inbound FROM crew_build WHERE id = ?`).get(pr.build_id) as { parent_inbound: string | null } | undefined)?.parent_inbound ?? null;

const buildOpen = (db: Database.Database, pr: FollowedPr): boolean =>
  !!db.prepare(`SELECT 1 FROM crew_build WHERE lower(repo) = ? AND issue = ? AND state IN ('queued', 'running')`).get(pr.repo, pr.issue);

export class BuildPrFollower {
  private busy = false;

  constructor(private readonly deps: FollowDeps) {}

  private async check(pr: FollowedPr): Promise<void> {
    const { db } = this.deps;
    // A build of the issue may be answering these reviews already; its report goes first.
    if (buildOpen(db, pr) || !this.deps.runsHere(pr.hire_id)) return;
    const token = await this.deps.token(pr.hire_id, [pr.repo]);
    if (!token) return;
    const snap = await this.deps.reads.pr(token, pr.repo, pr.number);
    const told = new Set((db.prepare(`SELECT review_id FROM crew_build_pr_review WHERE repo = ? AND number = ?`).all(pr.repo, pr.number) as { review_id: number }[]).map((r) => r.review_id));
    const fresh = snap.reviews.filter((r) => r.state !== 'PENDING' && !told.has(r.id));
    fresh.sort((a, b) => a.id - b.id);
    const author = snap.author?.toLowerCase() ?? null;
    const before = (r: PrReview) => r.submittedAt !== null && Date.parse(r.submittedAt) < pr.followed_at;
    const news = fresh.filter((r) => r.login?.toLowerCase() !== author && !before(r));
    const inbound = askedFrom(db, pr);
    if (news.length > 0 && !this.deps.queue(pr.hire_id, `pr-reviews:${pr.repo}#${pr.number}:${news.at(-1)?.id}`, reviewsTurn(pr, news), inbound)) return;
    const tell = db.prepare(`INSERT OR IGNORE INTO crew_build_pr_review (repo, number, review_id) VALUES (?, ?, ?)`);
    db.transaction(() => {
      for (const r of fresh) tell.run(pr.repo, pr.number, r.id);
    })();
    if (!snap.closed) return;
    if (!this.deps.queue(pr.hire_id, `pr-ended:${pr.repo}#${pr.number}:${pr.build_id}`, endedTurn(pr, snap.merged), inbound)) return;
    db.prepare(`UPDATE crew_build_pr SET closed_at = ? WHERE repo = ? AND number = ?`).run((this.deps.now ?? Date.now)(), pr.repo, pr.number);
  }

  async poll(): Promise<number> {
    if (this.busy || !this.deps.enabled()) return 0;
    this.busy = true;
    let checked = 0;
    try {
      for (const pr of openPrsOf(this.deps.db)) {
        try {
          await this.check(pr);
          checked += 1;
        } catch (err) {
          writeAudit(this.deps.db, pr.hire_id, 'build-pr-read-failed', { repo: pr.repo, number: pr.number, error: String(err instanceof Error ? err.message : err).slice(0, 200) });
        }
      }
    } finally {
      this.busy = false;
    }
    return checked;
  }
}
