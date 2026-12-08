import { describe, expect, test } from 'bun:test';
import { callsBodhiApi } from '../bodhi-api';

const turn = (content: unknown) => ({ type: 'assistant', message: { content } });

describe('callsBodhiApi', () => {
  test('an assistant tool call whose input names the API host, in any case', () => {
    expect(callsBodhiApi(turn([{ type: 'tool_use', input: { command: 'curl -s https://API.gobodhi.com/v1/sites' } }]))).toBe(true);
    expect(callsBodhiApi(turn([{ type: 'text', text: 'hi' }, { type: 'tool_use', input: { url: 'https://api.gobodhi.com' } }]))).toBe(true);
  });

  test('not text, other hosts, other events, or content that is not a list', () => {
    expect(callsBodhiApi(turn([{ type: 'text', text: 'see https://api.gobodhi.com' }]))).toBe(false);
    expect(callsBodhiApi(turn([{ type: 'tool_use', input: { command: 'curl https://app.gobodhi.com' } }]))).toBe(false);
    expect(callsBodhiApi(turn([{ type: 'tool_use' }, null, 'api.gobodhi.com']))).toBe(false);
    expect(callsBodhiApi({ type: 'user', message: { content: [{ type: 'tool_use', input: 'api.gobodhi.com' }] } })).toBe(false);
    expect(callsBodhiApi(turn('api.gobodhi.com'))).toBe(false);
    expect(callsBodhiApi(null)).toBe(false);
  });
});
