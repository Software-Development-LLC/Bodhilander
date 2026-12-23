/**
 * The bottom sheets' behaviour: everything `role="dialog" aria-modal="true"`
 * promises a keyboard or a screen reader. Focus moves in on open, stays in
 * while the sheet is up and goes back to the opener on close; Escape closes;
 * the page behind is inert.
 *
 * Not the native <dialog>: showModal() makes everything outside it inert,
 * the live region included, so attention changes would go unannounced for as
 * long as a sheet is open.
 *
 * Apart from main.ts so it can be tested: main.ts pulls in xterm and runs
 * boot() at import time, so nothing in it is reachable from a unit test.
 */

export interface SheetOptions {
  /** Plain text; becomes the heading and the dialog's accessible name. */
  title: string;
  /** Markup below the heading. The caller escapes what it interpolates. */
  html: string;
  /**
   * What gets focus back. Passed in rather than read from activeElement:
   * Safari does not focus a button when it is clicked or tapped.
   */
  opener: HTMLElement | null;
  /** Selector for what gets focus on open. The heading, unless given. */
  focus?: string;
  /** The sheet belongs to the machine's screen and goes when that does. */
  withApp?: boolean;
  /** Runs once the sheet is gone and focus is back. */
  onClose?: () => void;
}

export interface ConfirmCopy {
  title: string;
  body: string;
  /** The button that does it. */
  yes: string;
  /** The button that changes nothing. Gets focus, so Enter is never the risk. */
  no: string;
}

export interface SheetHost {
  doc: Document;
  /** Adds a step to history; `close` runs when the person goes back past it. */
  pushLayer: (close: () => void) => void;
  /** Goes back one step. Every way of closing a sheet ends up here. */
  back: () => void;
  /** Runs when the last open sheet has closed. */
  onAllClosed?: () => void;
}

interface OpenSheet {
  scrim: HTMLElement;
  sheet: HTMLElement;
  heading: HTMLElement;
  options: SheetOptions;
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * How long a new question ignores a tap on the button that does it. The sheet
 * can open right under the finger, and the second half of a double tap would
 * answer it unread. 500 ms is the usual limit for a double click.
 */
const UNREAD_MS = 500;

export function createSheets(host: SheetHost) {
  const { doc } = host;
  const stack: OpenSheet[] = [];
  /** What we made inert, so nothing that was inert before us is woken up. */
  const quieted = new Set<Element>();
  let count = 0;

  const top = () => stack[stack.length - 1];

  /** Everything but the top sheet is inert, except what `data-live` marks. */
  function syncInert(): void {
    const open = top()?.scrim;
    for (const el of [...doc.body.children]) {
      const quiet = !!open && el !== open && !el.hasAttribute('data-live');
      if (quiet && !el.hasAttribute('inert')) { el.setAttribute('inert', ''); quieted.add(el); }
      else if (!quiet && quieted.delete(el)) el.removeAttribute('inert');
    }
  }

  function shown(el: Element, within: Element): boolean {
    for (let at: Element | null = el; at && at !== within; at = at.parentElement) {
      if (doc.defaultView!.getComputedStyle(at).display === 'none') return false;
    }
    return true;
  }

  const focusables = (sheet: HTMLElement) =>
    [...sheet.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => shown(el, sheet));

  /**
   * Puts focus back in the open sheet when the element that had it is gone or
   * disabled: a list that reloaded, a button that is busy. Does nothing while
   * focus is somewhere useful.
   */
  function keepFocus(): void {
    const open = top();
    if (!open) return;
    const active = doc.activeElement;
    if (active && open.sheet.contains(active) && !active.matches(':disabled')) return;
    open.heading.focus();
  }

  function remove(open: OpenSheet): void {
    const at = stack.indexOf(open);
    if (at < 0) return; // already dropped; its history step has nothing left to close
    stack.splice(at, 1);
    open.scrim.remove();
    syncInert();
  }

  function close(open: OpenSheet): void {
    if (!stack.includes(open)) return;
    remove(open);
    const { opener, onClose } = open.options;
    if (opener?.isConnected && !opener.matches(':disabled')) opener.focus();
    keepFocus(); // the opener went away while this was up: the sheet below takes it
    onClose?.();
    if (!stack.length) host.onAllClosed?.();
  }

  function build(options: SheetOptions, role: 'dialog' | 'alertdialog', describedBy?: string): HTMLElement {
    const id = `sheet-title-${++count}`;
    const scrim = doc.createElement('div');
    scrim.className = 'sheet-scrim open';
    // Focusable by script only: a click on the sheet's own background then
    // leaves focus in the sheet instead of dropping it on the page.
    scrim.innerHTML = `<div class="sheet" role="${role}" aria-modal="true" aria-labelledby="${id}" tabindex="-1">
      <div class="sheet-head"><h3 id="${id}" tabindex="-1"></h3><button class="iconbtn" data-close aria-label="Close">✕</button></div>
      ${options.html}
    </div>`;
    const sheet = scrim.firstElementChild as HTMLElement;
    const heading = sheet.querySelector('h3')!;
    heading.textContent = options.title;
    if (describedBy) sheet.setAttribute('aria-describedby', describedBy);

    scrim.addEventListener('click', (e) => { if (e.target === scrim) host.back(); });
    for (const b of sheet.querySelectorAll<HTMLElement>('[data-close]')) b.addEventListener('click', () => host.back());

    const open: OpenSheet = { scrim, sheet, heading, options };
    doc.body.appendChild(scrim);
    stack.push(open);
    syncInert();
    host.pushLayer(() => close(open));
    // In the same turn as the tap: iOS raises the keyboard for nothing later.
    ((options.focus && sheet.querySelector<HTMLElement>(options.focus)) || heading).focus();
    return sheet;
  }

  doc.addEventListener('keydown', (e) => {
    const open = top();
    if (!open || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      // Not while an input method is composing (Escape is its cancel), and
      // not on key repeat, or one long press would close a whole stack.
      if (e.isComposing || e.repeat) return;
      e.preventDefault();
      host.back();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = focusables(open.sheet);
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) { e.preventDefault(); open.heading.focus(); return; }
    const active = doc.activeElement as HTMLElement | null;
    const inside = !!active && open.sheet.contains(active);
    // The heading and the sheet hold focus without being in the tab order, and
    // both come before the first control: backwards from there wraps too.
    const atStart = !inside || active === first || active === open.heading || active === open.sheet;
    if (e.shiftKey && atStart) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (!inside || active === last)) { e.preventDefault(); first.focus(); }
  });

