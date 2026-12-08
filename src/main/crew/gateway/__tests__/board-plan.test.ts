import { describe, expect, test } from 'bun:test';
import { GRAPHQL_SHAPE, isBoardCommand, ITEMS_AS_JSON, itemRepos, NO_BOARD, NOT_A_BOARD_COMMAND, notYourBoard, planBoard } from '../board-plan';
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
    expect(planBoard(['project', 'item-list', '16', '--owner', ORG, '--format', 'json', '--limit', '400', '--jq', '.items'], BOARDS, OPEN)).toMatchObject({ kind: 'read', board: 16, items: true });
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
    expect(planBoard(argv, BOARDS, SCOPE)).toEqual({ kind: 'edit', args: argv, command: 'project item-edit', projectId: 'PVT_kw1' });
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--field-id', 'F'])).toMatch(/--project-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'nope'])).toMatch(/--project-id/);
    expect(why(['project', 'item-edit', '--id', 'PVTI_1', '--project-id', 'PVT_a', '--project-id', 'PVT_b'])).toMatch(/--project-id/);
  });
});

describe('planBoard graphql', () => {
  const ok = `query { organization(login: "${ORG}") { projectV2(number: 16) { items(first: 100) { nodes { id content { ... on Issue { number title repository { name } } } } } } } }`;

  test("a read rooted at the org on the hire's boards passes", () => {
    expect(planBoard(q(ok), BOARDS, SCOPE)).toMatchObject({ kind: 'read', board: 16, items: true, command: 'api graphql' });
    expect(planBoard([...q(`{organization(login:"${ORG}"){a:projectV2(number:16){id} b:projectV2(number:15){id}}}`), '--jq', '.data'], BOARDS, SCOPE)).toMatchObject({ kind: 'read' });
  });

  test.each([
    ['a mutation', `mutation { addProjectV2ItemById(input: {}) { item { id } } }`],
    ['another board', ok.replace('16', '19')],
    ['a board by variable', `query($n: Int!) { organization(login: "${ORG}") { projectV2(number: $n) { id } } }`],
    ['a node lookup', `{ organization(login: "${ORG}") { projectV2(number: 16) { id } } node(id: "x") { id } }`],
    ['a repository root', `{ repository(owner: "a", name: "b") { id } organization(login: "${ORG}") { projectV2(number: 16) { id } } }`],
    ['another org', `{ organization(login: "other") { projectV2(number: 16) { id } } }`],
    ['projects by list', `{ organization(login: "${ORG}") { projectsV2(first: 10) { nodes { id } } } }`],
    ['no board', `{ organization(login: "${ORG}") { login } }`],
    ['a named fragment', `{ organization(login: "${ORG}") { projectV2(number: 16) { ...F } } }`],
    ['a string hiding a second board', `{ organization(login: "${ORG}") { projectV2(number: 16) { field(name: "#") { __typename } } x: projectV2(number: 19) { items(first:100){nodes{id}} } } }`],
    ['a comment', `{ organization(login: "${ORG}") { projectV2(number: 16) { id } # x\n } }`],
    ['a second string', `{ organization(login: "${ORG}") { projectV2(number: 16) { field(name: "Status") { __typename } } } }`],
    ['a second organization', `{ organization(login: "${ORG}") { projectV2(number: 16) { id } } o: organization(login: "x") { id } }`],
  ])('%s is refused', (_, query) => {
    expect(why(q(query))).not.toBeNull();
  });

  test('variables, --paginate and a second field are refused', () => {
    expect(why([...q(ok), '-F', 'n=16'])).toBe(GRAPHQL_SHAPE);
    expect(why([...q(ok), '--paginate'])).toBe(GRAPHQL_SHAPE);
    expect(why(['api', 'graphql', '-f', 'x=1'])).toBe(GRAPHQL_SHAPE);
    expect(why(['api', 'repos/a/b/issues', '-f', `query=${ok}`])).toBe(GRAPHQL_SHAPE);
  });
});

describe('itemRepos', () => {
  test("names each item's repo, and refuses an answer it cannot read", () => {
    expect(itemRepos(JSON.stringify({ items: [{ content: { repository: `${ORG}/App` } }, { content: { repository: `${ORG}/app` } }] }))).toEqual(['software-development-llc/app']);
    expect(itemRepos(JSON.stringify({ items: [] }))).toEqual([]);
    expect(itemRepos(JSON.stringify({ items: [{ content: {} }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [{ content: { type: 'DraftIssue', title: 't' } }] }))).toBeNull();
    expect(itemRepos(JSON.stringify({ items: [{ content: null }] }))).toBeNull();
    expect(itemRepos('[1]')).toBeNull();
    expect(itemRepos('not json')).toBeNull();
  });
});
