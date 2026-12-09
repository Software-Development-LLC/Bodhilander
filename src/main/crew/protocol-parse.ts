/**
 * Strict parsing of Hub frames. A frame is refused, never coerced: a missing
 * or mistyped field drops the whole frame rather than defaulting it.
 */
import {
  BOARD_ITEM_TYPES,
  BOARD_OPS,
  CARD_DECISIONS,
  CHAT_FROM,
  CHAT_VIA,
  EDIT_RESULTS,
  ERROR_REASONS,
  HUB_FRAME_TYPES,
  MACHINE_FRAME_TYPES,
  MAX_FRAME_BYTES,
  MAX_TEXT,
  NEEDS_YOU_CHOICES,
  PERMISSION_CHOICES,
  REFUSED_REASONS,
  SYNC_KINDS,
  parseMachineFrame,
  type HubFrame,
  type HubFrameType,
  type MachineFrame,
  type Lease,
  ROLE_GITHUB_ACCESS,
  type RoleGithubAccess,
} from './protocol';

/** A machine frame before the outbox stamps it with its hire and epoch. */
export type Unstamped<F> = Omit<F, 'type' | 'hireId' | 'epoch'>;

export const roleLevel = (v: unknown): RoleGithubAccess => ((ROLE_GITHUB_ACCESS as readonly unknown[]).includes(v) ? (v as RoleGithubAccess) : 'read');

/** The Hub's own deploy payload rules, so a card raised here is one the Hub takes. */
export const isWorkflowFile = (v: unknown): v is string => typeof v === 'string' && /^\w[\w.-]{0,99}\.ya?ml$/.test(v);
export const isDeployRef = (v: unknown): v is string => typeof v === 'string' && /^(?!refs\/|crew\/)\w[\w./-]{0,199}$/.test(v);

