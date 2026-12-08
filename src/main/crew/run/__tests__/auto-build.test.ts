import { describe, expect, test } from 'bun:test';
import { HIRE, HIRE_B, PERSON, crewDb, uuid } from '../../__tests__/crew-db';
import type { BoardAnswer } from '../../hub-client';
import type { BoardItem, Product } from '../../protocol';
import { AutoBuilder, approvedByOrg, autoHires, type AutoHire } from '../auto-build';
import { followBuildPrs } from '../build-prs';
import type { GithubReads, IssueField, PrReview, PrSnapshot } from '../github-reads';

const ORG = 'software-development-llc';
const APP = `${ORG}/app`;
const LIB = `${ORG}/lib`;
const NOW = Date.parse('2026-12-08T15:00:00Z');

const ready: IssueField[] = [
  { name: 'Build By', option: 'Bot' },
  { name: 'Approved for Development', option: 'Approved' },
];
const rev = (id: number, state: string, login = 'william-long-ii', association = 'MEMBER'): PrReview => ({ id, state, login, submittedAt: null, association });

type BoardIssue = { repo: string; number: number };
const boardItem = (i: BoardIssue & Partial<BoardItem>, day = 1): BoardItem => ({
  id: `PVTI_${i.number}`, type: 'Issue', title: 't', state: 'OPEN', url: `https://github.com/${i.repo}/issues/${i.number}`, createdAt: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`, fields: {}, ...i,
});
const pageOf = (items: BoardItem[], o: { cursor?: string; withheld?: number } = {}): BoardAnswer => ({
  state: 'page',
  frame: { type: 'board_page', id: uuid(90), hireId: HIRE, op: 'item-list', board: 16, items, more: o.cursor !== undefined, ...(o.cursor ? { cursor: o.cursor } : {}), withheld: o.withheld ?? 0, outside: false },
});

interface World {
  board?: BoardIssue[];
  pages?: BoardAnswer[];
  redacted?: number;
  fields?: Record<string, IssueField[]>;
  pr?: Partial<PrSnapshot>;
  green?: boolean;
  enabled?: boolean;
  queue?: boolean;
  hires?: AutoHire[];
}

const hire = (o: Partial<AutoHire> = {}): AutoHire => ({ hireId: HIRE, boards: [16], repos: [APP, LIB], buildable: (r) => r === APP || r === LIB, ...o });

function setup(w: World = {}) {
  const { raw, db } = crewDb();
  const queued: { hireId: string; key: string; text: string }[] = [];
  const calls: string[] = [];
  const tokens: string[] = [];
  const asked: [string, number, string | undefined][] = [];
  const whole = pageOf((w.board ?? [{ repo: APP, number: 1 }]).map((i, n) => boardItem(i, n + 1)), { withheld: w.redacted });
  const pages = w.pages ? [...w.pages] : null;
  const reads: GithubReads = {
    issueFields: async (t, repo, issue) => (calls.push(`fields ${repo}#${issue}`), tokens.push(`fields ${t}`), w.fields?.[`${repo}#${issue}`] ?? ready),
    pr: async (_t, repo, number) => (calls.push(`pr ${repo}#${number}`), { closed: false, merged: false, author: null, headSha: 'sha', reviews: [rev(1, 'APPROVED')], ...w.pr }),
    checksGreen: async () => (calls.push('checks'), w.green ?? true),
  };
  let n = 0;
  const builder = new AutoBuilder({
    db,
    reads,
    enabled: () => w.enabled ?? true,
    hires: () => w.hires ?? [hire()],
    token: async () => 'repo-tok',
    board: async (hireId, board, after) => (calls.push(`board ${board}`), asked.push([hireId, board, after]), pages ? (pages.shift() ?? { state: 'unavailable' }) : whole),
    queue: (hireId, key, text) => {
      if (w.queue === false) return null;
      queued.push({ hireId, key, text });
      const id = uuid(100 + n++);
      raw.query(`INSERT INTO crew_job (id, hire_id, kind, epoch, scope, requested_by, text, state) VALUES (?, ?, 'routine', 1, 'owner', ?, ?, 'queued')`).run(id, hireId, PERSON, text);
      return id;
    },
    now: () => NOW,
  });
  const build = (repo: string, issue: number, state: string, hireId = HIRE) =>
    raw.query(`INSERT INTO crew_build (id, hire_id, repo, issue, requested_by, state, job_id) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(uuid(200 + issue), hireId, repo, issue, PERSON, state, uuid(200 + issue));
  return { raw, db, builder, queued, calls, tokens, asked, build };
}

describe('AutoBuilder', () => {
  test('hands the first issue set Build By: Bot and Approved to its hire, and records it', async () => {
    const { raw, builder, queued } = setup({ board: [{ repo: APP, number: 1 }, { repo: APP, number: 2 }] });
    expect(await builder.poll()).toBe(1);
    expect(queued).toHaveLength(1);
    expect(queued[0].key).toBe(`auto-build:${APP}#1`);
    expect(queued[0].text).toContain(`Start its build now with \`start_build\` (repo ${APP}, issue 1), without asking the owner`);
    expect(raw.query(`SELECT repo, issue, hire_id FROM crew_auto_build`).all()).toEqual([{ repo: APP, issue: 1, hire_id: HIRE }]);
  });

  test('skips an issue not handed to the bot, one not approved, and one outside its repos', async () => {
    const { builder, queued } = setup({
      board: [{ repo: `${ORG}/elsewhere`, number: 9 }, { repo: APP, number: 1 }, { repo: APP, number: 2 }, { repo: APP, number: 3 }],
      fields: {
        [`${APP}#1`]: [{ name: 'Build By', option: 'Human' }, { name: 'Approved for Development', option: 'Approved' }],
        [`${APP}#2`]: [{ name: 'Build By', option: 'Bot' }, { name: 'Approved for Development', option: 'Needs Review' }],
      },
    });
    await builder.poll();
    expect(queued.map((q) => q.key)).toEqual([`auto-build:${APP}#3`]);
  });

  test('an issue built before, or handed over before, is never handed over again', async () => {
    const { raw, builder, queued, build } = setup({ board: [{ repo: APP, number: 1 }, { repo: APP, number: 2 }, { repo: APP, number: 3 }] });
    build(APP, 1, 'done', HIRE_B);
    raw.query(`INSERT INTO crew_auto_build (repo, issue, hire_id, job_id, created_at) VALUES (?, 2, ?, ?, 0)`).run(APP, HIRE_B, uuid(5));
    await builder.poll();
    expect(queued.map((q) => q.key)).toEqual([`auto-build:${APP}#3`]);
  });

  test('reads the board through the Hub with no token, and the issue fields with the repo token', async () => {
    const { builder, queued, tokens, asked } = setup();
    await builder.poll();
    expect(asked).toEqual([[HIRE, 16, undefined]]);
    expect(tokens).toEqual(['fields repo-tok']);
    expect(queued).toHaveLength(1);
  });

  test('pages item-list with the cursor and hands over only open Issues, oldest first', async () => {
    const pr = boardItem({ repo: APP, number: 4, type: 'PullRequest' }, 1);
    const { builder, queued, asked, calls } = setup({
      pages: [
        pageOf([boardItem({ repo: APP, number: 3 }, 20), pr, boardItem({ repo: APP, number: 5, state: 'CLOSED' }, 1)], { cursor: 'c1' }),
        pageOf([boardItem({ repo: 'Software-Development-LLC/App', number: 2 }, 10)]),
      ],
    });
    expect(await builder.poll()).toBe(1);
    expect(asked).toEqual([[HIRE, 16, undefined], [HIRE, 16, 'c1']]);
    expect(calls.filter((c) => c.startsWith('fields'))).toEqual([`fields ${APP}#2`]);
    expect(queued.map((q) => q.key)).toEqual([`auto-build:${APP}#2`]);
  });

  test('a board with items the Hub withheld still hands over what it can, and audits the rest', async () => {
    const { builder, queued, raw } = setup({ redacted: 3 });
    expect(await builder.poll()).toBe(1);
    expect(queued).toHaveLength(1);
    const audit = raw.query(`SELECT detail FROM crew_audit WHERE event = 'auto-build-board-redacted'`).get() as { detail: string };
    expect(JSON.parse(audit.detail)).toEqual({ board: 16, redacted: 3 });
  });

  test('with no boards proxy on the Hub nothing is handed over and nothing is audited as failed', async () => {
    const { raw, builder, queued, calls } = setup({ pages: [{ state: 'unavailable' }] });
    expect(await builder.poll()).toBe(0);
    expect(calls).toEqual(['board 16']);
    expect(queued).toEqual([]);
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_audit WHERE event = 'auto-build-read-failed'`).get()).toEqual({ n: 0 });
  });

  test('one at a time: the handed issue holds the next poll until its job has run', async () => {
    const { raw, builder, queued } = setup({ board: [{ repo: APP, number: 1 }, { repo: APP, number: 2 }] });
    await builder.poll();
    await builder.poll();
    expect(queued).toHaveLength(1);
    raw.query(`UPDATE crew_job SET state = 'done'`).run();
    await builder.poll();
    expect(queued.map((q) => q.key)).toEqual([`auto-build:${APP}#1`, `auto-build:${APP}#2`]);
  });

  test("a build of the hire waiting or running holds the next", async () => {
    const { builder, queued, build, calls } = setup();
    build(LIB, 7, 'running');
    await builder.poll();
    expect(queued).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('a build PR approved only by someone outside the org, or by its own author, holds the next', async () => {
    const { db, builder, queued } = setup({ pr: { author: 'crew[bot]', reviews: [rev(1, 'APPROVED', 'someone-else', 'NONE'), rev(2, 'APPROVED', 'crew[bot]')] } });
    followBuildPrs(db, { id: uuid(9), hire_id: HIRE, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await builder.poll();
    expect(queued).toEqual([]);
  });

  test('a build PR approved but with checks not green holds the next', async () => {
    const { db, builder, queued } = setup({ green: false });
    followBuildPrs(db, { id: uuid(9), hire_id: HIRE, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await builder.poll();
    expect(queued).toEqual([]);
  });

  test('a build PR that cannot be read holds the next, and is audited', async () => {
    const { raw, db, builder, queued } = setup();
    (builder as unknown as { deps: { reads: GithubReads } }).deps.reads.pr = async () => Promise.reject(new Error('GitHub answered 404 for repos/x'));
    followBuildPrs(db, { id: uuid(9), hire_id: HIRE, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await builder.poll();
    expect(queued).toEqual([]);
    const audit = raw.query(`SELECT detail FROM crew_audit WHERE event = 'auto-build-read-failed'`).get() as { detail: string };
    expect(JSON.parse(audit.detail)).toEqual({ repo: LIB, number: 3, error: 'GitHub answered 404 for repos/x' });
  });

  test('a build PR green and approved, or closed, lets the next start', async () => {
    const green = setup();
    followBuildPrs(green.db, { id: uuid(9), hire_id: HIRE, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await green.builder.poll();
    expect(green.queued).toHaveLength(1);
    const closed = setup({ green: false, pr: { closed: true, reviews: [] } });
    followBuildPrs(closed.db, { id: uuid(9), hire_id: HIRE, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await closed.builder.poll();
    expect(closed.queued).toHaveLength(1);
  });

  test("another hire's PR does not hold this hire", async () => {
    const { db, builder, queued } = setup({ green: false });
    followBuildPrs(db, { id: uuid(9), hire_id: HIRE_B, repo: LIB, issue: 7 }, [`https://github.com/${LIB}/pull/3`], NOW);
    await builder.poll();
    expect(queued).toHaveLength(1);
  });

  test('a machine already running a build hands nothing over', async () => {
    const { builder, queued, build } = setup();
    build(LIB, 7, 'running', HIRE_B);
    await builder.poll();
    expect(queued).toEqual([]);
  });

  test('nothing is recorded when the turn cannot be queued', async () => {
    const { raw, builder } = setup({ queue: false });
    expect(await builder.poll()).toBe(0);
    expect(raw.query(`SELECT COUNT(*) AS n FROM crew_auto_build`).get()).toEqual({ n: 0 });
  });

  test('off until the Hub advertises it', async () => {
    const { builder, calls } = setup({ enabled: false });
    await builder.poll();
    expect(calls).toEqual([]);
  });

  test('a board that cannot be read is audited, and other hires still run', async () => {
    const { raw, db } = crewDb();
    const queued: string[] = [];
    const builder = new AutoBuilder({
      db,
      reads: {
        issueFields: async () => ready,
        pr: async () => Promise.reject(new Error('unused')),
        checksGreen: async () => true,
      },
      enabled: () => true,
      hires: () => [hire({ boards: [1] }), hire({ hireId: HIRE_B, boards: [2] })],
      token: async () => 'tok',
      board: async (_hireId, board) => (board === 1 ? { state: 'refused', reason: 'scope' } : pageOf([boardItem({ repo: APP, number: 1 })])),
      queue: (hireId, key) => (queued.push(`${hireId} ${key}`), uuid(1)),
    });
    await builder.poll();
    expect(queued).toEqual([`${HIRE_B} auto-build:${APP}#1`]);
    const audit = raw.query(`SELECT hire_id, detail FROM crew_audit WHERE event = 'auto-build-read-failed'`).get() as { hire_id: string; detail: string };
    expect(audit.hire_id).toBe(HIRE);
  });
});

describe('approvedByOrg', () => {
  test("an org reviewer's latest decided review counts; comments do not reset it", () => {
    expect(approvedByOrg([rev(1, 'APPROVED')], null)).toBe(true);
    expect(approvedByOrg([rev(1, 'APPROVED', 'Brannon-Bowden', 'COLLABORATOR'), rev(2, 'COMMENTED', 'brannon-bowden')], null)).toBe(true);
    expect(approvedByOrg([rev(1, 'CHANGES_REQUESTED'), rev(2, 'APPROVED')], null)).toBe(true);
  });

  test('anyone outside the org, the author, or an org reviewer still asking for changes, does not', () => {
    expect(approvedByOrg([rev(1, 'APPROVED', 'someone', 'CONTRIBUTOR')], null)).toBe(false);
    expect(approvedByOrg([rev(1, 'APPROVED', 'crew[bot]')], 'Crew[bot]')).toBe(false);
    expect(approvedByOrg([rev(1, 'APPROVED'), rev(2, 'CHANGES_REQUESTED', 'brannon-bowden')], null)).toBe(false);
    expect(approvedByOrg([rev(2, 'CHANGES_REQUESTED'), rev(1, 'APPROVED')], null)).toBe(false);
    expect(approvedByOrg([], null)).toBe(false);
  });
});

describe('autoHires', () => {
  const catalog: Product[] = [
    { id: 'care', label: 'Care', repos: ['care-api', 'bodhi-code'], patterns: ['care-*'], exclude: ['care-legacy'], board: 16 },
    { id: 'fresh', label: 'Fresh', repos: ['fresh'] },
  ];

  function hires(github: { access: string; repos: string[]; products: string[] }, runsHere = true) {
    const { raw, db } = crewDb();
    raw.query(`INSERT INTO crew_hire_cache (hire_id, epoch) VALUES (?, 1)`).run(HIRE);
    return autoHires(db, catalog, () => github, () => runsHere);
  }

  test("a write hire's product boards, and its repos in scope", () => {
    const [h] = hires({ access: 'write', repos: [`${ORG}/extra`], products: ['care', 'fresh'] });
    expect(h.boards).toEqual([16]);
    expect(h.repos).toEqual([`${ORG}/extra`, `${ORG}/care-api`, `${ORG}/fresh`]);
    expect(h.buildable(`${ORG}/care-web`)).toBe(true);
    expect(h.buildable(`${ORG}/Care-API`)).toBe(true);
    expect(h.buildable(`${ORG}/extra`)).toBe(true);
    expect(h.buildable(`${ORG}/care-legacy`)).toBe(false);
    expect(h.buildable(`${ORG}/bodhi-code`)).toBe(false);
    expect(h.buildable(`${ORG}/fresh-api`)).toBe(false);
    expect(h.buildable('other-org/care-web')).toBe(false);
  });

  test('no read role, no board, and no hire homed elsewhere', () => {
    expect(hires({ access: 'read', repos: [], products: ['care'] })).toEqual([]);
    expect(hires({ access: 'write', repos: [], products: ['fresh'] })).toEqual([]);
    expect(hires({ access: 'write', repos: [], products: ['care'] }, false)).toEqual([]);
  });
});
