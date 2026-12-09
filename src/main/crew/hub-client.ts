/**
 * The one WebSocket to the Crew Hub, signed with the relay's machine key. A
 * bad-auth after the key changed offers Link again; nothing here clears the key.
 */
import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type Database from 'better-sqlite3';
import log from 'electron-log';
import { writeAudit } from './audit';
import { dropRefusedCard, markCardAcked, recordCardDecision, recordCardRaise } from './card-log';
import { EpochFence } from './epoch';
import { githubTrust } from './github-trust';
import { liveSettings } from './live-settings';
import { LeaseClock, systemClocks, type Clocks } from './lease';
import { LocalOutbox } from './local-outbox';
import { applyNoteResult } from './notes';
import { assertSendable, cutText, isErrorReason, parseHubFrame, trimTrailingSlashes, type Unstamped } from './protocol-parse';
import { CrewSync, type EditInput } from './sync';
import {
  HEARTBEAT_MS,
  MAX_FRAME_BYTES,
  OFFLINE_AFTER_MS,
  HUB_FEATURES,
  PROTOCOL_VERSION,
  authMessage,
  type HubFeature,
  type Product,
  type AuditFrame,
  type AuthFrame,
  type CardDecisionFrame,
  type CardRaiseFrame,
  type SendFrame,
  type FileFrame,
  type UsageFrame,
  type UsageReadFrame,
  type ChallengeFrame,
  type DeliverFrame,
  type EditResultFrame,
  type ErrorReason,
  type HubFrame,
  type LeaseRevokeFrame,
  type LeaseRevokedFrame,
  type MachineFrame,
  type RefusedFrame,
  type NoteWriteFrame,
  type RenewFrame,
  type RoutineFiredFrame,
  type ReplyFrame,
  type SyncPageFrame,
  type SyncKind,
  type SyncPullFrame,
  type SyncRef,
  type TokenRequestFrame,
  type SettingEditFrame,
  type SettingValue,
  type ReposReadFrame,
  type KnowledgePageFrame,
  type KnowledgeReadFrame,
  type BoardPageFrame,
  type BoardRequestFrame,
  type DirectoryPerson,
  type PeoplePageFrame,
  type PeopleReadFrame,
  type PersonFields,
  type PersonWriteFrame,
  type GithubAccess,
  type TypingFrame,
  type ArtifactRequestFrame,
  type CardAnswerFrame,
  type ChatPageFrame,
  type ChatReadFrame,
  type ChatSendFrame,
  type MovePayload,
  type UsageRecordFrame,
  type WelcomeFrame,
} from './protocol';

/** A board_request's own keys: everything but its address and the run's taint. */
export type BoardRequestKeys = Omit<BoardRequestFrame, 'type' | 'id' | 'hireId' | 'epoch' | 'requestedBy' | 'tainted'>;
/** Who a board_request is for: a job's hire at its stamp, or a hire at `epoch` with no job behind it. */
export type BoardAsker = { jobId: string } | { hireId: string; epoch: number };
export type BoardAnswer = { state: 'page'; frame: BoardPageFrame } | { state: 'refused'; reason: string; why?: string } | { state: 'no-answer' } | { state: 'unavailable' };

export type UsageInput = Omit<UsageRecordFrame, 'type' | 'id' | 'hireId' | 'epoch'>;

/** A send_file item, as the tool read it: the bytes travel, never the path. */
export type FileInput = { id: string; name: string; size: number; sha256: string; tainted: boolean; bytes: Uint8Array; inboundId?: string; recipient?: string };
/** The Hub's one answer per file, or `pending` while it is still being sent or re-sent. */
export type HubAnswer = { state: 'ack' } | { state: 'refused'; reason: string; why?: string } | { state: 'pending' } | { state: 'not-queued' };

/** A live chat frame's answer: `unavailable` when it was never sent, `no-answer` when sent and not answered. */
export type LiveAnswer = { state: 'ack' } | { state: 'refused'; reason: string; why?: string } | { state: 'no-answer' } | { state: 'unavailable' };
export type ChatReadAnswer = { state: 'page'; frame: ChatPageFrame } | Exclude<LiveAnswer, { state: 'ack' }>;
type ChatWaiter = { read: boolean; settle: (answer: LiveAnswer | { state: 'page'; frame: ChatPageFrame }) => void };

export const CHAT_ANSWER_WAIT_MS = 10_000;

const chatOutcome = (answer: LiveAnswer): string => (answer.state === 'refused' ? `refused: ${answer.reason}` : answer.state);
export const FILE_ANSWER_WAIT_MS = 120_000;
export const SEND_ANSWER_WAIT_MS = 10_000;
export const PEOPLE_ANSWER_WAIT_MS = 10_000;
/** Pages one directory read may take before it stops: far above any org this serves. */
export const MAX_PEOPLE_PAGES = 50;
/** How often a paced file send looks again while the socket still holds the last chunk. */
export const FILE_PACE_MS = 10;

export const HUB_URL_PRODUCTION = 'https://crew.gobodhi.com';
export const HUB_URL_DEVELOPMENT = 'https://crew-dev.gobodhi.com';
export const HUB_URL_PREF = 'crew.hubUrl';
export const MACHINE_ID_PREF = 'crew.machineId';

/** A v4-shaped uuid fixed by its seed, so a re-send keeps the id the Hub dedups on. */
export function derivedUuid(seed: string): string {
  const b = createHash('sha256').update(seed).digest();
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const CARD_FEATURE: Partial<Record<CardRaiseFrame['kind'], HubFeature>> = { grant: 'repo-grant', needs_you: 'needs-you', build: 'build', deploy: 'deploy' };

type TokenKindExtra = { logs?: boolean; buildId?: string };

/** The features this machine understands, of those the challenge advertised. */
export function advertisedFeatures(raw: unknown): HubFeature[] {
  if (!Array.isArray(raw)) return [];
  return HUB_FEATURES.filter((f) => raw.includes(f));
}

function withoutProducts(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'products'));
}

const SCOPE_KEYS = ['repos', 'patterns', 'exclude'] as const;
// A repo name's characters plus the Hub's one wildcard: the names are written into the hire's handbook.
const NAME = /^[\w.*-]{1,100}$/;
const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string' && NAME.test(s));

/** The most of one product's grounding a handbook carries. */
export const GROUNDING_MAX = 12_000;

function catalogEntry(p: Product): Product {
  const entry: Product = { id: p.id, label: p.label };
  for (const key of SCOPE_KEYS) {
    const names = p[key];
    if (isNames(names)) entry[key] = [...names];
  }
  if (typeof p.grounding === 'string' && p.grounding.trim() !== '') entry.grounding = p.grounding.slice(0, GROUNDING_MAX);
  // Patterns without the exclusions that narrow them would claim more than the Hub grants.
  if (p.exclude !== undefined && !entry.exclude) delete entry.patterns;
  if (typeof p.board === 'number' && Number.isSafeInteger(p.board) && p.board > 0) entry.board = p.board;
  return entry;
}