  return {
    /** Opens a sheet and returns it. `[data-close]` buttons in it close it. */
    open: (options: SheetOptions): HTMLElement => build(options, 'dialog'),

    /**
     * Asks before something that cannot be undone. Resolves once the sheet has
     * closed and focus is back, so the caller may disable or replace the opener.
     */
    confirm: (copy: ConfirmCopy, opener: HTMLElement | null): Promise<boolean> =>
      new Promise((resolve) => {
        let agreed = false;
        const text = `sheet-text-${count + 1}`;
        const sheet = build(
          {
            title: copy.title,
            html: `<p id="${text}"></p>
              <button class="btn ghost" data-close data-no></button>
              <button class="btn danger" data-yes></button>`,
            opener,
            focus: '[data-no]',
            onClose: () => resolve(agreed),
          },
          'alertdialog',
          text,
        );
        sheet.querySelector('p')!.textContent = copy.body;
        sheet.querySelector('[data-no]')!.textContent = copy.no;
        const yes = sheet.querySelector<HTMLElement>('[data-yes]')!;
        yes.textContent = copy.yes;
        const askedAt = performance.now();
        yes.addEventListener('click', (e) => {
          // detail is 0 for a key press: focus starts on `no`, so that is no accident.
          if (e.detail > 0 && performance.now() - askedAt < UNREAD_MS) return;
          agreed = true;
          host.back();
        });
      }),

    isOpen: () => stack.length > 0,
    keepFocus,

    /** The machine's screen was replaced: its sheets go with it. */
    dropWithApp: (): void => {
      for (const open of stack.filter((s) => s.options.withApp)) remove(open);
      keepFocus();
    },
  };
}

/**
 * Back, at most once until the browser has acted on it. history.back() is
 * asynchronous, so a second press before popstate would go back two steps and
 * close the terminal under the sheet as well.
 */
export function createBack(goBack: () => void) {
  let going = false;
  return {
    back: () => { if (!going) { going = true; goBack(); } },
    /**
     * Call from popstate, and when a new layer opens: a back that had nowhere
     * to go never gets its popstate, and must not leave the next sheet stuck.
     */
    settled: () => { going = false; },
  };
}
