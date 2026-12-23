/**
 * What a screen reader is told when the set of sessions waiting for someone
 * changes. The count on screen changes silently, and by itself it would also
 * miss one session being answered just as another starts to wait.
 */

export interface WaitingSession { id: string; name: string; }

/**
 * The words for a change, or null when there is nothing new to say. `before`
 * holds the ids that were waiting last time (empty at first), `now` those
 * waiting at present. A guest can only watch, so nothing "needs" them.
 */
export function attentionNews(before: ReadonlySet<string>, now: WaitingSession[], guest: boolean): string | null {
  const arrived = now.filter((s) => !before.has(s.id));
  const total = now.length;
  const verb = (n: number) => {
    if (guest) return n === 1 ? 'is waiting for a response' : 'are waiting for a response';
    return n === 1 ? 'needs you' : 'need you';
  };
  const all = `${total} ${total === 1 ? 'session' : 'sessions'} ${verb(total)}.`;

  if (arrived.length === 1) {
    const one = `${arrived[0]!.name} ${verb(1)}.`;
    return total > 1 ? `${one} ${all}` : one;
  }
  if (arrived.length > 1) return all;
  if (total === before.size) return null;
  if (total > 0) return all;
  return guest ? 'No sessions are waiting now.' : 'No sessions need you now.';
}

/**
 * A polite live region on `doc.body`. `data-live` keeps an open sheet from
 * making it inert. The text is cleared first and set a moment later, so the
 * same words twice in a row are still a change.
 */
export function createAnnouncer(doc: Document): (text: string) => void {
  const region = doc.createElement('div');
  region.className = 'sr-only';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');
  region.setAttribute('data-live', '');
  doc.body.appendChild(region);
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (text) => {
    if (timer) clearTimeout(timer);
    region.textContent = '';
    timer = setTimeout(() => { region.textContent = text; }, 100);
  };
}
