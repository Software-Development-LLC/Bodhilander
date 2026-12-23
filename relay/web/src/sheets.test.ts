/**
 * What a sheet promises a keyboard and a screen reader. Run against its own
 * happy-dom window, because the relay's suite has no DOM of its own when it
 * runs from relay/. happy-dom does not move focus on Tab, so the tests press
 * it only where the sheet itself has to act: at the two ends.
 */
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Window } from 'happy-dom';
import { createBack, createSheets } from './sheets';

let doc: Document;
let win: Window;
let layers: Array<() => void>;
let allClosed: number;
let sheets: ReturnType<typeof createSheets>;

/** Closes at once, where a browser would go through popstate first. */
const back = () => layers.pop()?.();

beforeEach(() => {
  win = new Window();
  doc = win.document as unknown as Document;
  doc.body.innerHTML = `
    <div id="root"><button id="opener">Open</button><button id="other">Other</button></div>
    <div id="live" data-live></div>`;
  layers = [];
  allClosed = 0;
  sheets = createSheets({ doc, pushLayer: (close) => layers.push(close), back, onAllClosed: () => { allClosed++; } });
});

const $ = (sel: string) => doc.querySelector<HTMLElement>(sel)!;
const focused = () => doc.activeElement as HTMLElement;

function press(key: string, init: { shiftKey?: boolean; repeat?: boolean; isComposing?: boolean } = {}) {
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (focused() ?? doc.body).dispatchEvent(event as unknown as Event);
  return event;
}

const openPlain = (over: Partial<Parameters<typeof sheets.open>[0]> = {}) =>
  sheets.open({
    title: 'Plain',
    opener: $('#opener'),
    html: '<input id="field"><button id="off" disabled>Off</button><div style="display:none"><button id="unseen">No</button></div><button id="last">Last</button>',
    ...over,
  });

describe('opening', () => {
  test('focus moves to the heading, inside a dialog named by it', () => {
    const sheet = openPlain({ title: '<b>Will & co</b>' });
    expect(focused().tagName).toBe('H3');
    expect(focused().textContent).toBe('<b>Will & co</b>');
    expect(sheet.getAttribute('role')).toBe('dialog');
    expect(sheet.getAttribute('aria-modal')).toBe('true');
    expect(sheet.getAttribute('aria-labelledby')).toBe(focused().id);
  });

  test('focus moves to the field that was asked for', () => {
    openPlain({ focus: '#field' });
    expect(focused().id).toBe('field');
  });

  test('the page behind is inert, the live region is not', () => {
    openPlain();
    expect($('#root').hasAttribute('inert')).toBe(true);
    expect($('#live').hasAttribute('inert')).toBe(false);
    expect($('.sheet-scrim').hasAttribute('inert')).toBe(false);
  });
});

describe('the focus trap', () => {
  test('Tab on the last control goes to the first', () => {
    openPlain();
    $('#last').focus();
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(focused().getAttribute('aria-label')).toBe('Close');
  });

  test('Shift+Tab on the first control goes to the last', () => {
    openPlain();
    $('[data-close]').focus();
    press('Tab', { shiftKey: true });
    expect(focused().id).toBe('last');
  });

  test('Shift+Tab from the heading, where a sheet opens, goes to the last control', () => {
    openPlain();
    press('Tab', { shiftKey: true });
    expect(focused().id).toBe('last');
  });

  test('Tab in the middle is left to the browser', () => {
    openPlain({ focus: '#field' });
    expect(press('Tab').defaultPrevented).toBe(false);
  });

  test('disabled and hidden controls are not ends', () => {
    openPlain({ html: '<button id="real">Real</button><button disabled>Off</button><div style="display:none"><button>No</button></div>' });
    $('#real').focus();
    press('Tab');
    expect(focused().getAttribute('aria-label')).toBe('Close');
  });

  test('Tab brings focus back from outside', () => {
    openPlain();
    focused().blur();
    press('Tab');
    expect(focused().getAttribute('aria-label')).toBe('Close');
  });

  test('nothing is trapped when no sheet is open', () => {
    $('#other').focus();
    expect(press('Tab').defaultPrevented).toBe(false);
    expect(press('Escape').defaultPrevented).toBe(false);
  });
});

describe('closing', () => {
  const ways: Array<[string, () => void]> = [
    ['Escape', () => { press('Escape'); }],
    ['the close button', () => $('[data-close]').click()],
    ['a tap beside the sheet', () => $('.sheet-scrim').click()],
    ['the Back gesture', back],
  ];
  for (const [name, close] of ways) {
    test(`${name} closes it, wakes the page and gives focus back`, () => {
      let closed = 0;
      openPlain({ onClose: () => { closed++; } });
      close();
      expect($('.sheet-scrim')).toBeNull();
      expect($('#root').hasAttribute('inert')).toBe(false);
      expect(focused().id).toBe('opener');
      expect([closed, allClosed, layers.length]).toEqual([1, 1, 0]);
    });
  }

  test('a tap inside the sheet does not close it', () => {
    openPlain();
    $('.sheet').click();
    expect(sheets.isOpen()).toBe(true);
  });

  test('Escape is left alone while composing, held down, or already used', () => {
    openPlain({ focus: '#field' });
    press('Escape', { isComposing: true });
    press('Escape', { repeat: true });
    $('#field').addEventListener('keydown', (e) => e.preventDefault());
    press('Escape');
    expect(sheets.isOpen()).toBe(true);
  });

  test('what was inert before stays inert after', () => {
    $('#root').setAttribute('inert', '');
    openPlain({ opener: null });
    back();
    expect($('#root').hasAttribute('inert')).toBe(true);
  });
});

