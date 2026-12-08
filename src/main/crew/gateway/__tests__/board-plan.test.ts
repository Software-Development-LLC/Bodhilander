import { describe, expect, test } from 'bun:test';
import { isBoardCommand, ITEMS_AS_JSON, itemRepos, NO_BOARD, NO_GRAPHQL, NOT_A_BOARD_COMMAND, notYourBoard, planBoard } from '../board-plan';
import type { RepoScope } from '../argv';

const ORG = 'Software-Development-LLC';
const SCOPE: RepoScope = { repos: ['software-development-llc/app'], open: false };
const OPEN: RepoScope = { repos: [], open: true };
const BOARDS = [16, 15];
const why = (argv: string[], boards = BOARDS, scope = SCOPE): string | null => {
  const p = planBoard(argv, boards, scope);
  return p.kind === 'refused' ? p.why : null;
};
const q = (query: string) => ['api', 'graphql', '-f', `query=${query}`];

describe('isBoardCommand', () => {
  test('gh project and gh api graphql are board commands; other gh api calls are not', () => {
    expect(isBoardCommand(['project', 'list'])).toBe(true);
    expect(isBoardCommand(q('{x}'))).toBe(true);
    expect(isBoardCommand(['api', '-X', 'POST', 'graphql', '-f', 'query={x}'])).toBe(true);
    expect(isBoardCommand(['api', 'repos/a/b/issues'])).toBe(false);
    expect(isBoardCommand(['issue', 'list'])).toBe(false);
  });
});

describe('planBoard reads', () => {
  test("view, field-list and item-list read one of the hire's boards in the org", () => {
    expect(planBoard(['project', 'view', '16', '--owner', ORG], BOARDS, SCOPE)).toEqual({ kind: 'read', args: ['project', 'view', '16', '--owner', ORG], board: 16, items: false, command: 'project view' });
    expect(planBoard(['project', 'field-list', '15', '--owner=' + ORG, '--format', 'json'], BOARDS, SCOPE)).toMatchObject({ kind: 'read', board: 15, items: false });
    expect(planBoard(['project', 'item-list', '16', '--owner', ORG, '--format', 'json', '--limit', '400'], BOARDS, OPEN)).toMatchObject({ kind: 'read', board: 16, items: true });
  });

  test('a board outside the hire is refused, and so is any other owner', () => {
    expect(why(['project', 'view', '19', '--owner', ORG])).toBe(notYourBoard('19'));
    expect(why(['project', 'item-list', '19', '--owner', ORG, '--format', 'json'])).toBe(notYourBoard('19'));
    expect(why(['project', 'view', '16', '--owner', 'someone-else'])).toMatch(/--owner Software-Development-LLC/);
    expect(why(['project', 'view', '16'])).toMatch(/--owner/);
    expect(why(['project', 'view', '16', '--owner', ORG, '--owner', 'x'])).toMatch(/--owner/);
    expect(why(['project', 'view', '16', '17', '--owner', ORG])).toMatch(/one board/);
  });

  test('a hire with no board reads none', () => {
    expect(why(['project', 'view', '16', '--owner', ORG], [])).toBe(NO_BOARD);
  });

  test('item-list must be JSON, and list, create, delete and the other project commands are refused', () => {
    expect(why(['project', 'item-list', '16', '--owner', ORG])).toBe(ITEMS_AS_JSON);
    for (const sub of ['list', 'create', 'delete', 'edit', 'close', 'copy', 'link', 'item-delete', 'item-archive', 'field-create', 'item-create']) {
      expect(why(['project', sub, '16', '--owner', ORG])).toBe(NOT_A_BOARD_COMMAND);
    }
  });

  test('an unknown flag, a browser or another host is refused', () => {
    expect(why(['project', 'view', '16', '--owner', ORG, '--web'])).toMatch(/browser/);
    expect(why(['project', 'view', '16', '--owner', ORG, '--hostname', 'x'])).toMatch(/github.com only/);
    expect(why(['project', 'view', '16', '--owner', ORG, '--limit', '5'])).toMatch(/does not take --limit/);
  });
});

