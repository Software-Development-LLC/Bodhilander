import { BODHI_API_DOMAIN, BODHI_API_TAINT } from './bodhi-api';

const SCREENSHOT_TOOL = 'mcp__crew_tools__screenshot';
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const toolUses = (event: Record<string, unknown>): { name: unknown; input: Record<string, unknown> }[] => {
  if (event.type !== 'assistant') return [];
  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => {
    const block = b as { type?: unknown; name?: unknown; input?: Record<string, unknown> } | null;
    return block?.type === 'tool_use' ? [{ name: block.name, input: block.input ?? {} }] : [];
  });
};

export const isLocalUrl = (url: string): boolean => LOCAL_URL.test(url);

/** What a tool call reads from outside: web pages, search results, the Bodhi API, or a page screenshotted off this machine. */
export function useTaintSource(event: Record<string, unknown>): string | null {
  for (const { name, input } of toolUses(event)) {
    if (name === 'WebFetch') return `WebFetch:${text(input.url)}`;
    if (name === 'WebSearch') return `WebSearch:${text(input.query)}`;
    if (name === 'Bash' && text(input.command).includes(BODHI_API_DOMAIN)) return BODHI_API_TAINT;
    if (name === SCREENSHOT_TOOL && !isLocalUrl(text(input.url))) return `screenshot:${text(input.url)}`;
  }
  return null;
}

/** Whether a tool call could write into the hire's shared clones: a file tool aimed there, or any shell command, whose cwd is unknown. */
export function mayWriteClones(event: Record<string, unknown>, hireId: string): boolean {
  const shared = `/${hireId}/repos/`;
  return toolUses(event).some(({ name, input }) => name === 'Bash' || (FILE_TOOLS.has(text(name)) && text(input.file_path ?? input.notebook_path).replaceAll('\\', '/').includes(shared)));
}
