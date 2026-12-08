/**
 * The GitHub reads the PR follower and the automatic builder make from the main process, with a
 * token the Hub minted. Nothing read here reaches a run but logins, numbers and states.
 */
import { CREW_ORG } from '../gateway/argv';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_READ_TIMEOUT_MS = 30_000;
const MAX_PAGES = 10;

export interface PrReview {
  id: number;
  state: string;
  login: string | null;
  submittedAt: string | null;
  association: string | null;
}

export interface PrSnapshot {
  closed: boolean;
  merged: boolean;
  author: string | null;
  headSha: string | null;
  reviews: PrReview[];
}

export interface IssueField {
  name: string;
  option: string | null;
}

export type GithubFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface GithubReads {
  pr(token: string, repo: string, number: number): Promise<PrSnapshot>;
  checksGreen(token: string, repo: string, sha: string): Promise<boolean>;
  issueFields(token: string, repo: string, issue: number): Promise<IssueField[]>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** owner/name, lowercase, for a full or bare org repo name. */
const repoPath = (repo: string): string => {
  const [owner, name] = repo.includes('/') ? repo.split('/', 2) : [CREW_ORG, repo];
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
};

const PASSING = new Set(['success', 'neutral', 'skipped']);

function review(raw: unknown): PrReview | null {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.id) || typeof raw.state !== 'string') return null;
  const user = isRecord(raw.user) ? str(raw.user.login) : null;
  return { id: raw.id as number, state: raw.state, login: user, submittedAt: str(raw.submitted_at), association: str(raw.author_association) };
}

/** Org members, owners and collaborators: the reviewers whose word a hire acts on. */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const trustedReview = (r: PrReview): boolean => TRUSTED_ASSOCIATIONS.has(r.association ?? '');

export function githubReads(fetchImpl: GithubFetch = fetch as unknown as GithubFetch): GithubReads {
  const call = async (token: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetchImpl(`${GITHUB_API}/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(GITHUB_READ_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path.split('?', 1)[0]}`);
    return res.json();
  };

  const pr = async (token: string, repo: string, number: number): Promise<PrSnapshot> => {
    const base = `repos/${repoPath(repo)}/pulls/${number}`;
    const head = await call(token, base);
    if (!isRecord(head) || typeof head.state !== 'string') throw new Error('GitHub returned no PR');
    const reviews: PrReview[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await call(token, `${base}/reviews?per_page=100&page=${page}`);
      if (!Array.isArray(batch)) throw new Error('GitHub returned no review list');
      reviews.push(...batch.map(review).filter((r): r is PrReview => r !== null));
      if (batch.length < 100) break;
    }
    return {
      closed: head.state === 'closed',
      merged: head.merged === true,
      author: isRecord(head.user) ? str(head.user.login) : null,
      headSha: isRecord(head.head) ? str(head.head.sha) : null,
      reviews,
    };
  };

  const checksGreen = async (token: string, repo: string, sha: string): Promise<boolean> => {
    const commit = `repos/${repoPath(repo)}/commits/${encodeURIComponent(sha)}`;
    const runs: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await call(token, `${commit}/check-runs?per_page=100&page=${page}`);
      const batch = isRecord(body) && Array.isArray(body.check_runs) ? body.check_runs : null;
      if (!batch) throw new Error('GitHub returned no check runs');
      runs.push(...batch);
      if (batch.length < 100) break;
    }
    const status = await call(token, `${commit}/status`);
    if (!isRecord(status) || typeof status.state !== 'string') throw new Error('GitHub returned no commit status');
    const statuses = Number(status.total_count) || 0;
    if (runs.length === 0 && statuses === 0) return false;
    if (statuses > 0 && status.state !== 'success') return false;
    return runs.every((r) => isRecord(r) && r.status === 'completed' && PASSING.has(String(r.conclusion)));
  };

  const issueFields = async (token: string, repo: string, issue: number): Promise<IssueField[]> => {
    const body = await call(token, `repos/${repoPath(repo)}/issues/${issue}/issue-field-values`);
    if (!Array.isArray(body)) throw new Error('GitHub returned no field list');
    return body.filter(isRecord).map((f) => ({
      name: str(f.issue_field_name) ?? '',
      option: isRecord(f.single_select_option) ? str(f.single_select_option.name) : null,
    }));
  };

  return { pr, checksGreen, issueFields };
}
