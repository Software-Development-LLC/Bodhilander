/** The Bodhi API, reachable from a chat run's sandbox with no credential. Its answers carry customer-entered text. */
export const BODHI_API_DOMAIN = 'api.gobodhi.com';
export const BODHI_API_TAINT = `bodhi-api:${BODHI_API_DOMAIN}`;

const NAMES_API = /\bapi\.gobodhi\.com\b/i;

/**
 * Whether a stream-json event is an assistant turn calling a tool whose input names the Bodhi API.
 * Best-effort: a call that builds the host at runtime, or a repo script that calls it, is not seen.
 */
export function callsBodhiApi(event: unknown): boolean {
  if (typeof event !== 'object' || event === null || (event as { type?: unknown }).type !== 'assistant') return false;
  const content = (event as { message?: { content?: unknown } }).message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((c) => typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'tool_use' && NAMES_API.test(JSON.stringify((c as { input?: unknown }).input ?? '')));
}
