import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LET_GO_KEEP_MS, letGoHire, moveHireAside, rehireHire, restoreHireFolder, sweepLetGo, type LetGoDeps, type RehireDeps } from '../let-go';
import type { EditResultFrame } from '../protocol';

const HIRE = '11111111-1111-4111-8111-111111111111';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const userData = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'let-go-'));
  dirs.push(d);
  return d;
};

function deps(result: EditResultFrame['result'] | null, over: Partial<LetGoDeps> = {}) {
  const calls: string[] = [];
  const d: LetGoDeps = {
    online: () => true,
    sendDelete: (hireId) => (calls.push(`delete:${hireId}`), 'e1'),
    editResult: async (id) => (calls.push(`wait:${id}`), result === null ? null : { type: 'edit_result', id, result, why: 'not the owner' }),
    forget: (hireId) => void calls.push(`forget:${hireId}`),
    stop: async (hireId) => void calls.push(`stop:${hireId}`),
    moveAside: (hireId) => void calls.push(`move:${hireId}`),
    onLateResult: (id) => void calls.push(`late:${id}`),
    ...over,
  };
  return { d, calls };
}

describe('letting a hire go', () => {
  test('the Hub applies the delete first; then the lease and jobs go before the run stops, so nothing reruns it, and the folder moves aside', async () => {
    const { d, calls } = deps('applied');
    expect(await letGoHire(d, HIRE)).toEqual({ ok: true });
    expect(calls).toEqual([`delete:${HIRE}`, 'wait:e1', `forget:${HIRE}`, `stop:${HIRE}`, `move:${HIRE}`]);
  });

  test('the folder moves only once the run has exited', async () => {
    let exited: () => void = () => {};
    const { d, calls } = deps('applied', { stop: (hireId) => new Promise<void>((r) => { calls.push(`stop:${hireId}`); exited = r; }) });
    const done = letGoHire(d, HIRE);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([`delete:${HIRE}`, 'wait:e1', `forget:${HIRE}`, `stop:${HIRE}`]);
    exited();
    expect(await done).toEqual({ ok: true });
    expect(calls.at(-1)).toBe(`move:${HIRE}`);
  });

  test('an answer that arrives after the wait still stops the hire and moves its folder aside; a late refusal does not', async () => {
    for (const result of ['applied', 'refused'] as const) {
      let late: ((f: EditResultFrame) => void) | null = null;
      const { d, calls } = deps(null, { onLateResult: (_id, handle) => void (late = handle) });
      expect((await letGoHire(d, HIRE)).ok).toBe(false);
      expect(calls).toEqual([`delete:${HIRE}`, 'wait:e1']);
      (late as unknown as (f: EditResultFrame) => void)({ type: 'edit_result', id: 'e1', result });
      await new Promise((r) => setTimeout(r, 0));
      expect(calls.slice(2)).toEqual(result === 'applied' ? [`forget:${HIRE}`, `stop:${HIRE}`, `move:${HIRE}`] : []);
    }
  });

  test('a refusal, no answer or no connection leaves the hire and its folder alone', async () => {
    for (const result of ['refused', 'conflict', null] as const) {
      const { d, calls } = deps(result);
      expect((await letGoHire(d, HIRE)).ok).toBe(false);
      expect(calls.filter((c) => c.startsWith('move') || c.startsWith('stop') || c.startsWith('forget'))).toEqual([]);
    }
    const offline = deps('applied', { online: () => false });
    expect(await letGoHire(offline.d, HIRE)).toEqual({ ok: false, error: "Crew Hub isn't connected, so the hire can't be let go now." });
    expect(offline.calls).toEqual([]);
  });

  test('a refusal shows the plain sentence for its code, else the why', async () => {
    const coded = deps('refused', { editResult: async (id) => ({ type: 'edit_result', id, result: 'refused', code: 'lead-cycle', why: 'that lead would make a cycle' }) });
    expect(await letGoHire(coded.d, HIRE)).toEqual({ ok: false, error: 'That lead would put the hire under itself.' });
    expect(await letGoHire(deps('refused').d, HIRE)).toEqual({ ok: false, error: 'not the owner' });
  });

  test('the folder moves to crew/.let-go and is deleted after 30 days', () => {
    const root = userData();
    fs.mkdirSync(path.join(root, 'crew', HIRE, 'work'), { recursive: true });
    fs.writeFileSync(path.join(root, 'crew', HIRE, 'work', 'a.txt'), 'x');
    moveHireAside(root, HIRE, 1000);
    expect(fs.existsSync(path.join(root, 'crew', HIRE))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'crew', '.let-go', HIRE, 'work', 'a.txt'), 'utf8')).toBe('x');
    sweepLetGo(root, 1000 + LET_GO_KEEP_MS - 1);
    expect(fs.existsSync(path.join(root, 'crew', '.let-go', HIRE))).toBe(true);
    sweepLetGo(root, 1000 + LET_GO_KEEP_MS);
    expect(fs.existsSync(path.join(root, 'crew', '.let-go', HIRE))).toBe(false);
  });

  test('a let-go folder with no stamp ages from the folder itself', () => {
    const root = userData();
    fs.mkdirSync(path.join(root, 'crew', '.let-go', HIRE), { recursive: true });
    sweepLetGo(root, Date.now() + LET_GO_KEEP_MS + 60_000);
    expect(fs.existsSync(path.join(root, 'crew', '.let-go', HIRE))).toBe(false);
  });

  test('a hire with no folder on this machine moves nothing, and a missing .let-go sweeps nothing', () => {
    const root = userData();
    expect(() => moveHireAside(root, HIRE, 1)).not.toThrow();
    expect(() => sweepLetGo(root, 1)).not.toThrow();
  });
});

