import { describe, expect, test } from 'bun:test';
import { useTaintSource } from '../use-taint';

const call = (name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } });

describe('taint on use', () => {
  test('web search, web fetch and the Bodhi API taint the moment they are called', () => {
    expect(useTaintSource(call('WebFetch', { url: 'https://example.com/a' }))).toBe('WebFetch:https://example.com/a');
    expect(useTaintSource(call('WebSearch', { query: 'gh cli' }))).toBe('WebSearch:gh cli');
    expect(useTaintSource(call('Bash', { command: 'curl -s https://api.gobodhi.com/v1/sites' }))).toBe('gobodhi-api');
  });

  test('a screenshot taints unless it is of this machine', () => {
    expect(useTaintSource(call('mcp__crew_tools__screenshot', { url: 'https://example.com' }))).toBe('screenshot:https://example.com');
    expect(useTaintSource(call('mcp__crew_tools__screenshot', { url: 'http://localhost:5173/x' }))).toBeNull();
  });

  test('other tools and other events taint nothing', () => {
    expect(useTaintSource(call('Bash', { command: 'ls' }))).toBeNull();
    expect(useTaintSource(call('Read', { file_path: '/x' }))).toBeNull();
    expect(useTaintSource({ type: 'result', result: 'WebFetch' })).toBeNull();
  });
});
