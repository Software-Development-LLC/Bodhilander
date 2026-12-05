/**
 * Edits sent to the Hub and the answers it gives them, shared by the IPC
 * handlers and the Crew tools a run calls.
 */
import { randomUUID } from 'crypto';
import log from 'electron-log';
import { getDatabase } from '../database';
import { HIRE_ANSWER_MS } from './hire';
import type { HubClient } from './hub-client';
import { getCrewHub } from './hub-service';
import type { EditOutcome } from './import-office';
import type { EditResultFrame } from './protocol';
import { editRoutine, NO_ANSWER, OFFLINE, type RoutineEditResult, type RoutineRequest } from './routines';
import type { EditInput } from './sync';

export function editResultFrom(hub: HubClient, id: string, timeoutMs: number): Promise<EditResultFrame | null> {
  return new Promise((resolve) => {
    const onResult = (frame: EditResultFrame) => {
      if (frame.id !== id) return;
      clearTimeout(timer);
      hub.off('edit-result', onResult);
      resolve(frame);
    };
    const timer = setTimeout(() => {
      hub.off('edit-result', onResult);
      resolve(null);
    }, timeoutMs);
    hub.on('edit-result', onResult);
  });
}

/** Send an edit and wait for the Hub's answer to it. */
export async function editAnswer(hub: HubClient, input: Omit<EditInput, 'id'>): Promise<EditOutcome> {
  const id = randomUUID();
  const answer = editResultFrom(hub, id, HIRE_ANSWER_MS);
  try {
    hub.sendEdit({ ...input, id });
  } catch (err) {
    log.warn('[Crew] could not queue an edit', err);
    return { ok: false, why: 'not queued' };
  }
  const frame = await answer;
  if (!frame) return { ok: false, why: NO_ANSWER };
  if (frame.result === 'applied') return { ok: true, objectId: frame.objectId };
  return { ok: false, why: frame.why ? `${frame.result}: ${frame.why}` : frame.result };
}

/** A routine edit on the live Hub: the Routines panel's path, and the routines tool's. */
export function routineHere(req: RoutineRequest): Promise<RoutineEditResult> {
  const hub = getCrewHub();
  if (!hub) return Promise.resolve({ ok: false, error: OFFLINE });
  return editRoutine(
    {
      online: () => hub.getStatus() === 'online',
      routineHire: (routineId) => {
        const row = getDatabase().prepare(`SELECT hire_id FROM crew_routine_cache WHERE routine_id = ?`).get(routineId) as { hire_id: string } | undefined;
        return row?.hire_id ?? null;
      },
      edit: (input) => editAnswer(hub, input),
    },
    req,
  );
}