describe('rehiring a let-go hire', () => {
  function rehireDeps(answer: EditResultFrame | null, over: Partial<RehireDeps> = {}) {
    const calls: string[] = [];
    const d: RehireDeps = {
      online: () => true,
      sendRehire: (hireId) => (calls.push(`rehire:${hireId}`), 'e2'),
      editResult: async (id) => (calls.push(`wait:${id}`), answer),
      restore: (hireId) => void calls.push(`restore:${hireId}`),
      onLateResult: (id) => void calls.push(`late:${id}`),
      ...over,
    };
    return { d, calls };
  }

  test('the Hub applies the rehire first, then the folder comes back', async () => {
    const { d, calls } = rehireDeps({ type: 'edit_result', id: 'e2', result: 'applied', objectId: HIRE, rev: 5 });
    expect(await rehireHire(d, HIRE)).toEqual({ ok: true });
    expect(calls).toEqual([`rehire:${HIRE}`, 'wait:e2', `restore:${HIRE}`]);
  });

  test("a refusal shows its plain sentence, and no answer or no connection restores nothing", async () => {
    const refused = rehireDeps({ type: 'edit_result', id: 'e2', result: 'refused', why: 'you already have a hire with that name' });
    expect(await rehireHire(refused.d, HIRE)).toEqual({ ok: false, error: 'You already have a hire with that name. Pick another.' });
    const silent = rehireDeps(null);
    expect((await rehireHire(silent.d, HIRE)).ok).toBe(false);
    for (const calls of [refused.calls, silent.calls]) expect(calls.some((c) => c.startsWith('restore'))).toBe(false);
    const offline = rehireDeps(null, { online: () => false });
    expect(await rehireHire(offline.d, HIRE)).toEqual({ ok: false, error: "Crew Hub isn't connected, so the hire can't be rehired now." });
    expect(offline.calls).toEqual([]);
  });

  test('a rehire the Hub applies after the wait still brings the folder back; a late refusal does not', async () => {
    let late: ((frame: EditResultFrame) => void) | undefined;
    const { d, calls } = rehireDeps(null, { onLateResult: (_id, handle) => void (late = handle) });
    expect((await rehireHire(d, HIRE)).ok).toBe(false);
    late!({ type: 'edit_result', id: 'e2', result: 'refused', why: 'only a let-go hire is rehired' });
    expect(calls.some((c) => c.startsWith('restore'))).toBe(false);
    late!({ type: 'edit_result', id: 'e2', result: 'applied', objectId: HIRE, rev: 5 });
    expect(calls).toContain(`restore:${HIRE}`);
  });

  test('a folder that cannot come back still leaves the hire rehired', async () => {
    const { d } = rehireDeps({ type: 'edit_result', id: 'e2', result: 'applied', objectId: HIRE, rev: 5 }, { restore: () => { throw new Error('busy'); } });
    expect(await rehireHire(d, HIRE)).toEqual({ ok: true });
  });

  test('the let-go folder moves back without its stamp; a folder already in place, or none, is left alone', () => {
    const root = userData();
    fs.mkdirSync(path.join(root, 'crew', HIRE, 'work'), { recursive: true });
    fs.writeFileSync(path.join(root, 'crew', HIRE, 'work', 'a.txt'), 'x');
    moveHireAside(root, HIRE, 1000);
    restoreHireFolder(root, HIRE);
    expect(fs.readFileSync(path.join(root, 'crew', HIRE, 'work', 'a.txt'), 'utf8')).toBe('x');
    expect(fs.existsSync(path.join(root, 'crew', HIRE, '.let-go-at'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'crew', '.let-go', HIRE))).toBe(false);
    fs.mkdirSync(path.join(root, 'crew', '.let-go', HIRE), { recursive: true });
    restoreHireFolder(root, HIRE);
    expect(fs.existsSync(path.join(root, 'crew', '.let-go', HIRE))).toBe(true);
    expect(() => restoreHireFolder(userData(), HIRE)).not.toThrow();
  });
});
