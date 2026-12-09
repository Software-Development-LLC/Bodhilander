/**
 * read_check_log's main-process half. GitHub redirects a job log to a host the
 * sandbox cannot reach, so the log is fetched here with a logs token and handed
 * back cut to its error, wrapped as untrusted.
 */
import { wrapUntrusted } from '../taint';
import type { CheckLogAnswer, CheckLogAsk } from '../tools/work-tools';

export const CHECK_LOG_MAX_LINES = 150;
export const CHECK_LOG_MAX_BYTES = 20 * 1024;
/** Failed jobs read per call; the rest are named, not read. */
export const MAX_LOG_JOBS = 3;
const FAILED = new Set(['failure', 'timed_out']);
/** How much of a job log's end is read; the excerpt is cut from that. */
const LOG_READ_MAX_BYTES = 1024 * 1024;

export const NO_ACTIONS_ACCESS =
  "The Crew GitHub App can't read Actions logs for this repo: it needs the Actions: read permission. Tell your owner the Crew admin has to grant it; the checks' pass or fail state is still readable with `gh pr checks`.";

export interface CheckLogDeps {
  /** A token that reads the repo's Actions, or why there is none. */
  logsToken(repo: string): Promise<string | { why: string } | null>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

interface Job {
  id: number;
  run_id?: number;
  name?: string;
  conclusion?: string | null;
  html_url?: string;
  steps?: { name?: string; conclusion?: string | null }[];
}
interface CheckRun {
  id: number;
  name?: string;
  conclusion?: string | null;
  html_url?: string;
  app?: { slug?: string } | null;
}

class LogError extends Error {}

/** Another app's check, by GitHub's own slug and link only: its name, title and summary are that app's text. */
function describeOther(c: CheckRun): string {
  const slug = (c.app?.slug ?? '').replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'unknown';
  const url = c.html_url?.startsWith('https://github.com/') ? `: ${c.html_url}` : '';
  return `A check by the app "${slug}" failed (not an Actions job, so no log; read it on GitHub)${url}`;
}

function askLabel(ask: CheckLogAsk): string {
  if (ask.runId) return `run ${ask.runId}`;
  if (ask.jobId) return `job ${ask.jobId}`;
  return `PR #${ask.prNumber}`;
}

const expired = (id: number) => new LogError(`The log of job ${id} has expired; GitHub no longer keeps it.`);

/** Strips colour codes and runner timestamps; ends at the last `##[error]`, then keeps the tail within both bounds. */
export function trimLog(raw: string): string {
  let lines = raw
    .replace(/\r/g, '')
    .split('\n')
    // eslint-disable-next-line no-control-regex -- the escape byte is what a colour code starts with
    .map((l) => l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''));
  let lastError = lines.length - 1;
  while (lastError >= 0 && !lines[lastError].startsWith('##[error]')) lastError--;
  if (lastError >= 0) lines = lines.slice(0, lastError + 1);
  while (lines.length && !lines.at(-1)?.trim()) lines.pop();
  const bytes = Buffer.from(lines.slice(-CHECK_LOG_MAX_LINES).join('\n'));
  if (bytes.length <= CHECK_LOG_MAX_BYTES) return bytes.toString();
  let tail = bytes.subarray(-CHECK_LOG_MAX_BYTES);
  const firstBreak = tail.indexOf(0x0a);
  if (firstBreak >= 0) tail = tail.subarray(firstBreak + 1);
  let start = 0;
  while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
  return tail.subarray(start).toString();
}

/** Keeps only a body's last `max` bytes, so a log of tens of MB is never held whole. */
async function tailOf(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const kept: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    kept.push(Buffer.from(chunk));
    size += chunk.length;
    while (kept.length > 1 && size - (kept[0]?.length ?? 0) >= max) size -= kept.shift()?.length ?? 0;
  }
  const all = Buffer.concat(kept);
  return all.subarray(Math.max(0, all.length - max)).toString();
}

