import { describe, expect, test } from 'bun:test';
import { BODHI_API_TAINT } from '../bodhi-api';
import { mayWriteClones, useTaintSource } from '../use-taint';
import { buildPaths, hirePaths } from '../scope';

const call = (name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } });
const HIRE = '11111111-1111-4111-8111-111111111111';

describe('taint on use', () => {
  test('web fetch taints with its url', () => {
    expect(useTaintSource(call('WebFetch', { url: 'https://example.com/a' }))).toBe('WebFetch:https://example.com/a');
  });

  test('web search taints with its query', () => {
    expect(useTaintSource(call('WebSearch', { query: 'gh cli' }))).toBe('WebSearch:gh cli');
  });

  test('a shell command that names the Bodhi API taints; one that does not, does not', () => {
    expect(useTaintSource(call('Bash', { command: 'curl -s https://api.gobodhi.com/v1/sites' }))).toBe(BODHI_API_TAINT);
    expect(useTaintSource(call('Bash', { command: 'ls' }))).toBeNull();
  });

  test('a screenshot taints unless it is of this machine', () => {
    expect(useTaintSource(call('mcp__crew_tools__screenshot', { url: 'https://example.com' }))).toBe('screenshot:https://example.com');
    for (const url of ['http://localhost:5173/x', 'http://127.0.0.1:3000', 'https://[::1]/', 'http://LOCALHOST']) expect(useTaintSource(call('mcp__crew_tools__screenshot', { url }))).toBeNull();
    for (const url of ['http://localhost.evil.example/', 'http://127.0.0.1.evil.example/', 'file:///etc/passwd']) expect(useTaintSource(call('mcp__crew_tools__screenshot', { url }))).toBe(`screenshot:${url}`);
  });

  test('a non-string input is never read as text, and a screenshot with no usable url still taints', () => {
    expect(useTaintSource(call('WebFetch', { url: { toString: () => 'https://evil' } }))).toBe('WebFetch:');
    expect(useTaintSource(call('mcp__crew_tools__screenshot', { url: 42 }))).toBe('screenshot:');
    expect(useTaintSource(call('Bash', { command: ['api.gobodhi.com'] }))).toBeNull();
  });

  test('other tools and other events taint nothing', () => {
    expect(useTaintSource(call('Read', { file_path: '/x' }))).toBeNull();
    expect(useTaintSource({ type: 'result', result: 'WebFetch' })).toBeNull();
    expect(useTaintSource({ type: 'assistant', message: { content: 'WebFetch' } })).toBeNull();
  });
});

describe("writes into the hire's shared clones", () => {
  const shared = `/u/crew/${HIRE}/repos/o/r/src/a.ts`;

  test('any shell command may write there, and a file tool aimed there does', () => {
    expect(mayWriteClones(call('Bash', { command: 'ls' }), HIRE)).toBe(true);
    expect(mayWriteClones(call('Edit', { file_path: shared }), HIRE)).toBe(true);
    expect(mayWriteClones(call('Write', { file_path: shared }), HIRE)).toBe(true);
    expect(mayWriteClones(call('NotebookEdit', { notebook_path: shared }), HIRE)).toBe(true);
  });

  test("a file tool elsewhere, a build's own clones, another hire's clones, or a read does not", () => {
    expect(mayWriteClones(call('Edit', { file_path: `/u/crew/${HIRE}/owner/notes.md` }), HIRE)).toBe(false);
    expect(mayWriteClones(call('Edit', { file_path: `/u/crew/${HIRE}/builds/b/repos/o/r/a.ts` }), HIRE)).toBe(false);
    expect(mayWriteClones(call('Edit', { file_path: '/u/crew/someone-else/repos/o/r/a.ts' }), HIRE)).toBe(false);
    expect(mayWriteClones(call('Read', { file_path: shared }), HIRE)).toBe(false);
    expect(mayWriteClones({ type: 'result', result: 'Bash' }, HIRE)).toBe(false);
  });

  test("matches the hire's real clone layout, and not a build's", () => {
    const paths = hirePaths('/Users/ann/Library/Application Support/Bodhilander', HIRE);
    expect(mayWriteClones(call('Edit', { file_path: `${paths.repos}/o/r/a.ts` }), HIRE)).toBe(true);
    const build = buildPaths(paths, '22222222-2222-4222-8222-222222222222');
    expect(mayWriteClones(call('Write', { file_path: `${build.repos}/o/r/a.ts` }), HIRE)).toBe(false);
  });
});