/** welcome.products as sent, or null when the Hub sent no usable catalog. A malformed scope field is dropped, not the entry. */
export function productCatalog(raw: unknown): Product[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ok = raw.every((p) => typeof p === 'object' && p !== null && typeof p.id === 'string' && p.id !== '' && typeof p.label === 'string');
  return ok ? raw.map(catalogEntry) : null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Plain http, and so plain ws, only for a Hub on this machine. */
export function isLoopbackHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

function isHttps(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname !== '';
  } catch {
    return false;
  }
}

/** Packaged builds on either channel use production; unpackaged, `crew.hubUrl` overrides with https, or http on loopback. */
export function resolveHubUrl(isPackaged: boolean, override: string | null): string {
  if (isPackaged) return HUB_URL_PRODUCTION;
  const trimmed = override?.trim();
  if (trimmed && (isHttps(trimmed) || isLoopbackHttp(trimmed))) return trimTrailingSlashes(trimmed);
  if (trimmed) log.warn('[Crew] ignored crew.hubUrl: it must be https, or http on this machine');
  return HUB_URL_DEVELOPMENT;
}

export const CLOSE_CODES: Record<number, ErrorReason> = {
  4426: 'protocol-version',
  4401: 'bad-auth',
  4403: 'pending',
  4410: 'unlinked',
  4408: 'auth-timeout',
  4409: 'replaced',
};

export const BACKOFF_FIRST_MS = 1000;
export const BACKOFF_CAP_MS = 30_000;
/** While the owner is approving the link, the approval should be noticed within seconds. */
export const BACKOFF_PENDING_CAP_MS = 3000;
export const SKEW_LIMIT_MS = 2 * 60_000;
export const USAGE_READ_TIMEOUT_MS = 10_000;
export const KNOWLEDGE_READ_TIMEOUT_MS = 90_000;
export const BOARD_WAIT_MS = 30_000;
/** Heartbeats left unrenewed before the socket is treated as dead: the Hub's own offline window. */
export const MISSED_RENEWS_LIMIT = OFFLINE_AFTER_MS / HEARTBEAT_MS;

export type HubStatus =
  | 'idle'
  | 'connecting'
  | 'online'
  | 'pending'
  | 'unavailable'
  | 'update-required'
  | 'link-again'
  | 'unlinked'
  | 'key-unavailable'
  | 'replaced';