export type ParseResult =
  | { ok: true; frame: HubFrame }
  | { ok: false; problem: 'not-json' | 'too-large' | 'unknown-type' | 'bad-shape'; type?: string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4.test(value);
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isEpoch = (v: unknown): v is number => isInt(v) && v >= 0;

type Obj = Record<string, unknown>;

function checkLeases(v: unknown): v is Lease[] {
  return Array.isArray(v) && v.every((l) => typeof l === 'object' && l !== null && isUuidV4((l as Obj).hireId) && isEpoch((l as Obj).epoch));
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function isSyncObject(v: unknown): boolean {
  return (
    isObj(v) &&
    (SYNC_KINDS as readonly string[]).includes(v.kind as string) &&
    isNonEmpty(v.objectId) &&
    isEpoch(v.rev) &&
    isEpoch(v.seq) &&
    isNonEmpty(v.hash) &&
    typeof v.deleted === 'boolean' &&
    (v.body === undefined || isObj(v.body))
  );
}

const isIn = (set: readonly string[]) => (v: unknown): boolean => typeof v === 'string' && set.includes(v);
const isTextUpTo = (v: unknown, max: number): boolean => isStr(v) && v.length <= max;

function isChatMessage(v: unknown): boolean {
  return (
    isObj(v) &&
    isUuidV4(v.id) &&
    isIn(CHAT_FROM)(v.from) &&
    isTextUpTo(v.text, MAX_TEXT) &&
    isEpoch(v.at) &&
    (v.via === undefined || (v.from === 'owner' && isIn(CHAT_VIA)(v.via)))
  );
}

function isChatCardButton(v: unknown): boolean {
  return isObj(v) && isNonEmpty(v.title) && isIn(CARD_DECISIONS)(v.decision) && (v.choice === undefined || isIn(NEEDS_YOU_CHOICES)(v.choice));
}

/** A closed card offers no buttons; a card that does is refused rather than shown answerable. */
function isChatCard(v: unknown): boolean {
  return (
    isObj(v) &&
    isUuidV4(v.cardId) &&
    isNonEmpty(v.kind) &&
    typeof v.open === 'boolean' &&
    Array.isArray(v.lines) &&
    v.lines.every((l) => isTextUpTo(l, MAX_TEXT)) &&
    isTextUpTo(v.status, MAX_TEXT) &&
    typeof v.tainted === 'boolean' &&
    Array.isArray(v.buttons) &&
    v.buttons.every(isChatCardButton) &&
    (v.open || v.buttons.length === 0) &&
    isEpoch(v.raisedAt)
  );
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isNullOr = (check: (v: unknown) => boolean) => (v: unknown): boolean => v === null || check(v);

function isWorkingHours(v: unknown): boolean {
  return (
    isObj(v) &&
    Array.isArray(v.days) &&
    v.days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6) &&
    isStr(v.start) && HH_MM.test(v.start) &&
    isStr(v.end) && HH_MM.test(v.end)
  );
}

export function isDirectoryPerson(v: unknown): boolean {
  return (
    isObj(v) &&
    isUuidV4(v.id) &&
    isNonEmpty(v.name) &&
    isNullOr(isNonEmpty)(v.upn) &&
    isNullOr(isNonEmpty)(v.githubLogin) &&
    Array.isArray(v.aliases) && v.aliases.every(isNonEmpty) &&
    isStr(v.title) &&
    isStr(v.about) &&
    isStr(v.responsibilities) &&
    isNullOr(isWorkingHours)(v.workingHours) &&
    isNullOr(isStr)(v.timezone) &&
    isNullOr(isUuidV4)(v.managerId)
  );
}

const isBoardNumber = (v: unknown): v is number => isInt(v) && v > 0;
const isOption = (v: unknown): boolean => isObj(v) && isNonEmpty(v.id) && isStr(v.name);
const isIsoTime = (v: unknown): boolean => isStr(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
const isFieldValue = (v: unknown): boolean => v === null || isStr(v) || (typeof v === 'number' && Number.isFinite(v));

/** A draft, a redacted item or any type outside BOARD_ITEM_TYPES fails the whole page. */
export function isBoardItem(v: unknown): boolean {
  return (
    isObj(v) &&
    isNonEmpty(v.id) &&
    isIn(BOARD_ITEM_TYPES)(v.type) &&
    isStr(v.repo) && /^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/i.test(v.repo) &&
    isInt(v.number) && v.number > 0 &&
    isStr(v.title) &&
    isStr(v.state) &&
    isStr(v.url) &&
    isIsoTime(v.createdAt) &&
    isObj(v.fields) && Object.values(v.fields).every(isFieldValue)
  );
}

function isBoardField(v: unknown): boolean {
  return (
    isObj(v) && isNonEmpty(v.id) && isStr(v.name) && isStr(v.type) &&
    (v.options === undefined || (Array.isArray(v.options) && v.options.every(isOption))) &&
    (v.iterations === undefined || (Array.isArray(v.iterations) && v.iterations.every(isOption)))
  );
}

const isBoardProject = (v: unknown): boolean =>
  isObj(v) && isNonEmpty(v.id) && isBoardNumber(v.number) && isStr(v.title) && isStr(v.url) && isStr(v.shortDescription) && typeof v.closed === 'boolean';

/** Exactly the answer its op asks for. */
function isBoardAnswer(f: Obj): boolean {
  const present = ['project', 'fields', 'items', 'item', 'issueFields'].filter((k) => f[k] !== undefined);
  if (present.length !== 1) return false;
  const want = { view: 'project', 'field-list': 'fields', 'item-list': 'items', 'item-add': 'item', 'item-edit': 'item', 'issue-field-set': 'issueFields' }[f.op as string];
  if (want === 'issueFields') return f.board === undefined && isObj(f.issueFields) && Object.values(f.issueFields).every(isFieldValue);
  if (!isBoardNumber(f.board)) return false;
  if (present[0] !== want) return false;
  if (f.project !== undefined && !isBoardProject(f.project)) return false;
  if (f.fields !== undefined && !(Array.isArray(f.fields) && f.fields.every(isBoardField))) return false;
  if (f.items !== undefined && !(Array.isArray(f.items) && f.items.every(isBoardItem))) return false;
  return f.item === undefined || isBoardItem(f.item);
}

const isHttpsUrl = (v: unknown): boolean => {
  if (!isNonEmpty(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
};

export const isSettingValue = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || isStr(v) || (Array.isArray(v) && v.every(isStr));

const isSettingEntry = (v: unknown): boolean =>
  isObj(v) && isNonEmpty(v.scope) && isNonEmpty(v.key) && isSettingValue(v.value) && isSettingValue(v.defaultValue) &&
  (v.updatedBy === null || isStr(v.updatedBy)) && (v.updatedAt === null || isEpoch(v.updatedAt));

const SHAPES: Partial<Record<HubFrameType, (f: Obj) => boolean>> = {
  challenge: (f) => isInt(f.version) && isNonEmpty(f.nonce) && isEpoch(f.hubTime),
  welcome: (f) => isUuidV4(f.machineId) && isEpoch(f.hubTime) && isStr(f.ownerName) && isStr(f.ownerUpn),
  deliver: (f) =>
    isUuidV4(f.id) &&
    isUuidV4(f.hireId) &&
    isEpoch(f.epoch) &&
    (f.scope === 'owner' || f.scope === 'circle') &&
    isUuidV4(f.requestedBy) &&
    isStr(f.text) &&
    f.text.length <= MAX_TEXT &&
    isStr(f.from) &&
    (f.fromHireId === undefined || isUuidV4(f.fromHireId)) &&
    (f.tainted === undefined || typeof f.tainted === 'boolean') &&
    (f.askId === undefined || isUuidV4(f.askId)),
  ack: (f) => isNonEmpty(f.id),
  renew: (f) => isInt(f.seq) && isEpoch(f.hubTime) && checkLeases(f.leases),
  refused: (f) => isNonEmpty(f.id) && isNonEmpty(f.reason) && (f.why === undefined || (isStr(f.why) && f.why.length <= MAX_TEXT)),
  lease_revoke: (f) => isUuidV4(f.hireId) && isNonEmpty(f.mode),
  error: (f) => isNonEmpty(f.reason),
  change: (f) => isEpoch(f.seq),
  sync_page: (f) =>
    isUuidV4(f.id) && Array.isArray(f.changes) && f.changes.every(isSyncObject) && isEpoch(f.next) && typeof f.more === 'boolean',
  edit_result: (f) =>
    isUuidV4(f.id) &&
    (EDIT_RESULTS as readonly string[]).includes(f.result as string) &&
    (f.objectId === undefined || isNonEmpty(f.objectId)) &&
    (f.rev === undefined || isEpoch(f.rev)) &&
    (f.why === undefined || isStr(f.why)) &&
    (f.current === undefined || isSyncObject(f.current)),
  artifact: (f) => isUuidV4(f.id) && isNonEmpty(f.name) && isNonEmpty(f.url) && isEpoch(f.expiresAt),
  card_decision: (f) =>
    isUuidV4(f.id) && isUuidV4(f.hireId) && isEpoch(f.epoch) && isUuidV4(f.raiseId) && (f.decision === 'approved' || f.decision === 'denied') && isNonEmpty(f.decidedBy) &&
    (f.choice === undefined || ([...NEEDS_YOU_CHOICES, ...PERMISSION_CHOICES] as readonly unknown[]).includes(f.choice)) &&
    (f.text === undefined || (isStr(f.text) && f.text.length <= MAX_TEXT)),
  token: (f) =>
    isUuidV4(f.id) && isNonEmpty(f.token) && isEpoch(f.expiresAt) && Array.isArray(f.repos) && f.repos.every(isNonEmpty) &&
    (f.scope === undefined || f.scope === 'owner') && (f.login === undefined || isNonEmpty(f.login)),
  usage: (f) =>
    isUuidV4(f.id) &&
    isUuidV4(f.hireId) &&
    isEpoch(f.since) &&
    isEpoch(f.inputTokens) &&
    isEpoch(f.outputTokens) &&
    isEpoch(f.cacheCreationTokens) &&
    isEpoch(f.records),
  chat_page: (f) =>
    isUuidV4(f.id) && isUuidV4(f.hireId) && Array.isArray(f.messages) && f.messages.every(isChatMessage) && Array.isArray(f.cards) && f.cards.every(isChatCard) && typeof f.more === 'boolean',
  chat_message: (f) => isUuidV4(f.hireId) && isChatMessage(f.message),
  chat_card: (f) => isUuidV4(f.hireId) && isChatCard(f.card),
  repos_page: (f) => isUuidV4(f.id) && isUuidV4(f.hireId) && Array.isArray(f.repos) && f.repos.every(isNonEmpty),
  knowledge_page: (f) =>
    isUuidV4(f.id) && isUuidV4(f.hireId) && isNonEmpty(f.product) && isNonEmpty(f.ref) && typeof f.more === 'boolean' &&
    Array.isArray(f.files) && f.files.every((x) => isObj(x) && isNonEmpty(x.path) && typeof x.text === 'string' && typeof x.truncated === 'boolean'),
  people_page: (f) => isUuidV4(f.id) && Array.isArray(f.people) && f.people.every(isDirectoryPerson) && typeof f.more === 'boolean',
  board_page: (f) =>
    isUuidV4(f.id) && isUuidV4(f.hireId) && isIn(BOARD_OPS)(f.op) && isBoardAnswer(f) &&
    (f.more === undefined || typeof f.more === 'boolean') &&
    (f.cursor === undefined || isNonEmpty(f.cursor)) &&
    (f.withheld === undefined || isEpoch(f.withheld)) &&
    (f.outside === undefined || typeof f.outside === 'boolean'),
  github_auth: (f) =>
    (f.authorizedAt === null || isEpoch(f.authorizedAt)) && (f.lostAt === null || isEpoch(f.lostAt)) && (f.login === null || isNonEmpty(f.login)) && isHttpsUrl(f.authorizeUrl),
  github_trust: (f) => Array.isArray(f.cleanRepos) && f.cleanRepos.every(isNonEmpty) && isEpoch(f.at),
  settings: (f) => Array.isArray(f.entries) && f.entries.every(isSettingEntry) && isEpoch(f.at),
};

/**
 * `refused.reason`, `error.reason` and `lease_revoke.mode` outside their sets
 * still parse: the caller has a rule for an unknown value, and dropping the
 * frame would lose the id it needs to apply it.
 */
export function parseHubFrame(raw: string): ParseResult {
  if (Buffer.byteLength(raw, 'utf8') > MAX_FRAME_BYTES) return { ok: false, problem: 'too-large' };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, problem: 'not-json' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, problem: 'bad-shape' };
  const f = data as Obj;
  const type = f.type;
  if (!isStr(type) || !(HUB_FRAME_TYPES as readonly string[]).includes(type)) {
    return { ok: false, problem: 'unknown-type', type: isStr(type) ? type : undefined };
  }
  const known = type as HubFrameType;
  const shape = SHAPES[known];
  if (!shape?.(f)) return { ok: false, problem: 'bad-shape', type };
  return { ok: true, frame: f as unknown as HubFrame };
}

export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

export const isRefusedReason = (r: string): boolean => (REFUSED_REASONS as readonly string[]).includes(r);
export const isErrorReason = (r: string): boolean => (ERROR_REASONS as readonly string[]).includes(r);

/** The runtime half of the send guard; the union type is the compile-time half. */
export function assertSendable(frame: MachineFrame): string {
  if (!(MACHINE_FRAME_TYPES as readonly string[]).includes((frame as { type: string }).type)) {
    throw new Error(`refusing to send a frame of type ${(frame as { type: string }).type}`);
  }
  const text = JSON.stringify(frame);
  if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
    throw new Error(`refusing to send a ${frame.type} frame over MAX_FRAME_BYTES`);
  }
  if (!parseMachineFrame(text).ok) throw new Error(`refusing to send a ${frame.type} frame the Hub would refuse malformed`);
  return text;
}


const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Sendable text: no NUL, no lone surrogate, cut to `max` with the notice inside the limit. */
export function cutText(raw: string, max = MAX_TEXT): string {
  const text = raw.replace(/\0/g, '').replace(LONE_SURROGATE, '\uFFFD');
  if (text.length <= max) return text;
  const notice = `\n… (cut at ${max.toLocaleString('en-US')} characters)`;
  let end = max - notice.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) + notice;
}
