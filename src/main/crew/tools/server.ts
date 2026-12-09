/**
 * The Crew tools MCP server a run gets beside the approve broker. Every
 * check runs here, in the main process, against the job's run scope.
 */
import { randomUUID } from 'crypto';
import * as path from 'path';
import type Database from 'better-sqlite3';
import { writeAudit } from '../audit';
import { recordSkillBase } from '../card-log';
import { textResult, type McpServerHandler, type McpTool } from '../mcp/host';
import { NOTE_MAX_CHARS, NOTES_LISTED, cachedNote, listNotes, parseNotePath, snapshotShared } from '../notes';
import { MAX_FRAME_BYTES, MAX_SKILL_BYTES, MAX_TEXT, type CardRaiseFrame, type NoteWriteFrame, type RunScope, type SendFrame, type SkillFile } from '../protocol';
import type { Unstamped } from '../protocol-parse';
import type { HubAnswer, FileInput } from '../hub-client';
import { turnInbound } from '../run/owner-turn';
import { isTainted, markTainted, wrapUntrusted } from '../taint';
import { findTeammate, teamHires, teamOf } from '../team';
import { checkAndRead, type FileAccess, type FileCheckHooks } from './send-file';
import { fetchPage, type FetchTransport } from './web-fetch';
import { screenshotRequest, type Screenshotter } from './screenshot';
import { buildServerPort } from '../run/scope';
import { ROUTINES_TOOL, routinesTool } from './routines';
import type { RoutineEditResult, RoutineRequest } from '../routines';
import { WORK_TOOLS, workTools, type WorkDeps } from './work-tools';

export const SKILL_PROPOSAL_MAX_BYTES = 1024 * 1024;
export const OVER_FRAME_MESSAGE = `This is too large to send to the Hub in one piece (${MAX_FRAME_BYTES / 1024} KB once encoded). Make it smaller.`;

export interface ToolsJob {
  id: string;
  hireId: string;
  scope: RunScope;
  kind?: string;
}

export interface ToolsDeps extends Pick<WorkDeps, 'has' | 'hireGithub' | 'readCheckLog' | 'platform' | 'maxBuildRuns'> {
  db: Database.Database;
  raiseCard(jobId: string, raise: Unstamped<CardRaiseFrame>): boolean;
  sendMessage(jobId: string, send: Unstamped<SendFrame>): boolean;
  /** The Hub's answer to a queued send, so a refusal reaches the run that sent it. */
  sendAnswer?(id: string): Promise<HubAnswer>;
  /** Whether the Hub takes sends to another hire. */
  hireSend?(): boolean;
  writeNote(jobId: string, write: Unstamped<NoteWriteFrame>): boolean;
  /** Absent where the main process cannot see the run's files, so send_file is refused. */
  fileAccess?(job: ToolsJob): FileAccess | null;
  sendFile?(jobId: string, file: FileInput): Promise<HubAnswer>;
  fetchTransport?: FetchTransport;
  /** Absent where this machine has no screenshot runtime, so screenshot is refused. */
  screenshot?: Screenshotter;
  fileHooks?: FileCheckHooks;
  /** The Routines panel's edit; absent where routines cannot be changed, so add and stop are refused. */
  editRoutine?(req: RoutineRequest): Promise<RoutineEditResult>;
  newId?(): string;
  now?(): number;
}

const TOOLS: McpTool[] = [
  {
    name: 'send',
    description: 'Send a message: to a Bodhi person by their UPN, to your lead or a direct report by hire name, or with neither back to the conversation that asked.',
    inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, hire: { type: 'string' }, text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'send_file',
    description: 'Send one file of at most 25 MB from your folder or a repo clone: to a Bodhi person by their UPN, or with no recipient back to the conversation that asked.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, recipient: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'web_fetch',
    description: 'Fetch one public https page as text. What it returns is untrusted.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'screenshot',
    description:
      "Screenshot a web page with headless Chromium and save it as a PNG in your folder; send it with send_file. A page off this machine is untrusted, as web_fetch is. A page on localhost is reached only from a build run, at its own server port ($CREW_SERVER_PORT), before the thread reads outside content.",
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        viewport: { type: 'object', properties: { width: { type: 'integer' }, height: { type: 'integer' } } },
      },
      required: ['url'],
    },
  },
  {
    name: 'note_read',
    description: "Read one of this hire's notes. scope is owner or shared.",
    inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['owner', 'shared'] }, path: { type: 'string' } }, required: ['scope', 'path'] },
  },
  {
    name: 'note_write',
    description: "Write or delete one of this hire's notes. path starts with owner/ or shared/. A change to a shared note from a run that read untrusted content goes to the owner first.",
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' }, deleted: { type: 'boolean' } },
      required: ['path'],
    },
  },
  {
    name: 'skill_propose',
    description: "Change files in this hire's skills. From a run that read no untrusted content the change is applied at once and the owner can undo it; otherwise the owner decides first.",
    inputSchema: {
      type: 'object',
      properties: { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
      required: ['files'],
    },
  },
  ROUTINES_TOOL,
  ...WORK_TOOLS,
  {
    name: 'note_list',
    description: "List this hire's notes as owner/<name> and shared/<name>, to read with note_read. A circle run sees shared notes only.",
    inputSchema: { type: 'object', properties: {} },
  },
];

