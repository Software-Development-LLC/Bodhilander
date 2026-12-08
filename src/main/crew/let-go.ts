/** Letting a hire go: the Hub applies it first, then this machine stops the hire and sets its folder aside. */
import fs from 'node:fs';
import path from 'node:path';
import log from 'electron-log';
import type { CrewEditResult } from '../../shared/types';
import { editRefusalText } from './edit-refusal';
import type { EditResultFrame } from './protocol';

export const LET_GO_KEEP_MS = 30 * 24 * 60 * 60_000;
export const LET_GO_ANSWER_MS = 30_000;
const STAMP = '.let-go-at';

export interface LetGoDeps {
  online(): boolean;
  sendDelete(hireId: string): string;
  editResult(id: string): Promise<EditResultFrame | null>;
  /** The answer that arrives after the wait gave up; called once with it. */
  onLateResult(id: string, handle: (frame: EditResultFrame) => void): void;
  forget(hireId: string): void;
  /** Resolves once the hire's run has exited. */
  stop(hireId: string): Promise<void>;
  moveAside(hireId: string): void;
}

export async function letGoHire(deps: LetGoDeps, hireId: string): Promise<CrewEditResult> {
  if (!deps.online()) return { ok: false, error: "Crew Hub isn't connected, so the hire can't be let go now." };
  let id: string;
  try {
    id = deps.sendDelete(hireId);
  } catch (err) {
    log.warn('[Crew] could not queue a let go', err);
    return { ok: false, error: "The let go couldn't be queued." };
  }
  const answer = await deps.editResult(id);
  if (!answer) {
    deps.onLateResult(id, (late) => {
      if (late.result === 'applied') cleanUp(deps, hireId).catch((err) => log.warn('[Crew] could not finish a late let go', err));
    });
    return { ok: false, error: "Crew Hub hasn't answered yet. If it lets the hire go, this machine stops it then; check the hire in a minute." };
  }
  if (answer.result !== 'applied') return { ok: false, error: editRefusalText(answer, 'Crew Hub refused the let go.') };
  await cleanUp(deps, hireId);
  return { ok: true };
}

async function cleanUp(deps: LetGoDeps, hireId: string): Promise<void> {
  deps.forget(hireId);
  await deps.stop(hireId);
  try {
    deps.moveAside(hireId);
  } catch (err) {
    log.warn('[Crew] could not move a let-go hire folder aside', err);
  }
}

export interface RehireDeps {
  online(): boolean;
  sendRehire(hireId: string): string;
  editResult(id: string): Promise<EditResultFrame | null>;
  restore(hireId: string): void;
  onLateResult(id: string, handle: (frame: EditResultFrame) => void): void;
}

/** Bringing a let-go hire back: the Hub restores it and sets it up in Teams again; its folder comes back here. */
export async function rehireHire(deps: RehireDeps, hireId: string): Promise<CrewEditResult> {
  if (!deps.online()) return { ok: false, error: "Crew Hub isn't connected, so the hire can't be rehired now." };
  let id: string;
  try {
    id = deps.sendRehire(hireId);
  } catch (err) {
    log.warn('[Crew] could not queue a rehire', err);
    return { ok: false, error: "The rehire couldn't be queued." };
  }
  const answer = await deps.editResult(id);
  if (!answer) {
    deps.onLateResult(id, (late) => {
      if (late.result === 'applied') restoreFolder(deps, hireId);
    });
    return { ok: false, error: "Crew Hub hasn't answered yet; check the hire in a minute." };
  }
  if (answer.result !== 'applied') return { ok: false, error: editRefusalText(answer, 'Crew Hub refused the rehire.') };
  restoreFolder(deps, hireId);
  return { ok: true };
}

function restoreFolder(deps: RehireDeps, hireId: string): void {
  try {
    deps.restore(hireId);
  } catch (err) {
    log.warn('[Crew] could not bring a rehired hire folder back', err);
  }
}

const letGoRoot = (userData: string) => path.join(userData, 'crew', '.let-go');

/** A let-go hire's folder back in place, unless one is already there or it was swept. */
export function restoreHireFolder(userData: string, hireId: string): void {
  const from = path.join(letGoRoot(userData), hireId);
  const to = path.join(userData, 'crew', hireId);
  if (!fs.existsSync(from)) return;
  if (fs.existsSync(to)) {
    log.warn(`[Crew] ${to} already exists; the let-go folder stays in ${from} until it is swept`);
    return;
  }
  fs.renameSync(from, to);
  fs.rmSync(path.join(to, STAMP), { force: true });
}

export function moveHireAside(userData: string, hireId: string, now: number): void {
  const from = path.join(userData, 'crew', hireId);
  if (!fs.existsSync(from)) return;
  const to = path.join(letGoRoot(userData), hireId);
  fs.mkdirSync(letGoRoot(userData), { recursive: true });
  fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
  fs.writeFileSync(path.join(to, STAMP), String(now));
}

function stampOf(dir: string): number | null {
  try {
    const at = Number(fs.readFileSync(path.join(dir, STAMP), 'utf8'));
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

export function sweepLetGo(userData: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(letGoRoot(userData));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(letGoRoot(userData), name);
    try {
      const since = stampOf(dir) ?? fs.statSync(dir).ctimeMs;
      if (now - since >= LET_GO_KEEP_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.warn('[Crew] could not sweep a let-go folder', err);
    }
  }
}
