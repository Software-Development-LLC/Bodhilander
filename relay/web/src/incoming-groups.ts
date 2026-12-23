/**
 * Group data as it arrives from the desktop, made ready to render. Only hex
 * colours are kept. Apart from main.ts so it can be tested.
 */

const HEX_COLOR = /^#[0-9a-f]{3,8}$/i;
const DEFAULT_COLOR = '#35c2d1';

export function cleanGroups<G extends { color: string }>(groups: G[] | undefined): G[] {
  return (groups || []).map((g) => ({
    ...g,
    color: typeof g.color === 'string' && HEX_COLOR.test(g.color) ? g.color : DEFAULT_COLOR,
  }));
}