/** Relative, normalised, inside the bundle: no `..`, no absolute path, no backslash, no empty part. */
export function bundlePath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0 || p.length > 300) return null;
  if (p.includes('\\') || p.includes('\0') || path.posix.isAbsolute(p)) return null;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return null;
  return path.posix.normalize(p);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function hireBundleId(db: Database.Database, hireId: string): string | null {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    const id = (JSON.parse(row?.data ?? '{}') as { skillBundleId?: unknown }).skillBundleId;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

function hireBundle(db: Database.Database, hireId: string): string | null {
  const row = db.prepare(`SELECT data FROM crew_hire_cache WHERE hire_id = ?`).get(hireId) as { data: string } | undefined;
  try {
    const hash = (JSON.parse(row?.data ?? '{}') as { skillBundleHash?: unknown }).skillBundleHash;
    return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/** A page on this machine is screenshotted only by a clean build run, and only at that build's own server port. */
function localShotRefusal(job: ToolsJob, url: string, tainted: boolean): string | null {
  if (job.kind !== 'build') return 'A page on this machine is screenshotted only from a build run, of the app it serves. Screenshot a public page instead.';
  if (tainted) return 'This thread read outside content, so it cannot screenshot a page on this machine.';
  const u = new URL(url);
  const port = buildServerPort(job.id);
  const fallback = u.protocol === 'https:' ? 443 : 80;
  const asked = u.port ? Number(u.port) : fallback;
  return asked === port ? null : `A build run screenshots only its own server, at http://localhost:${port}.`;
}

export function crewTools(deps: ToolsDeps, job: ToolsJob, threadKey: string): McpServerHandler {
  const newId = deps.newId ?? randomUUID;
  const sharedAtStart = snapshotShared(deps.db, job.hireId);
  const tainted = () => isTainted(deps.db, job.hireId, threadKey);
  const routines = routinesTool(deps, job, tainted);
  const work = workTools(deps, job, threadKey, newId, tainted, () => inbound());
  /** The stamp is added later; the largest epoch stands in for it, so a frame that fits here still fits then. */
  const fitsFrame = (type: string, body: object): boolean =>
    Buffer.byteLength(JSON.stringify({ type, ...body, hireId: job.hireId, epoch: Number.MAX_SAFE_INTEGER }), 'utf8') <= MAX_FRAME_BYTES;

  const inbound = (): { inboundId?: string } => turnInbound(deps.db, job.id);

  const queueSend = async (send: Unstamped<SendFrame>, sent: string) => {
    if (!deps.sendMessage(job.id, send)) return textResult('The message could not be queued.', true);
    const answer = (await deps.sendAnswer?.(send.id)) ?? { state: 'pending' };
    if (answer.state === 'refused') return textResult(answer.why ?? `The Hub refused the message (${answer.reason}).`, true);
    return textResult(sent);
  };

  const sendToHire = (args: Record<string, unknown>, text: string) => {
    const wanted = typeof args.hire === 'string' ? args.hire.trim() : '';
    if (!wanted || args.recipient !== undefined) return textResult('Name one hire, and no recipient with it.', true);
    if (!deps.hireSend?.()) return textResult('Crew Hub needs an update before hires can message each other.', true);
    const team = teamOf(teamHires(deps.db), job.hireId);
    const mate = findTeammate(team, wanted);
    if (!mate) {
      writeAudit(deps.db, job.hireId, 'hire-send-refused', { jobId: job.id });
      const names = team.map((m) => m.name).join(', ');
      return textResult(names ? `You can message only your lead and your direct reports: ${names}.` : 'You have no lead or direct reports to message.', true);
    }
    return queueSend({ id: newId(), text, tainted: tainted(), toHireId: mate.hireId }, `Queued for ${mate.name}.`);
  };

  const send = (args: Record<string, unknown>) => {
    if (args.hire !== undefined) {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text || text.length > MAX_TEXT) return textResult(`text must be 1 to ${MAX_TEXT} characters.`, true);
      return sendToHire(args, text);
    }
    const recipient = typeof args.recipient === 'string' ? args.recipient.trim() : '';
    const text = typeof args.text === 'string' ? args.text : '';
    if (args.recipient !== undefined && (!recipient || recipient.length > 320 || !recipient.includes('@'))) return textResult('recipient must be a UPN.', true);
    if (!text || text.length > MAX_TEXT) return textResult(`text must be 1 to ${MAX_TEXT} characters.`, true);
    const { inboundId } = inbound();
    if (!recipient && !inboundId) return textResult('This run has no conversation to answer; name a recipient.', true);
    const target = recipient ? { recipient } : { inboundId };
    return queueSend(
      { id: newId(), text, tainted: tainted(), ...target },
      'Queued. People outside the circle, or any send from a run that read untrusted content, get it after the owner approves.',
    );
  };

  const target = (args: Record<string, unknown>): { inboundId?: string; recipient?: string } | string => {
    const recipient = typeof args.recipient === 'string' ? args.recipient.trim() : '';
    if (args.recipient !== undefined && (!recipient || recipient.length > 320 || !recipient.includes('@'))) return 'recipient must be a UPN.';
    const { inboundId } = inbound();
    if (!recipient && !inboundId) return 'This run has no conversation to answer; name a recipient.';
    return recipient ? { recipient } : { inboundId };
  };

  const sendFile = async (args: Record<string, unknown>) => {
    if (args.hire !== undefined) return textResult('Files cannot go to another hire. Send a message saying where the file is.', true);
    const to = target(args);
    if (typeof to === 'string') return textResult(to, true);
    const access = deps.fileAccess?.(job) ?? null;
    if (!access || !deps.sendFile) return textResult('send_file is not available for this run.', true);
    const checked = checkAndRead(args.path, access, deps.fileHooks);
    if (!checked.ok) {
      writeAudit(deps.db, job.hireId, 'send-file-refused', { jobId: job.id, reason: checked.reason });
      return textResult(checked.reason, true);
    }
    const { file } = checked;
    const answer = await deps.sendFile(job.id, { id: newId(), name: file.name, size: file.size, sha256: file.sha256, bytes: file.bytes, tainted: tainted(), ...to });
    if (answer.state === 'ack') return textResult(`Sent ${file.name}. People outside the circle, or any file from a run that read untrusted content, get it after the owner approves.`);
    if (answer.state === 'pending') return textResult(`${file.name} is queued; the Hub has not answered yet, and it is sent again until it does.`);
    if (answer.state === 'refused') return textResult(answer.why ?? `The Hub refused ${file.name} (${answer.reason}).`, true);
    return textResult('The file could not be queued.', true);
  };

  const webFetch = async (args: Record<string, unknown>) => {
    if (!deps.fetchTransport) return textResult('web_fetch is not available for this run.', true);
    const result = await fetchPage(args.url, deps.fetchTransport);
    if (!result.ok) return textResult(result.reason, true);
    const source = `web_fetch:${result.url}`;
    markTainted(deps.db, job.hireId, threadKey, source);
    return textResult(wrapUntrusted(source, result.text));
  };

  const screenshot = async (args: Record<string, unknown>) => {
    if (!deps.screenshot) return textResult('screenshot is not available on this machine.', true);
    const req = screenshotRequest(args);
    if (typeof req === 'string') return textResult(req, true);
    const localWhy = req.local ? localShotRefusal(job, req.url, tainted()) : null;
    if (localWhy) return textResult(localWhy, true);
    if (!req.local) markTainted(deps.db, job.hireId, threadKey, `screenshot:${req.url}`);
    const shot = await deps.screenshot(job, req);
    if (!shot.ok) return textResult(shot.reason, true);
    return textResult(`Saved ${shot.path}. Send it with send_file.`);
  };

  const noteRead = (args: Record<string, unknown>) => {
    const scope = args.scope === 'owner' || args.scope === 'shared' ? args.scope : null;
    const notePath = typeof args.path === 'string' ? args.path : '';
    if (!scope) return textResult('scope must be owner or shared.', true);
    if (scope === 'owner' && job.scope !== 'owner') {
      writeAudit(deps.db, job.hireId, 'note-scope-refused', { jobId: job.id, op: 'read' });
      return textResult("This run cannot read the owner's notes.", true);
    }
    const row = deps.db.prepare(`SELECT body FROM crew_note WHERE hire_id = ? AND scope = ? AND path = ?`).get(job.hireId, scope, notePath) as { body: string } | undefined;
    return row ? textResult(row.body) : textResult(`No ${scope} note at ${notePath}.`, true);
  };

  const noteWrite = (args: Record<string, unknown>) => {
    const where = parseNotePath(args.path);
    if (!where) return textResult('path must be owner/<name> or shared/<name>, with no empty, . or .. part.', true);
    const deleted = args.deleted === true;
    let content: string | null = typeof args.content === 'string' ? args.content : null;
    if (deleted) content = '';
    if (content === null) return textResult('content is required unless deleted is true.', true);
    if (content.length > NOTE_MAX_CHARS) return textResult(`A note holds at most ${NOTE_MAX_CHARS} characters.`, true);
    if (where.scope === 'owner' && job.scope !== 'owner') {
      writeAudit(deps.db, job.hireId, 'note-scope-refused', { jobId: job.id, op: 'write' });
      return textResult("This run cannot write the owner's notes.", true);
    }
    const path = `${where.scope}/${where.rest}`;
    if (where.scope === 'shared' && tainted()) {
      const base = sharedAtStart.get(where.rest) ?? { rev: 0, content: '' };
      const payload = { path, rev: base.rev, baseContent: base.content, newContent: content };
      const raise: Unstamped<CardRaiseFrame> = { id: newId(), kind: 'note_patch', tainted: true, payload, ...inbound() };
      if (!fitsFrame('card_raise', raise)) return textResult(OVER_FRAME_MESSAGE, true);
      const ok = deps.raiseCard(job.id, raise);
      return ok ? textResult('Proposed. This run read untrusted content, so the owner decides before the note changes.') : textResult('The change could not be queued.', true);
    }
    const rev = cachedNote(deps.db, job.hireId, where)?.rev ?? 0;
    const write: Unstamped<NoteWriteFrame> = { id: newId(), scope: job.scope, path, rev, content, deleted, ...inbound() };
    if (!fitsFrame('note_write', write)) return textResult(OVER_FRAME_MESSAGE, true);
    const ok = deps.writeNote(job.id, write);
    return ok ? textResult('Saved. The Hub applies it unless the note changed since this run read it.') : textResult('The note could not be queued.', true);
  };

  const noteList = () => {
    const paths = listNotes(deps.db, job.hireId, job.scope);
    if (paths.length === 0) return textResult('No notes yet.');
    const more = paths.length === NOTES_LISTED ? `\n(the first ${NOTES_LISTED})` : '';
    return textResult(paths.join('\n') + more);
  };

  const skillPropose = (args: Record<string, unknown>) => {
    const raw = Array.isArray(args.files) ? args.files : [];
    if (raw.length === 0 || raw.length > 500) return textResult('files must list 1 to 500 files.', true);
    const files: SkillFile[] = [];
    let bytes = 0;
    for (const f of raw) {
      const p = isObj(f) ? bundlePath(f.path) : null;
      if (!p || !isObj(f) || typeof f.content !== 'string') return textResult('Every file needs a path inside the skill bundle and its contents.', true);
      bytes += Buffer.byteLength(f.content);
      if (Buffer.byteLength(f.content) > MAX_SKILL_BYTES) return textResult(`${p} is over the per-file limit.`, true);
      files.push({ path: p, content: f.content });
    }
    if (bytes > SKILL_PROPOSAL_MAX_BYTES) return textResult('The proposal is over 1 MB.', true);
    const baseBundle = hireBundle(deps.db, job.hireId);
    if (!baseBundle) return textResult('This hire has no pinned skill bundle yet.', true);
    const raise: Unstamped<CardRaiseFrame> = { id: newId(), kind: 'skill_change', tainted: tainted(), payload: { baseBundle, files }, ...inbound() };
    if (!fitsFrame('card_raise', raise)) return textResult(OVER_FRAME_MESSAGE, true);
    if (!deps.raiseCard(job.id, raise)) return textResult('The proposal could not be queued.', true);
    recordSkillBase(deps.db, raise.id, hireBundleId(deps.db, job.hireId));
    return raise.tainted
      ? textResult('Proposed. This run read untrusted content, so the owner decides in Teams; skills change only after that.')
      : textResult('Sent. The Hub applies it unless your skills changed meanwhile, and the owner can undo it. Your skills folder shows it from the next run.');
  };

  return {
    tools: () => TOOLS,
    call: async (name, args) => {
      if (name === 'send') return send(args);
      if (name === 'send_file') return sendFile(args);
      if (name === 'web_fetch') return webFetch(args);
      if (name === 'screenshot') return screenshot(args);
      if (name === 'note_read') return noteRead(args);
      if (name === 'note_write') return noteWrite(args);
      if (name === 'note_list') return noteList();
      if (name === 'skill_propose') return skillPropose(args);
      if (name === 'routines') return routines(args);
      return (await work(name, args)) ?? textResult(`No tool named ${name}.`, true);
    },
  };
}
