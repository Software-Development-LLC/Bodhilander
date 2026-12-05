import { describe, expect, test } from 'bun:test';
import { authorCheck, listVerdict, restVerdict } from '../read-authors';

const R = 'software-development-llc/app';
const item = (author: unknown, repo = R) => ({ author, url: `https://github.com/${repo}/pull/1` });

describe('authorCheck', () => {
  test('a list re-run drops inline and spaced output flags and keeps every filter', () => {
    expect(authorCheck(['pr', 'list', '--json=title,body', '--jq=.[]', '-H', 'feat/x', '-t', '{{.}}', '-R', R], R)).toEqual({
      kind: 'list',
      args: ['pr', 'list', '-H', 'feat/x', '-R', R, '--json', 'author,url'],
      authors: true,
      botsHarmless: false,
    });
  });

  test('an api re-run drops what reshapes its answer, inline or spaced', () => {
    expect(authorCheck(['api', '--jq=.body', '-H', 'Accept: text/plain', '-i', `repos/${R}/issues/3`, '--template', '{{.}}'], R)).toEqual({ kind: 'rest', calls: [['api', `repos/${R}/issues/3`]] });
  });

  test('a view names its item by number, #number or repo#number, and anything else taints', () => {
    const calls = (sel: string) => authorCheck(['issue', 'view', sel], R);
    for (const sel of ['3', '#3', `${R}#3`]) expect(calls(sel)).toEqual({ kind: 'rest', calls: [['api', `repos/${R}/issues/3`], ['api', '--paginate', `repos/${R}/issues/3/comments`]] });
    for (const sel of ['feat/x', '#', `${R}#`, '3a', 'a b#3', 'x#3#4']) expect([sel, calls(sel).kind]).toEqual([sel, 'taint']);
    expect(authorCheck(['issue', 'view', '3', '4'], R).kind).toBe('taint');
    expect(authorCheck(['issue', 'view', '3'], null).kind).toBe('taint');
  });

  test('a command it does not know taints', () => {
    expect(authorCheck(['gist', 'view', '1'], R).kind).toBe('taint');
    expect(authorCheck(['api', 'graphql'], R).kind).toBe('taint');
  });
});

describe('restVerdict', () => {
  test('people and the Crew App read clean', () => {
    expect(restVerdict(JSON.stringify([{ user: { login: 'alice', type: 'User' } }, { user: { login: 'bodhi-crew[bot]', type: 'Bot' } }]))).toBeNull();
  });

  test('any other bot, at any depth, is named', () => {
    expect(restVerdict(JSON.stringify({ pull: { merged_by: { login: 'mergify[bot]' } } }))).toBe('bot');
    expect(restVerdict(JSON.stringify({ user: { login: 'x', is_bot: true } }))).toBe('bot');
  });

  test('an answer that is not one or more JSON values is unreadable', () => {
    for (const out of ['', 'diff --git', '"x"', '[1] x', '[1]]', '[{"a":"]"}', '{"a":1}{']) expect([out, restVerdict(out)]).toEqual([out, 'unreadable']);
  });
});

describe('listVerdict', () => {
  const check = { authors: true, botsHarmless: false };

  test('every item must be in the repos read', () => {
    expect(listVerdict(JSON.stringify([item({ login: 'alice' })]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([item({ login: 'alice' }), item({ login: 'alice' }, 'cli/cli')]), [R], check)).toBe('outside-item');
    expect(listVerdict(JSON.stringify([{ author: { login: 'alice' }, url: `https://api.github.com/repos/${R}/issues/1` }]), [R], check)).toBeNull();
    expect(listVerdict(JSON.stringify([{ author: { login: 'alice' } }]), [R], check)).toBe('outside-item');
  });

  test('a bot author is named unless its fields are harmless; a missing author is never a person', () => {
    expect(listVerdict(JSON.stringify([item({ login: 'app/renovate', is_bot: true })]), [R], check)).toBe('bot');
    expect(listVerdict(JSON.stringify([item({ login: 'app/renovate', is_bot: true })]), [R], { authors: true, botsHarmless: true })).toBeNull();
    expect(listVerdict(JSON.stringify([item(null)]), [R], check)).toBe('bot');
    expect(listVerdict(JSON.stringify([item({ login: 'app/bodhi-crew', is_bot: true })]), [R], check)).toBeNull();
  });

  test('an answer that is not a JSON array is unreadable', () => {
    for (const out of ['', '{}', 'x']) expect(listVerdict(out, [R], check)).toBe('unreadable');
  });
});