/** The subset of `ws`'s WebSocket this client uses. */
export interface HubSocket {
  send(data: string): void;
  /** Bytes queued but not yet written; a file's next chunk waits until it is 0. */
  readonly bufferedAmount?: number;
  close(code?: number): void;
  terminate(): void;
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: unknown) => void): unknown;
  on(event: 'close', cb: (code: number) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface HubClientDeps {
  db: Database.Database;
  hubUrl: string;
  getMachineId(): string | null;
  forgetMachineId(): void;
  sign(message: Uint8Array): Buffer;
  connect(url: string, options: { maxPayload: number }): HubSocket;
  /** Interrupt the hire's running run, if any. The run loop arrives with the runs part. */
  interruptRun(hireId: string): void;
  clocks?: Clocks;
  timers?: Timers;
  random?: () => number;
  newId?: () => string;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

type Phase = 'challenge' | 'welcome' | 'open';

export class HubClient extends EventEmitter {
  readonly lease: LeaseClock;
  readonly fence: EpochFence;
  readonly outbox: LocalOutbox;
  readonly sync: CrewSync;
  private readonly clocks: Clocks;
  private readonly usageWaiters = new Map<string, (frame: UsageFrame | null) => void>();
  private readonly knowledgeWaiters = new Map<string, (frame: KnowledgePageFrame | null) => void>();
  private readonly boardWaiters = new Map<string, (answer: BoardAnswer) => void>();
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly hubHost: string;
  private readonly wsPath: string;
  private readonly wsScheme: 'ws' | 'wss';
  private readonly newId: () => string;

  private socket: HubSocket | null = null;
  private phase: Phase = 'challenge';
  private status: HubStatus = 'idle';
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private sweepTimer: unknown = null;
  private errorReason: string | null = null;
  private sendIndex = 0;
  private readonly heartbeatSentAt = new Map<number, number>();
  private pullSentAt: number | null = null;
  private readonly auditedTypes = new Set<string>();
  private syncRequested = false;
  private skewMs = 0;
  private ownerName: string | null = null;
  private ownerUpn: string | null = null;
  private features: HubFeature[] = [];
  private catalog: Product[] | null = null;
  private files: { id: string; chunks: Iterator<string>; last: number; sent: (sentAt: number, ms: number) => void }[] = [];
  private filePump: unknown = null;
  private readonly answerWaiters = new Map<string, (answer: HubAnswer) => void>();
  private readonly chatWaiters = new Map<string, ChatWaiter>();
  private readonly peopleWaiters = new Map<string, (frame: PeoplePageFrame | null) => void>();
  private people: DirectoryPerson[] | null = null;

  constructor(private readonly deps: HubClientDeps) {
    super();
    this.clocks = deps.clocks ?? systemClocks;
    this.timers = deps.timers ?? realTimers;
    this.random = deps.random ?? Math.random;
    const url = new URL(deps.hubUrl);
    this.hubHost = url.host;
    this.wsPath = `${trimTrailingSlashes(url.pathname)}/ws`;
    this.wsScheme = isLoopbackHttp(deps.hubUrl) ? 'ws' : 'wss';
    this.lease = new LeaseClock(this.clocks);
    this.fence = new EpochFence(deps.db);
    this.outbox = new LocalOutbox(deps.db, this.fence, this.random);
    this.newId = deps.newId ?? randomUUID;
    this.sync = new CrewSync(deps.db, this.newId);
  }

  get hubUrl(): string {
    return this.deps.hubUrl;
  }

  getStatus(): HubStatus {
    return this.status;
  }

  owner(): { name: string; upn: string } | null {
    return this.ownerName === null ? null : { name: this.ownerName, upn: this.ownerUpn ?? '' };
  }

  /** The Hub's product catalog from the latest welcome; null when it sent none or does not take products on a hire edit. */
  products(): Product[] | null {
    return this.hireProducts() ? this.catalog : null;
  }

  /** Whether the connected Hub advertised `feature` on its challenge. */
  has(feature: HubFeature): boolean {
    return this.features.includes(feature);
  }

  /** Whether the connected Hub advertised hire-to-hire sends on its challenge. */
  hireSend(): boolean {
    return this.features.includes('hire-send');
  }

  /** Whether the connected Hub advertised that hire edits may carry products. */
  hireProducts(): boolean {
    return this.features.includes('products');
  }

  /** Signed Hub minus local wall time, from the latest challenge or renew. */
  clockSkewMs(): number {
    return this.skewMs;
  }

  /** Routines hold while the clock is more than 2 minutes off the Hub's. */
  routinesHeldForSkew(): boolean {
    return Math.abs(this.skewMs) > SKEW_LIMIT_MS;
  }

  start(): void {
    if (!this.stopped) return;
    if (!this.deps.getMachineId()) return;
    this.stopped = false;
    this.guarded('prune', () => this.outbox.prune());
    this.sweepTimer = this.timers.setInterval(() => this.guarded('sweep', () => this.sweep()), 1000);
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.timers.clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    this.socket?.close(1000);
    this.socket = null;
    this.releaseLeases();
    this.connectionClosed();
  }

  private connectionClosed(): void {
    this.phase = 'challenge';
    this.features = [];
    for (const settle of [...this.usageWaiters.values()]) settle(null);
    for (const settle of [...this.knowledgeWaiters.values()]) settle(null);
    for (const settle of [...this.boardWaiters.values()]) settle({ state: 'no-answer' });
    for (const settle of [...this.peopleWaiters.values()]) settle(null);
    for (const waiter of [...this.chatWaiters.values()]) waiter.settle({ state: 'no-answer' });
    this.lease.onConnectionClosed();
    this.outbox.onConnectionClosed();
    this.sync.onClosed();
    this.heartbeatSentAt.clear();
    this.pullSentAt = null;
    this.stopFiles();
  }

  private stopFiles(): void {
    this.files = [];
    if (this.filePump !== null) this.timers.clearTimeout(this.filePump);
    this.filePump = null;
  }

  /** One file at a time, one chunk per turn, and only once the socket has written the last: a heartbeat waits behind at most one chunk. */
  private pumpFiles(): void {
    this.filePump = null;
    const file = this.files[0];
    if (!file || this.phase !== 'open' || !this.socket) return;
    if ((this.socket.bufferedAmount ?? 0) > 0) {
      this.filePump = this.timers.setTimeout(() => this.guarded('file', () => this.pumpFiles()), FILE_PACE_MS);
      return;
    }
    const next = file.chunks.next();
    if (next.done) {
      this.files.shift();
      file.sent(file.last, this.clocks.wall());
    } else {
      file.last = this.sender.send(next.value);
    }
    if (this.files.length > 0) this.filePump = this.timers.setTimeout(() => this.guarded('file', () => this.pumpFiles()), 0);
  }

  /** powerMonitor `resume`: every lease lapses until a heartbeat sent after the wake is renewed. */
  onResume(): void {
    this.guarded('resume', () => {
      this.lease.onResume();
      this.heartbeatSentAt.clear();
      this.sweep();
      if (this.phase === 'open') this.heartbeat();
    });
  }

  canStart(hireId: string, epoch: number): boolean {
    return this.lease.held(hireId, epoch);
  }

  private setStatus(status: HubStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }

  private open(): void {
    const machineId = this.deps.getMachineId();
    if (!machineId) {
      this.stopped = true;
      this.setStatus('unlinked');
      return;
    }
    this.phase = 'challenge';
    this.errorReason = null;
    this.sendIndex = 0;
    this.syncRequested = false;
    this.auditedTypes.clear();
    this.setStatus(this.status === 'pending' ? 'pending' : 'connecting');
    let socket: HubSocket;
    try {
      socket = this.deps.connect(`${this.wsScheme}://${this.hubHost}${this.wsPath}`, { maxPayload: MAX_FRAME_BYTES });
    } catch (err) {
      log.warn('[Crew] could not open the Hub socket', err);
      this.scheduleReconnect('unavailable');
      return;
    }
    this.socket = socket;
    socket.on('message', (data) => {
      if (this.socket === socket) this.onMessage(String(data));
    });
    socket.on('close', (code) => {
      if (this.socket === socket) this.onClose(code);
    });
    socket.on('error', (err) => log.warn('[Crew] Hub socket error', err.message));
  }

  private readonly sender = {
    send: (text: string): number => {
      this.socket?.send(text);
      this.sendIndex += 1;
      return this.sendIndex;
    },
    sendFile: (id: string, chunks: () => Iterable<string>, sent: (sentAt: number, ms: number) => void): void => {
      if (this.files.some((f) => f.id === id)) return;
      this.files.push({ id, chunks: chunks()[Symbol.iterator](), last: 0, sent });
      if (this.filePump === null) this.pumpFiles();
    },
  };

  private send(frame: MachineFrame): number {
    return this.sender.send(assertSendable(frame));
  }

  /** A timer callback that throws is logged and audited, never left to crash the main process. */
  private guarded(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.error(`[Crew] the ${what} timer threw`, err);
      this.audit('hub-timer-error', { timer: what });
    }
  }

  /** An audit row that cannot be written leaves the log line as the only record. */
  private audit(event: string, detail: Record<string, unknown>): void {
    try {
      writeAudit(this.deps.db, null, event, detail);
    } catch (err) {
      log.error(`[Crew] could not audit ${event}`, err);
    }
  }

  private onMessage(raw: string): void {
    const parsed = parseHubFrame(raw);
    if (!parsed.ok) {
      const key = parsed.type ?? parsed.problem;
      log.warn(`[Crew] dropped a Hub frame: ${parsed.problem}`, parsed.type ?? '');
      if (!this.auditedTypes.has(key)) {
        this.auditedTypes.add(key);
        this.audit('hub-frame-dropped', { problem: parsed.problem, type: parsed.type ?? null });
      }
      if (this.phase !== 'open' && (parsed.type === 'challenge' || parsed.type === 'welcome')) this.socket?.close(1000);
      return;
    }
    try {
      this.handle(parsed.frame);
    } catch (err) {
      log.error('[Crew] a Hub frame handler threw', err);
      this.audit('hub-frame-handler-error', { type: parsed.frame.type });
    }
  }

  private handle(frame: HubFrame): void {
    if (frame.type === 'error') {
      this.errorReason = frame.reason;
      return;
    }
    if (this.phase === 'challenge') {
      if (frame.type === 'challenge') this.onChallenge(frame);
      else this.socket?.close(1000);
      return;
    }
    if (this.phase === 'welcome') {
      if (frame.type === 'welcome') this.onWelcome(frame);
      else this.socket?.close(1000);
      return;
    }
    switch (frame.type) {
      case 'deliver':
        return this.onDeliver(frame);
      case 'ack':
        return this.onAck(frame.id);
      case 'renew':
        return this.onRenew(frame);
      case 'refused':
        return this.onRefused(frame);
      case 'lease_revoke':
        return this.onLeaseRevoke(frame);
      case 'change':
        return this.sendPull(this.sync.onChange(frame.seq, this.clocks.wall()));
      case 'sync_page':
        return this.onSyncPage(frame);
      case 'edit_result':
        return this.onEditResult(frame);
      case 'artifact':
        this.emit('artifact', frame);
        return;
      case 'card_decision':
        return this.onCardDecision(frame);
      case 'usage':
        this.usageWaiters.get(frame.id)?.(frame);
        return;
      case 'token':
        this.emit('token', frame);
        return;
      case 'repos_page':
        this.emit('repos-page', frame);
        return;
      case 'github_auth':
        githubTrust.applyAuth(frame);
        this.emit('github-auth', frame);
        return;
      case 'github_trust':
        githubTrust.applyTrust(frame);
        return;
      case 'settings':
        liveSettings.apply(frame);
        this.emit('settings', frame);
        return;
      case 'knowledge_page':
        this.knowledgeWaiters.get(frame.id)?.(frame);
        return;
      case 'people_page':
        this.peopleWaiters.get(frame.id)?.(frame);
        return;
      case 'board_page':
        this.boardWaiters.get(frame.id)?.({ state: 'page', frame });
        return;
      case 'chat_page':
        return this.onChatPage(frame);
      case 'chat_message':
        this.emit('chat-message', frame);
        return;
      case 'chat_card':
        this.emit('chat-card', frame);
        return;
      default:
        log.warn(`[Crew] ignored a ${frame.type} frame after welcome`);
    }
  }

  private onChallenge(frame: ChallengeFrame): void {
    if (frame.version !== PROTOCOL_VERSION) {
      this.stopReconnecting('update-required');
      this.socket?.close(1000);
      return;
    }
    this.skewMs = frame.hubTime - this.clocks.wall();
    const machineId = this.deps.getMachineId();
    let sig: string;
    try {
      if (!machineId) throw new Error('no machine id');
      sig = this.deps.sign(new TextEncoder().encode(authMessage(this.hubHost, machineId, frame.nonce))).toString('base64');
    } catch (err) {
      log.warn('[Crew] could not sign the Hub challenge', err);
      this.stopReconnecting('key-unavailable');
      this.socket?.close(1000);
      return;
    }
    this.features = advertisedFeatures(frame.features);
    const auth: AuthFrame = { type: 'auth', version: PROTOCOL_VERSION, machineId, sig, ...(this.features.length > 0 ? { features: this.features } : {}) };
    this.send(auth);
    this.phase = 'welcome';
  }

  private onWelcome(frame: WelcomeFrame): void {
    if (frame.machineId !== this.deps.getMachineId()) {
      this.stopReconnecting('link-again');
      this.socket?.close(1000);
      return;
    }
    this.phase = 'open';
    this.attempt = 0;
    this.skewMs = frame.hubTime - this.clocks.wall();
    this.ownerName = frame.ownerName;
    this.ownerUpn = frame.ownerUpn;
    this.catalog = productCatalog(frame.products);
    this.setStatus('online');
    this.emit('welcome', frame);
    this.guarded('drain', () => this.outbox.drain(this.sender, this.clocks.wall()));
    this.guarded('pull', () => this.sendPull(this.sync.onConnect(this.clocks.wall())));
    this.guarded('heartbeat', () => this.heartbeat());
    if (this.has('directory')) this.readDirectory().catch((err) => log.warn('[Crew] could not read the directory', err));
    this.heartbeatTimer = this.timers.setInterval(() => this.guarded('heartbeat', () => this.heartbeat()), HEARTBEAT_MS);
  }

  private heartbeat(): void {
    if (this.heartbeatSentAt.size >= MISSED_RENEWS_LIMIT) {
      this.dropDeadSocket();
      return;
    }
    const seq = this.lease.sendHeartbeat();
    const sentAt = this.send({ type: 'heartbeat', seq });
    this.heartbeatSentAt.set(seq, sentAt);
    this.outbox.tick(this.sender, this.clocks.wall());
    this.sendPull(this.sync.resend(this.clocks.wall()));
  }

  private sendPull(frame: SyncPullFrame | null): void {
    if (frame) this.pullSentAt = this.send(frame);
  }

  private onSyncPage(frame: SyncPageFrame): void {
    if (frame.id !== this.sync.pendingId()) {
      log.info(`[Crew] sync_page ${frame.id} matched no pull`);
      return;
    }
    if (this.pullSentAt !== null) this.outbox.noteAnswered(this.pullSentAt);
    this.pullSentAt = null;
    this.sendPull(this.sync.onPage(frame, this.clocks.wall()));
    this.emit('synced', frame.changes.length);
  }

  private onEditResult(frame: EditResultFrame): void {
    const sent = this.outbox.frameOf(frame.id);
    try {
      if (sent?.type === 'note_write') applyNoteResult(this.deps.db, sent, frame);
      this.sendPull(this.sync.onEditResult(frame, this.clocks.wall(), sent?.type === 'edit' ? sent : null));
    } catch (err) {
      log.warn(`[Crew] could not apply edit_result ${frame.id}; the next sync catches up`, err);
    }
    try {
      this.emit('edit-result', frame);
    } finally {
      if (!this.outbox.onAck(frame.id)) log.info(`[Crew] edit_result for ${frame.id} matched no edit`);
    }
  }

  private onDeliver(frame: DeliverFrame): void {
    const before = this.fence.known(frame.hireId);
    const outcome = this.fence.recordDelivery(frame);
    if (before !== null && frame.epoch > before) this.onNewerEpoch(frame.hireId, frame.epoch, before);
    this.send({ type: 'ack', id: frame.id });
    if (outcome !== 'duplicate') this.emit('job', { id: frame.id, hireId: frame.hireId, outcome });
  }

  /** Fenced like a delivery, and acked only once handled, so a decision that failed comes again. */
  private onCardDecision(frame: CardDecisionFrame): void {
    const before = this.fence.known(frame.hireId);
    if (before !== null && frame.epoch < before) {
      this.audit('card-decision-stale', { hireId: frame.hireId, raiseId: frame.raiseId, epoch: frame.epoch, known: before });
      this.send({ type: 'ack', id: frame.id });
      return;
    }
    if (this.fence.observe(frame.hireId, frame.epoch)) this.onNewerEpoch(frame.hireId, frame.epoch, before);
    this.emit('card-decision', frame);
    recordCardDecision(this.deps.db, frame.raiseId, frame.decision, frame.decidedBy);
    this.send({ type: 'ack', id: frame.id });
  }

  /** The fence has already dropped the older jobs; a run for one of them must not finish. */
  private onNewerEpoch(hireId: string, epoch: number, before: number | null): void {
    if (before !== null) this.deps.interruptRun(hireId);
    this.emit('epoch', { hireId, epoch });
  }

  private onChatPage(frame: ChatPageFrame): void {
    const waiter = this.chatWaiters.get(frame.id);
    if (waiter?.read) waiter.settle({ state: 'page', frame });
    else log.info(`[Crew] chat_page ${frame.id} matched no read`);
  }

  /** The outbox and its waiters claim an id first; a chat waiter takes only an id nothing else holds. */
  private onAck(id: string): void {
    const chat = this.chatWaiters.get(id);
    const waiter = this.answerWaiters.get(id);
    const queued = this.outbox.onAck(id);
    if (chat && !waiter && !queued) {
      if (!chat.read) chat.settle({ state: 'ack' });
      return;
    }
    waiter?.({ state: 'ack' });
    if (!queued) log.info(`[Crew] ack for ${id} matched no outbox item`);
    markCardAcked(this.deps.db, id);
  }

  private onRenew(frame: RenewFrame): void {
    this.skewMs = frame.hubTime - this.clocks.wall();
    const sentAt = this.heartbeatSentAt.get(frame.seq);
    this.heartbeatSentAt.delete(frame.seq);
    if (sentAt !== undefined) this.outbox.noteAnswered(sentAt);
    for (const { hireId, epoch } of frame.leases) {
      const before = this.fence.known(hireId);
      if (this.fence.observe(hireId, epoch)) this.onNewerEpoch(hireId, epoch, before);
    }
    const renewed = this.lease.onRenew(frame.seq, frame.leases);
    if (renewed.length > 0) this.emit('renewed', renewed);
  }

  private onRefused(frame: RefusedFrame): void {
    const chat = this.chatWaiters.get(frame.id);
    const result = this.outbox.onRefused(frame.id, frame.reason);
    if (chat && !result && !this.waitsFor(frame.id)) {
      return chat.settle({ state: 'refused', reason: frame.reason, ...(frame.why ? { why: frame.why } : {}) });
    }
    this.answerWaiters.get(frame.id)?.({ state: 'refused', reason: frame.reason, ...(frame.why ? { why: frame.why } : {}) });
    const usageWaiter = this.usageWaiters.get(frame.id);
    if (usageWaiter) return usageWaiter(null);
    const knowledgeWaiter = this.knowledgeWaiters.get(frame.id);
    if (knowledgeWaiter) return knowledgeWaiter(null);
    const peopleWaiter = this.peopleWaiters.get(frame.id);
    if (peopleWaiter) return peopleWaiter(null);
    const boardWaiter = this.boardWaiters.get(frame.id);
    if (boardWaiter) return boardWaiter({ state: 'refused', reason: frame.reason, ...(frame.why ? { why: frame.why } : {}) });
    if (!result) {
      this.emit('refused', frame);
      return;
    }
    if (result.frameType === 'card_raise') {
      dropRefusedCard(this.deps.db, frame.id, frame.reason);
      this.emit('card-refused', frame.id);
    }
    if (result.action === 'sync' && !this.syncRequested) {
      this.syncRequested = true;
      this.sendPull(this.sync.request(this.clocks.wall()));
      this.emit('sync-needed');
    }
  }

  private onLeaseRevoke(frame: LeaseRevokeFrame): void {
    const { hireId } = frame;
    this.lease.revoke(hireId);
    this.deps.interruptRun(hireId);
    const epoch = this.fence.revokeEpoch(hireId);
    if (frame.mode === 'drop') {
      this.fence.dropHire(hireId);
    } else {
      if (frame.mode !== 'pause') {
        log.warn(`[Crew] lease_revoke with unknown mode for ${hireId}; treating it as pause`);
        this.audit('lease-revoke-unknown-mode', { hireId, mode: frame.mode });
      }
      this.fence.requeueRunning(hireId);
    }
    const answer: LeaseRevokedFrame = { type: 'lease_revoked', hireId, epoch };
    this.send(answer);
    this.emit('revoked', { hireId, mode: frame.mode });
  }

  /** The Hub let the hire go: this machine stops leasing it and drops its jobs, so nothing runs it again. */
  forgetHire(hireId: string): void {
    this.lease.revoke(hireId);
    this.fence.dropHire(hireId);
    this.audit('hire-let-go', { hireId });
  }

  /** Queue a run's reply, cut to MAX_TEXT, stamped with its job's epoch and carrying the run's taint. False when fenced or already queued. */
  sendReply(jobId: string, text: string, tainted: boolean): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: ReplyFrame = { type: 'reply', id: jobId, hireId: stamp.hireId, epoch: stamp.epoch, text: cutText(text), tainted };
    return this.queue(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  private queue(frame: MachineFrame & { id: string }, meta: { hireId?: string; epoch?: number; jobId?: string }): boolean {
    if (!this.outbox.enqueue(frame, meta)) return false;
    if (this.phase === 'open') this.outbox.sendNow(frame.id, this.sender, this.clocks.wall());
    return true;
  }

  /** A card goes out only once its inbox log row is written with it. */
  private queueCard(frame: CardRaiseFrame, meta: { hireId: string; epoch: number; jobId?: string }): boolean {
    const queued = this.deps.db.transaction(() => {
      if (!this.outbox.enqueue(frame, meta)) return false;
      recordCardRaise(this.deps.db, frame, this.clocks.wall());
      return true;
    })();
    if (queued && this.phase === 'open') this.outbox.sendNow(frame.id, this.sender, this.clocks.wall());
    return queued;
  }

  /** Ask the Hub for one object's body; it lands in the cache with a later 'synced'. */
  fetchObject(ref: SyncRef): void {
    this.sendPull(this.sync.fetch(ref, this.clocks.wall()));
  }

  cachedBody(kind: SyncKind, objectId: string): Record<string, unknown> | null {
    return this.sync.cachedBody(kind, objectId);
  }

  /** Queue an edit against the cached rev; a hire's edit carries its newest known epoch unless it sets none. Returns the edit id. */
  sendEdit(input: EditInput): string {
    const epoch = input.epoch === null ? undefined : (input.epoch ?? this.editEpoch(input.hireId));
    const fields = input.kind === 'hire' && !this.hireProducts() ? withoutProducts(input.fields) : input.fields;
    const frame = this.sync.buildEdit({ ...input, fields, epoch });
    this.queue(frame, { hireId: frame.hireId, epoch: frame.epoch });
    return frame.id;
  }

  /** Queue a job's one usage record under its epoch. False when the job is gone, fenced, or its usage is already queued. */
  sendUsage(jobId: string, usage: UsageInput): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: UsageRecordFrame = { type: 'usage_record', id: derivedUuid(`usage:${jobId}`), hireId: stamp.hireId, epoch: stamp.epoch, ...usage };
    return this.queue(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  /** Queue a card raised by a job's run, stamped with the job's epoch. False when fenced or gone. */
  sendCard(jobId: string, raise: Unstamped<CardRaiseFrame>): boolean {
    const needs = CARD_FEATURE[raise.kind];
    if (needs && !this.has(needs)) return false;
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: CardRaiseFrame = { type: 'card_raise', ...raise, hireId: stamp.hireId, epoch: stamp.epoch };
    return this.queueCard(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  /** Queue a run's note write, stamped with its job's epoch. False when fenced or gone. */
  sendNoteWrite(jobId: string, write: Unstamped<NoteWriteFrame>): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: NoteWriteFrame = { type: 'note_write', ...write, hireId: stamp.hireId, epoch: stamp.epoch };
    return this.queue(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  /** A move card for a hire with no home, raised from this machine at the hire's newest epoch. */
  sendMoveCard(hireId: string, payload: MovePayload): string | null {
    const epoch = this.fence.known(hireId);
    if (epoch === null) return null;
    const frame: CardRaiseFrame = { type: 'card_raise', id: this.newId(), hireId, epoch, kind: 'move', tainted: false, payload };
    return this.queueCard(frame, { hireId, epoch }) ? frame.id : null;
  }

  sendUnlink(machineId: string): boolean {
    return this.queue({ type: 'unlink', id: this.newId(), machineId }, {});
  }

  /** An owner/ note written by the owner's own action on this machine, not by a run. */
  sendOwnerNote(hireId: string, notePath: string, rev: number, content: string): boolean {
    const epoch = this.fence.known(hireId);
    if (epoch === null || !notePath.startsWith('owner/')) return false;
    const frame: NoteWriteFrame = { type: 'note_write', id: this.newId(), hireId, epoch, scope: 'owner', path: notePath, rev, content, deleted: false };
    return this.queue(frame, { hireId, epoch });
  }

  /** A routine's job was queued: the Hub moves the routine's lastFired to dueAt and lastRun to startedAt. */
  sendRoutineFired(jobId: string, routineId: string, dueAt: number, startedAt: number): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: RoutineFiredFrame = { type: 'routine_fired', id: derivedUuid(`routine-fired:${jobId}`), hireId: stamp.hireId, epoch: stamp.epoch, routineId, dueAt, startedAt };
    return this.queue(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  private editEpoch(hireId: string | undefined): number | undefined {
    if (hireId === undefined) return undefined;
    return this.fence.known(hireId) ?? undefined;
  }

  knownEpoch(hireId: string): number | null {
    return this.fence.known(hireId);
  }

  /** Queue a run's send through the outbox, stamped with its job's epoch. False when fenced or gone. */
  sendMessage(jobId: string, send: Unstamped<SendFrame>): boolean {
    if (send.toHireId !== undefined && !this.hireSend()) return false;
    if (send.ask && !this.has('people')) return false;
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return false;
    const frame: SendFrame = { type: 'send', ...send, text: cutText(send.text), hireId: stamp.hireId, epoch: stamp.epoch };
    return this.queue(frame, { hireId: stamp.hireId, epoch: stamp.epoch, jobId });
  }

  /** The Hub's answer to a queued send; `pending` at once when the connection is down, or after `waitMs`. */
  sendAnswer(id: string, waitMs = SEND_ANSWER_WAIT_MS): Promise<HubAnswer> {
    if (this.phase !== 'open' || this.answerWaiters.has(id)) return Promise.resolve({ state: 'pending' });
    return new Promise((resolve) => {
      const settle = (answer: HubAnswer) => {
        this.timers.clearTimeout(timer);
        this.answerWaiters.delete(id);
        resolve(answer);
      };
      const timer = this.timers.setTimeout(() => settle({ state: 'pending' }), waitMs);
      this.answerWaiters.set(id, settle);
    });
  }

  /** Queue one file as one item, chunked as it is sent; resolves with the Hub's answer, or `pending` after `waitMs`. */
  sendFile(jobId: string, file: FileInput, waitMs = FILE_ANSWER_WAIT_MS): Promise<HubAnswer> {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp) return Promise.resolve({ state: 'not-queued' });
    const { bytes, ...head } = file;
    const frame: FileFrame & { index: 0 } = { type: 'file', ...head, hireId: stamp.hireId, epoch: stamp.epoch, index: 0, final: false, data: '' };
    return new Promise((resolve) => {
      const settle = (answer: HubAnswer) => {
        this.timers.clearTimeout(timer);
        this.answerWaiters.delete(file.id);
        resolve(answer);
      };
      const timer = this.timers.setTimeout(() => settle({ state: 'pending' }), waitMs);
      this.answerWaiters.set(file.id, settle);
      if (!this.outbox.enqueueFile(frame, bytes, { hireId: stamp.hireId, epoch: stamp.epoch, jobId })) return settle({ state: 'not-queued' });
      if (this.phase === 'open') this.outbox.sendNow(frame.id, this.sender, this.clocks.wall());
    });
  }

  private tokenKind(access: GithubAccess, extra: TokenKindExtra): { logs: true } | { buildId: string } | Record<string, never> {
    if (extra.logs) return { logs: true };
    if (extra.buildId && access === 'write' && this.has('build')) return { buildId: extra.buildId };
    return {};
  }

  /**
   * Ask for a read token for a job's requester; the answer arrives as a `token` or `refused` event with this id.
   * Sent only on an open connection and never queued: nobody is waiting for a token minted after a reconnect.
   */
  sendTokenRequest(jobId: string, id: string, requestedBy: string, repos: string[], access: GithubAccess = 'read', tainted = true, extra: TokenKindExtra = {}): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp || this.phase !== 'open') return false;
    if (extra.logs && !this.has('check-logs')) return false;
    const kind = this.tokenKind(access, extra);
    const frame: TokenRequestFrame = {
      type: 'token_request', id, hireId: stamp.hireId, epoch: stamp.epoch, requestedBy, repos,
      ...(access === 'write' && !extra.logs ? { access } : {}), ...(this.features.includes('token-taint') ? { tainted } : {}), ...kind,
    };
    this.send(frame);
    return true;
  }

  /** A read token for machine-side work, stamped with the hire's epoch rather than a job's. Live only. */
  sendHireTokenRequest(hireId: string, epoch: number, id: string, requestedBy: string, repos: string[]): boolean {
    const known = this.fence.known(hireId);
    if (this.phase !== 'open' || (known !== null && epoch < known)) return false;
    this.send({ type: 'token_request', id, hireId, epoch, requestedBy, repos, ...(this.features.includes('token-taint') ? { tainted: false } : {}) });
    return true;
  }

  /** Ask for the hire owner's own token for a job's run. Live only, and only once the Hub offers `owner-token`. */
  sendOwnerTokenRequest(jobId: string, id: string, requestedBy: string, tainted: boolean, buildId?: string): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp || this.phase !== 'open' || !this.has('owner-token')) return false;
    this.send({ type: 'token_request', id, hireId: stamp.hireId, epoch: stamp.epoch, requestedBy, scope: 'owner', tainted, ...(buildId ? { buildId } : {}) });
    return true;
  }

  /** The owner's token for machine-side work, stamped with the hire's epoch rather than a job's. */
  sendHireOwnerTokenRequest(hireId: string, epoch: number, id: string, requestedBy: string): boolean {
    const known = this.fence.known(hireId);
    if (this.phase !== 'open' || !this.has('owner-token') || (known !== null && epoch < known)) return false;
    this.send({ type: 'token_request', id, hireId, epoch, requestedBy, scope: 'owner', tainted: false });
    return true;
  }

  /** An owner's edit of a live setting; the answer comes back as an `edit-result` event with this id. Live only. */
  sendSettingEdit(scope: string, key: string, value: SettingValue | null, id: string = randomUUID()): string | null {
    if (this.phase !== 'open' || !this.has('live-settings')) return null;
    const frame: SettingEditFrame = { type: 'setting_edit', id, scope, key, value };
    this.send(frame);
    return id;
  }

  /** Ask which repos a job's hire may list; answered as a `repos-page` or `refused` event with this id. Live only. */
  sendReposRead(jobId: string, id: string, requestedBy: string): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp || this.phase !== 'open' || !this.has('repo-list')) return false;
    const frame: ReposReadFrame = { type: 'repos_read', id, hireId: stamp.hireId, epoch: stamp.epoch, requestedBy };
    this.send(frame);
    return true;
  }

  /** The hire and epoch a board_request goes under, or null when it may not go. */
  private boardStamp(who: BoardAsker): { hireId: string; epoch: number } | null {
    if ('jobId' in who) return this.fence.stampFor(who.jobId);
    const known = this.fence.known(who.hireId);
    return known !== null && who.epoch < known ? null : who;
  }

  /** A board read or write done by the Hub, live only and only with `boards`; answered by board_page or refused. */
  requestBoard(who: BoardAsker, requestedBy: string, tainted: boolean, request: BoardRequestKeys, waitMs = BOARD_WAIT_MS): Promise<BoardAnswer> {
    const stamp = this.boardStamp(who);
    if (!stamp || this.phase !== 'open' || !this.has('boards')) return Promise.resolve({ state: 'unavailable' });
    const id = this.newId();
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => settle({ state: 'no-answer' }), waitMs);
      const settle = (answer: BoardAnswer) => {
        this.boardWaiters.delete(id);
        this.timers.clearTimeout(timer);
        resolve(answer);
      };
      this.boardWaiters.set(id, settle);
      const frame: BoardRequestFrame = { type: 'board_request', id, hireId: stamp.hireId, epoch: stamp.epoch, requestedBy, tainted, ...request };
      try {
        this.send(frame);
      } catch (err) {
        log.warn('[Crew] refused to send a board_request frame', err);
        settle({ state: 'unavailable' });
      }
    });
  }

  /** The typing indicator in a message job's conversation: live only, never queued, never answered. */
  sendTyping(jobId: string): boolean {
    const stamp = this.fence.stampFor(jobId);
    if (!stamp || this.phase !== 'open') return false;
    const frame: TypingFrame = { type: 'typing', hireId: stamp.hireId, epoch: stamp.epoch, inboundId: jobId };
    this.send(frame);
    return true;
  }

  /** A download URL for a crew-artifacts blob; live only, answered as an `artifact` or `refused` event with this id. */
  sendArtifactRequest(id: string, name: string): boolean {
    if (this.phase !== 'open') return false;
    const frame: ArtifactRequestFrame = { type: 'artifact_request', id, name };
    this.send(frame);
    return true;
  }

  /** A hire's usage since `since`, asked live. Null when offline, refused, closed or unanswered in time. */
  usageRead(hireId: string, epoch: number, since: number, timeoutMs = USAGE_READ_TIMEOUT_MS): Promise<UsageFrame | null> {
    if (this.phase !== 'open') return Promise.resolve(null);
    const id = this.newId();
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => settle(null), timeoutMs);
      const settle = (frame: UsageFrame | null) => {
        this.usageWaiters.delete(id);
        this.timers.clearTimeout(timer);
        resolve(frame);
      };
      this.usageWaiters.set(id, settle);
      const frame: UsageReadFrame = { type: 'usage_read', id, hireId, epoch, since };
      this.send(frame);
    });
  }

  /** One page of a product's knowledge for a hire, live only and only with `knowledge`. Null when unsent, refused, closed or unanswered. */
  knowledgeRead(hireId: string, epoch: number, product: string, after?: string, timeoutMs = KNOWLEDGE_READ_TIMEOUT_MS): Promise<KnowledgePageFrame | null> {
    if (this.phase !== 'open' || !this.has('knowledge')) return Promise.resolve(null);
    const id = this.newId();
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => settle(null), timeoutMs);
      const settle = (frame: KnowledgePageFrame | null) => {
        this.knowledgeWaiters.delete(id);
        this.timers.clearTimeout(timer);
        resolve(frame);
      };
      this.knowledgeWaiters.set(id, settle);
      const frame: KnowledgeReadFrame = { type: 'knowledge_read', id, hireId, epoch, product, ...(after === undefined ? {} : { after }) };
      try {
        this.send(frame);
      } catch {
        settle(null);
      }
    });
  }

  /** Chat frames go only to a Hub whose challenge advertised `chat`: an older one counts them as bad frames and closes. */
  chatReady(): boolean {
    return this.phase === 'open' && this.has('chat');
  }

  /** Live only, never through the outbox: the caller holds the id and resends it, and the Hub dedups on it. */
  private sendLive(frame: ChatReadFrame | ChatSendFrame | CardAnswerFrame, waitMs: number): Promise<LiveAnswer | { state: 'page'; frame: ChatPageFrame }> {
    if (!this.chatReady() || this.chatWaiters.has(frame.id)) return Promise.resolve({ state: 'unavailable' });
    if (this.idHeld(frame.id)) {
      log.info(`[Crew] ${frame.type} ${frame.id} not sent: the id is held by another frame`);
      return Promise.resolve({ state: 'refused', reason: 'id-in-use' });
    }
    return new Promise((resolve) => {
      const settle: ChatWaiter['settle'] = (answer) => {
        this.timers.clearTimeout(timer);
        this.chatWaiters.delete(frame.id);
        if (answer.state !== 'ack' && answer.state !== 'page') log.info(`[Crew] ${frame.type} ${frame.id} ended ${chatOutcome(answer)}`);
        resolve(answer);
      };
      const timer = this.timers.setTimeout(() => settle({ state: 'no-answer' }), waitMs);
      this.chatWaiters.set(frame.id, { read: frame.type === 'chat_read', settle });
      try {
        this.send(frame);
      } catch (err) {
        log.warn(`[Crew] refused to send a ${frame.type} frame`, err);
        settle({ state: 'refused', reason: 'malformed' });
      }
    });
  }

  private waitsFor(id: string): boolean {
    return this.answerWaiters.has(id) || this.usageWaiters.has(id) || this.knowledgeWaiters.has(id) || this.peopleWaiters.has(id) || this.boardWaiters.has(id);
  }

  private idHeld(id: string): boolean {
    return this.waitsFor(id) || this.outbox.frameOf(id) !== null;
  }

  /** The org directory as last read whole; null before the first read, or from a Hub without `directory`. */
  directory(): DirectoryPerson[] | null {
    return this.people;
  }

  private peoplePage(after: string | undefined, waitMs: number): Promise<PeoplePageFrame | null> {
    const id = this.newId();
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => settle(null), waitMs);
      const settle = (frame: PeoplePageFrame | null) => {
        this.peopleWaiters.delete(id);
        this.timers.clearTimeout(timer);
        resolve(frame);
      };
      this.peopleWaiters.set(id, settle);
      const frame: PeopleReadFrame = { type: 'people_read', id, ...(after === undefined ? {} : { after }) };
      try {
        this.send(frame);
      } catch {
        settle(null);
      }
    });
  }

  /** Read the whole directory a page at a time; a partial read keeps the last whole one. Live only. */
  async readDirectory(waitMs = PEOPLE_ANSWER_WAIT_MS): Promise<DirectoryPerson[] | null> {
    if (this.phase !== 'open' || !this.has('directory')) return null;
    const people: DirectoryPerson[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PEOPLE_PAGES; page += 1) {
      const frame = await this.peoplePage(after, waitMs);
      if (!frame) return null;
      people.push(...frame.people);
      if (!frame.more || frame.people.length === 0) {
        this.people = people;
        this.emit('directory', people);
        return people;
      }
      after = frame.people.at(-1)?.id;
    }
    log.warn(`[Crew] the directory ran past ${MAX_PEOPLE_PAGES} pages; keeping the last whole read`);
    return null;
  }

  /** Send an owner's directory edit; the answer is an `edit-result` event with the returned id. Null when not sent. */
  sendPersonWrite(personId: string | null, fields: PersonFields): string | null {
    if (this.phase !== 'open' || !this.has('directory')) return null;
    const frame: PersonWriteFrame = { type: 'person_write', id: this.newId(), ...(personId === null ? {} : { personId }), fields };
    this.send(frame);
    return frame.id;
  }

  /** One page of the owner's conversation with a hire, the newest unless `before` names the oldest message held. */
  async chatRead(hireId: string, before?: string, waitMs = CHAT_ANSWER_WAIT_MS): Promise<ChatReadAnswer> {
    const frame: ChatReadFrame = { type: 'chat_read', id: this.newId(), hireId, ...(before === undefined ? {} : { before }) };
    const answer = await this.sendLive(frame, waitMs);
    return answer.state === 'ack' ? { state: 'no-answer' } : answer;
  }

  async chatSend(id: string, hireId: string, text: string, waitMs = CHAT_ANSWER_WAIT_MS): Promise<LiveAnswer> {
    const answer = await this.sendLive({ type: 'chat_send', id, hireId, text: cutText(text) }, waitMs);
    return answer.state === 'page' ? { state: 'no-answer' } : answer;
  }

  async cardAnswer(answer: Omit<CardAnswerFrame, 'type'>, waitMs = CHAT_ANSWER_WAIT_MS): Promise<LiveAnswer> {
    const result = await this.sendLive({ type: 'card_answer', ...answer }, waitMs);
    return result.state === 'page' ? { state: 'no-answer' } : result;
  }

  /** Ship a local audit entry; one about a hire carries its newest known epoch. */
  sendAudit(event: string, detail: Record<string, unknown>, hireId?: string): string {
    const frame: AuditFrame = { type: 'audit', id: this.newId(), event, at: this.clocks.wall(), detail };
    const epoch = hireId === undefined ? null : this.fence.known(hireId);
    if (hireId !== undefined) frame.hireId = hireId;
    if (epoch !== null) frame.epoch = epoch;
    this.queue(frame, { hireId, epoch: epoch ?? undefined });
    return frame.id;
  }

  private sweep(): void {
    for (const hireId of this.lease.sweep()) {
      this.deps.interruptRun(hireId);
      this.fence.requeueRunning(hireId);
      this.emit('lapsed', hireId);
    }
  }

  /** No renew for the Hub's offline window: the connection is gone even if TCP has not said so. */
  private dropDeadSocket(): void {
    log.warn('[Crew] no renew from the Hub; dropping the connection');
    this.socket?.terminate();
    this.onClose(1006);
  }

  private onClose(code: number): void {
    this.socket = null;
    this.clearTimers();
    this.connectionClosed();
    if (this.stopped) return;

    const fromFrame = this.errorReason !== null && isErrorReason(this.errorReason) ? (this.errorReason as ErrorReason) : null;
    const reason = fromFrame ?? CLOSE_CODES[code] ?? null;
    switch (reason) {
      case 'protocol-version':
        return this.stopReconnecting('update-required');
      case 'bad-auth':
        return this.stopReconnecting('link-again');
      case 'replaced':
        log.warn('[Crew] another connection replaced this one');
        return this.stopReconnecting('replaced');
      case 'unlinked':
        this.unlinked();
        return;
      case 'pending':
        return this.scheduleReconnect('pending');
      default:
        return this.scheduleReconnect('unavailable');
    }
  }

  /** Another connection holds the hires now, or none does: nothing here may keep running. */
  private releaseLeases(): void {
    for (const hireId of this.lease.revokeAll()) {
      this.deps.interruptRun(hireId);
      this.fence.requeueRunning(hireId);
    }
  }

  private unlinked(): void {
    this.releaseLeases();
    const db = this.deps.db;
    const hires = db.prepare(`SELECT DISTINCT hire_id FROM crew_job WHERE state IN ('queued', 'running', 'parked')`).all() as {
      hire_id: string;
    }[];
    for (const { hire_id } of hires) this.deps.interruptRun(hire_id);
    db.transaction(() => {
      db.prepare(`UPDATE crew_job SET state = 'dropped', updated_at = CURRENT_TIMESTAMP WHERE state IN ('queued', 'running', 'parked')`).run();
      this.outbox.dropAll();
      // Taint marks and cut-offs outlive the link: run history does, and a relink brings the same hires back.
      for (const table of ['crew_hire_cache', 'crew_role_cache', 'crew_skill_cache', 'crew_routine_cache', 'crew_note', 'crew_sync_state', 'crew_thread', 'crew_card', 'crew_card_log']) {
        db.prepare(`DELETE FROM ${table}`).run();
      }
      writeAudit(db, null, 'unlinked', {});
    })();
    this.sync.forget();
    this.people = null;
    this.deps.forgetMachineId();
    this.stopReconnecting('unlinked');
  }

  private stopReconnecting(status: HubStatus): void {
    this.releaseLeases();
    this.stopped = true;
    this.clearTimers();
    this.timers.clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    this.setStatus(status);
  }

  /** 1 s doubling to the cap (30 s, or 3 s while the link is pending), up to 20% jitter below that, reset by welcome. */
  backoffMs(attempt: number, cap = BACKOFF_CAP_MS): number {
    const base = Math.min(BACKOFF_FIRST_MS * 2 ** attempt, cap);
    return base - base * 0.2 * this.random();
  }

  private scheduleReconnect(status: HubStatus): void {
    this.setStatus(status);
    const delay = this.backoffMs(this.attempt, status === 'pending' ? BACKOFF_PENDING_CAP_MS : BACKOFF_CAP_MS);
    this.attempt += 1;
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) this.timers.clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer !== null) this.timers.clearInterval(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }
}

