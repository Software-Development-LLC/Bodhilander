import { BODHI_API_DOMAIN, BODHI_API_TAINT } from './bodhi-api';

const SCREENSHOT_TOOL = 'mcp__crew_tools__screenshot';
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

export const isLocalUrl = (url: string): boolean => LOCAL_URL.test(url);

/** What a tool call reads from outside: web pages, search results, the Bodhi API, or a page screenshotted off this machine. */
export function useTaintSource(event: Record<string, unknown>): string | null {
  if (event.type !== 'assistant') return null;
  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return null;
  for (const b of content) {
    const block = b as { type?: unknown; name?: unknown; input?: Record<string, unknown> };
    if (block?.type !== 'tool_use') continue;
    const input = block.input ?? {};
    if (block.name === 'WebFetch') return `WebFetch:${String(input.url ?? '')}`;
    if (block.name === 'WebSearch') return `WebSearch:${String(input.query ?? '')}`;
    if (block.name === 'Bash' && typeof input.command === 'string' && input.command.includes(BODHI_API_DOMAIN)) return BODHI_API_TAINT;
    if (block.name === SCREENSHOT_TOOL && !isLocalUrl(String(input.url ?? ''))) return `screenshot:${String(input.url ?? '')}`;
  }
  return null;
}