describe('planBoard writes', () => {
  test("item-add puts an issue of the hire's repos on one of its boards", () => {
    const url = `https://github.com/${ORG}/app/issues/7`;
    expect(planBoard(['project', 'item-add', '16', '--owner', ORG, '--url', url], BOARDS, SCOPE)).toEqual({ kind: 'write', args: ['project', 'item-add', '16', '--owner', ORG, '--url', url], command: 'project item-add', board: 16, repo: 'software-development-llc/app' });
    expect(why(['project', 'item-add', '19', '--owner', ORG, '--url', url])).toBe(notYourBoard('19'));
    expect(why(['project', 'item-add', '16', '--owner', ORG, '--url', `https://github.com/${ORG}/other/issues/7`])).toMatch(/not one of this hire's repos/);
    expect(why(['project', 'item-add', '16', '--owner', ORG, '--url', `https://evil.example/${ORG}/app/issues/7`])).toMatch(/--url/);
    expect(why(['project', 'item-add', '16', '--owner', ORG])).toMatch(/--url/);
  });

  test('item-edit names its board by project id, which the gateway resolves', () => {
    const argv = ['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_kw1', '--field-id', 'PVTF_2', '--single-select-option-id', 'abc'];
    expect(planBoard(argv, BOARDS, SCOPE)).toEqual({ kind: 'edit', args: argv, command: 'project item-edit', projectId: 'PVT_kw1', fieldId: 'PVTF_2' });
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_a', '--text', 't'])).toMatch(/--field-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_a', '--field-id', 'x")}}', '--text', 't'])).toMatch(/--field-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_a', '--field-id', 'PVTF_1', '--field-id', 'PVTF_2', '--text', 't'])).toMatch(/--field-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--field-id', 'F'])).toMatch(/--project-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'nope'])).toMatch(/--project-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_a', '--project-id', 'PVT_b'])).toMatch(/--project-id/);
  });
});

describe('planBoard output', () => {
  const URL = 'https://github.com/Software-Development-LLC/bodhi-care/issues/4';
  test.each([
    ['item-list', ['item-list', '16', '--owner', ORG, '--format', 'json'], ['--jq', '{items: []}']],
    ['item-list', ['item-list', '16', '--owner', ORG, '--format', 'json'], ['--template', '{{.}}']],
    ['item-list', ['item-list', '16', '--owner', ORG, '--format', 'json'], ['-q', '.']],
    ['item-add', ['item-add', '16', '--owner', ORG, '--url', URL], ['--format', 'json']],
    ['item-add', ['item-add', '16', '--owner', ORG, '--url', URL], ['--jq', '.']],
    ['item-edit', ['item-edit', '--project-id', 'PVT_x', '--id', 'PVTI_y', '--field-id', 'f', '--text', 't'], ['--jq', '.']],
  ])('%s does not shape its output', (sub, argv, extra) => {
    expect(planBoard(['project', ...argv, ...extra], BOARDS, OPEN)).toEqual({ kind: 'refused', why: `gh project ${sub} does not take ${extra[0]} here.` });
  });
});

describe('planBoard graphql', () => {
  test('a hire with no boards is still told graphql is not for boards', () => {
    expect(planBoard(q('{ x }'), [], SCOPE)).toEqual({ kind: 'refused', why: NO_GRAPHQL });
  });


  test.each([
    ['a read of a hire board', `query { organization(login: "${ORG}") { projectV2(number: 16) { items(first: 100) { nodes { id } } } } }`],
    ['a traversal into other boards', `{ organization(login: "${ORG}") { projectV2(number: 16) { items(first: 100) { nodes { content { ... on Issue { projectItems(first: 20) { nodes { project { number items(first: 100) { nodes { id } } } } } } } } } } } }`],
    ['a mutation', `mutation { addProjectV2ItemById(input: {}) { item { id } } }`],
  ])('%s is refused: boards are read with gh project', (_, query) => {
    expect(why(q(query))).toBe(NO_GRAPHQL);
    expect(why(['api', '-X', 'POST', 'graphql', '-f', `query=${query}`])).toBe(NO_GRAPHQL);
  });
});

describe('itemRepos', () => {
  test("names each item's repo, and refuses an answer it cannot read", () => {
    expect(itemRepos(JSON.stringify({ items: [{ content: { type: 'Issue', repository: `${ORG}/App` } }, { content: { type: 'Issue', repository: `${ORG}/app` } }] }))).toEqual(['software-development-llc/app']);
    expect(itemRepos(JSON.stringify({ items: [{ content: { type: 'PullRequest', repository: `${ORG}/app` } }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [{ content: { repository: `${ORG}/app` } }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [] }))).toEqual([]);
    expect(itemRepos(JSON.stringify({ items: [{ content: {} }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [{ content: { type: 'DraftIssue', title: 't' } }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [{ content: null }] }))).toBeNull();
    expect(itemRepos('[1]')).toBeNull();
    expect(itemRepos('not json')).toBeNull();
  });
});