describe('a sheet on a sheet', () => {
  beforeEach(() => {
    openPlain();
    sheets.open({ title: 'Upper', opener: $('#last'), html: '<button>One</button>' });
  });
  const scrims = () => [...doc.querySelectorAll('.sheet-scrim')].map((s) => s.hasAttribute('inert'));

  test('only the upper one is live', () => {
    expect(scrims()).toEqual([true, false]);
    expect(focused().textContent).toBe('Upper');
  });

  test('Escape closes one at a time, and focus walks back the way it came', () => {
    press('Escape');
    expect(scrims()).toEqual([false]);
    expect($('#root').hasAttribute('inert')).toBe(true);
    expect(focused().id).toBe('last');
    expect(allClosed).toBe(0);
    press('Escape');
    expect(focused().id).toBe('opener');
    expect(allClosed).toBe(1);
  });

  test('the lower heading takes focus when the opener is gone', () => {
    $('#last').remove();
    press('Escape');
    expect(focused().textContent).toBe('Plain');
  });
});

describe('keepFocus', () => {
  test('takes focus when its control was removed or disabled, and only then', () => {
    openPlain({ focus: '#field' });
    sheets.keepFocus();
    expect(focused().id).toBe('field');
    ($('#field') as HTMLInputElement).disabled = true;
    sheets.keepFocus();
    expect(focused().tagName).toBe('H3');
    $('#last').focus();
    $('#last').remove();
    sheets.keepFocus();
    expect(focused().tagName).toBe('H3');
  });
});

describe('confirm', () => {
  const copy = { title: 'Revoke access?', body: 'They will be cut off.', yes: 'Revoke access', no: 'Keep access' };

  test('is an alert dialog that reads its text and starts on the safe button', () => {
    void sheets.confirm(copy, $('#opener'));
    const sheet = $('.sheet');
    expect(sheet.getAttribute('role')).toBe('alertdialog');
    expect($(`#${sheet.getAttribute('aria-describedby')}`).textContent).toBe(copy.body);
    expect(focused().textContent).toBe(copy.no);
  });

  test('yes resolves true, with focus already back on the opener', async () => {
    const answer = sheets.confirm(copy, $('#opener'));
    $('[data-yes]').click();
    expect(focused().id).toBe('opener');
    expect(await answer).toBe(true);
  });

  test('a tap on yes counts only once there was time to read the question', async () => {
    const clock = spyOn(performance, 'now').mockReturnValue(1000);
    try {
      const answer = sheets.confirm(copy, $('#opener'));
      const tap = () => $('[data-yes]').dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail: 1 }) as unknown as Event);
      clock.mockReturnValue(1499);
      tap();
      expect(sheets.isOpen()).toBe(true);
      clock.mockReturnValue(1500);
      tap();
      expect(sheets.isOpen()).toBe(false);
      expect(await answer).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  for (const [name, close] of [
    ['no', () => $('[data-no]').click()],
    ['Escape', () => { press('Escape'); }],
    ['Back', back],
  ] as Array<[string, () => void]>) {
    test(`${name} resolves false`, async () => {
      const answer = sheets.confirm(copy, $('#opener'));
      close();
      expect(await answer).toBe(false);
    });
  }
});

describe('dropWithApp', () => {
  test("takes the machine's own sheets with it and leaves the rest", () => {
    openPlain({ withApp: true });
    sheets.dropWithApp();
    expect(sheets.isOpen()).toBe(false);
    expect($('#root').hasAttribute('inert')).toBe(false);
    expect(back).not.toThrow(); // its history step is still there, and does nothing

    openPlain();
    sheets.dropWithApp();
    expect(sheets.isOpen()).toBe(true);
  });
});

describe('createBack', () => {
  test('goes back once until the browser has answered', () => {
    let steps = 0;
    const nav = createBack(() => { steps++; });
    nav.back();
    nav.back();
    expect(steps).toBe(1);
    nav.settled();
    nav.back();
    expect(steps).toBe(2);
  });
});

describe('main.ts', () => {
  const source = readFileSync(path.join(import.meta.dir, 'main.ts'), 'utf8');

  test('asks nothing through a browser dialog', () => {
    expect(source).not.toMatch(/(?<![.\w])(?:window\.)?(?:prompt|confirm|alert)\(/);
  });

  test('builds no sheet of its own', () => {
    expect(source).not.toMatch(/role="(?:alert)?dialog"|sheet-scrim/);
  });
});