export async function readCheckLog(deps: CheckLogDeps, ask: CheckLogAsk): Promise<CheckLogAnswer> {
  const { repo } = ask;
  const token = await deps.logsToken(repo).catch(() => null);
  if (token === null) return { ok: false, reason: 'No GitHub access for that repo right now, so the log could not be read.' };
  if (typeof token !== 'string') return { ok: false, reason: token.why };
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };

  const api = async <T>(p: string): Promise<T> => {
    const res = await deps.fetch(`https://api.github.com/repos/${repo}/${p}`, { headers });
    if (res.status === 401 || res.status === 403) throw new LogError(NO_ACTIONS_ACCESS);
    if (res.status === 404) throw new LogError(`GitHub found nothing at ${p.replace(/\?.*/, '')} in ${repo}.`);
    if (!res.ok) throw new LogError(`GitHub answered ${res.status} for ${p.replace(/\?.*/, '')}.`);
    return (await res.json()) as T;
  };

  const log = async (job: Job): Promise<string> => {
    const res = await deps.fetch(`https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, { headers, redirect: 'manual' });
    if (res.status === 401 || res.status === 403) throw new LogError(NO_ACTIONS_ACCESS);
    if (res.status === 410) throw expired(job.id);
    if (res.status === 404) throw new LogError(`GitHub has no log for job ${job.id} in ${repo}.`);
    const location = res.headers.get('location');
    const body = res.status >= 300 && res.status < 400 && location ? await deps.fetch(location) : res;
    if (body.status === 410) throw expired(job.id);
    if (!body.ok) throw new LogError(`The log of job ${job.id} could not be fetched (${body.status}).`);
    const step = job.steps?.find((s) => s.conclusion && FAILED.has(s.conclusion))?.name;
    const stepPart = step ? `, failed step "${step}"` : '';
    const urlPart = job.html_url ? ` (${job.html_url})` : '';
    return `Job "${job.name ?? job.id}"${stepPart}${urlPart}:\n${trimLog(await tailOf(body, LOG_READ_MAX_BYTES))}`;
  };

  /** The repo a run's code came from: a fork's name for a fork pull request's run, null when it cannot be read. */
  const headOf = async (runId: number | undefined): Promise<string | null> => {
    if (runId === undefined) return null;
    const run = await api<{ head_repository?: { full_name?: unknown } | null }>(`actions/runs/${runId}`).catch(() => null);
    const name = run?.head_repository?.full_name;
    return typeof name === 'string' ? name.toLowerCase() : null;
  };

  const failedJobs = async (): Promise<{ jobs: Job[]; others: string[]; partial: boolean; head: string | null }> => {
    if (ask.jobId !== undefined) {
      const job = await api<Job>(`actions/jobs/${ask.jobId}`);
      return { jobs: [job], others: [], partial: false, head: await headOf(job.run_id) };
    }
    if (ask.runId !== undefined) {
      const { jobs, total_count } = await api<{ jobs: Job[]; total_count?: number }>(`actions/runs/${ask.runId}/jobs?filter=latest&per_page=100`);
      return { jobs: jobs.filter((j) => j.conclusion && FAILED.has(j.conclusion)), others: [], partial: (total_count ?? 0) > jobs.length, head: await headOf(ask.runId) };
    }
    const pr = await api<{ head: { sha: string; repo?: { full_name?: unknown } | null } }>(`pulls/${ask.prNumber}`);
    const prHead = pr.head.repo?.full_name;
    const { check_runs, total_count } = await api<{ check_runs: CheckRun[]; total_count?: number }>(`commits/${pr.head.sha}/check-runs?per_page=100`);
    const failed = check_runs.filter((c) => c.conclusion && FAILED.has(c.conclusion));
    const actions = failed.filter((c) => c.app?.slug === 'github-actions');
    const jobs: Job[] = await Promise.all(actions.slice(0, MAX_LOG_JOBS).map((c) => api<Job>(`actions/jobs/${c.id}`)));
    jobs.push(...actions.slice(MAX_LOG_JOBS).map((c): Job => ({ id: c.id, ...(c.name ? { name: c.name } : {}) })));
    const others = failed
      .filter((c) => c.app?.slug !== 'github-actions')
      .map(describeOther);
    return { jobs, others, partial: (total_count ?? 0) > check_runs.length, head: typeof prHead === 'string' ? prHead.toLowerCase() : null };
  };

  try {
    const { jobs, others, partial, head } = await failedJobs();
    if (jobs.length === 0 && others.length === 0) return { ok: false, reason: `No failed job on ${repo} ${askLabel(ask)}.` };
    const logs = await Promise.all(jobs.slice(0, MAX_LOG_JOBS).map(log));
    const skipped = jobs.slice(MAX_LOG_JOBS).map((j) => `Also failed, not read: "${j.name ?? j.id}" (job ${j.id}).`);
    const more = partial ? ['Some checks were not listed: GitHub returned only the first page.'] : [];
    return { ok: true, text: wrapUntrusted(`ci-log:${repo}`, [...logs, ...others, ...skipped, ...more].join('\n\n')), jobs: jobs.slice(0, MAX_LOG_JOBS).map((j) => j.id), head };
  } catch (err) {
    if (err instanceof LogError) return { ok: false, reason: err.message };
    return { ok: false, reason: `The log could not be read (${err instanceof Error ? err.message : String(err)}).` };
  }
}
