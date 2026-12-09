// Copied verbatim from bodhi-service-crew src/protocol.ts at e523b5f18c542d680b1e7b2302b227513a2c24b4.
// The machine protocol between the Crew Hub and Bodhilander, which keeps a verbatim copy at
// src/main/crew/protocol.ts. Frame changes are additive, new keys only, and never bump
// PROTOCOL_VERSION: both sides compare it exactly, so a bump disconnects every older Bodhilander.
// Times (*At, hubTime) are epoch ms; every id on the wire is a lowercase UUIDv4; MAX_TEXT counts
// UTF-16 code units, as JavaScript's `length` does.

export const PROTOCOL_VERSION = 2;

export const MAX_TEXT = 28_000;
export const MAX_FRAME_BYTES = 262_144;
export const FILE_CHUNK_BYTES = 98_304;
export const FILE_MAX_BYTES = 26_214_400;
export const HEARTBEAT_MS = 30_000;
export const OFFLINE_AFTER_MS = 90_000;
export const LEASE_MS = 300_000;
export const AUTH_TIMEOUT_MS = 10_000;
export const LINK_SKEW_MS = 300_000;
export const MAX_NAME = 64;
export const MAX_SKILL_BYTES = 1_048_576;
// A hire's explicit repo list, and the repos one token_request may name.
export const MAX_HIRE_REPOS = 500;
export const MAX_TOKEN_REPOS = 50;
// A hire's job description, written by its owner, in UTF-16 code units as MAX_TEXT counts.
export const MAX_JOB_DESCRIPTION = 8000;
// A hire's title, written by its owner, in UTF-16 code units.
export const MAX_TITLE = 100;
// A hire's role text, written by its owner, in UTF-16 code units.
export const MAX_ROLE_TEXT = 32000;
// How long a machine waits for a repos_read answer: longer than the Hub's own listing may take.
export const REPO_LIST_WAIT_MS = 90_000;
// The most hires in one lead chain, top lead to deepest report inclusive.
export const MAX_LEAD_CHAIN = 3;
// The product id that means every org repo the owner can read. It stands alone.
export const ALL_PRODUCTS = 'all';
// The org directory's text caps, in UTF-16 code units, and the most people one people_page carries.
export const MAX_PERSON_TITLE = 100;
export const MAX_PERSON_TEXT = 2000;
export const MAX_PERSON_EMAIL = 254;
export const MAX_ALIASES = 10;
export const PEOPLE_PAGE = 50;

// ---- value sets ----------------------------------------------------------------------------------

export const MACHINE_FRAME_TYPES = [
  'auth',
  'ack',
  'heartbeat',
  'reply',
  'typing',
  'lease_revoked',
  'file',
  'send',
  'card_raise',
  'usage_record',
  'usage_read',
  'sync_pull',
  'edit',
  'note_write',
  'routine_fired',
  'token_request',
  'audit',
  'unlink',
  'artifact_request',
  'chat_read',
  'chat_send',
  'card_answer',
  'repos_read',
  'knowledge_read',
  'people_read',
  'person_write',
  'board_request',
  'setting_edit',
] as const;
export type MachineFrameType = (typeof MACHINE_FRAME_TYPES)[number];

export const HUB_FRAME_TYPES = [
  'challenge',
  'welcome',
  'deliver',
  'ack',
  'renew',
  'refused',
  'lease_revoke',
  'error',
  'change',
  'sync_page',
  'edit_result',
  'card_decision',
  'usage',
  'token',
  'artifact',
  'chat_page',
  'chat_message',
  'chat_card',
  'repos_page',
  'knowledge_page',
  'people_page',
  'board_page',
  'github_auth',
  'github_trust',
  'settings',
] as const;
export type HubFrameType = (typeof HUB_FRAME_TYPES)[number];

// Every refused.reason (design §4.1). Each is final: the machine drops the item.
export const REFUSED_REASONS = [
  'stale-epoch',
  'not-home',
  'unknown',
  'wrong-hire',
  'closed',
  'scope',
  'paused',
  'malformed',
  'rate-limited',
  'denied',
  'github-unlinked',
] as const;
export type RefusedReason = (typeof REFUSED_REASONS)[number];

// Every connection-level error.reason, sent just before the close (design §6.1 "Connecting").
export const ERROR_REASONS = ['protocol-version', 'bad-auth', 'pending', 'unlinked', 'auth-timeout', 'replaced'] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];

export const CLOSE_CODES: Record<ErrorReason, number> = {
  'protocol-version': 4426,
  'bad-auth': 4401,
  pending: 4403,
  unlinked: 4410,
  'auth-timeout': 4408,
  replaced: 4409,
};
// Closes that carry no error frame: an internal Hub failure, and ten bad frames in one connection.
export const CLOSE_INTERNAL = 1011;
export const CLOSE_TOO_MANY_BAD_FRAMES = 1008;
export const BAD_FRAME_LIMIT = 10;

// Every error a POST /link/codes answer can carry.
export const LINK_ERRORS = ['bad-request', 'bad-signature', 'clock-skew', 'replayed', 'already-linked'] as const;
export type LinkError = (typeof LINK_ERRORS)[number];

export const RUN_SCOPES = ['owner', 'circle'] as const;
export type RunScope = (typeof RUN_SCOPES)[number];

export const LEASE_MODES = ['drop', 'pause'] as const;
export type LeaseMode = (typeof LEASE_MODES)[number];

// The card kinds a machine may raise (design §7). `link`, `outbound` and `retry` are the Hub's own.
export const MACHINE_CARD_KINDS = ['permission', 'skill_change', 'note_patch', 'move', 'grant', 'needs_you', 'build', 'deploy'] as const;
export type MachineCardKind = (typeof MACHINE_CARD_KINDS)[number];

// A needs_you card's answers, carried back as card_decision.choice.
export const NEEDS_YOU_CHOICES = ['done', 'cant', 'reply'] as const;
export type NeedsYouChoice = (typeof NEEDS_YOU_CHOICES)[number];
// A permission card's answers, with `permission-choices`. Deny is a denied decision with no choice.
export const PERMISSION_CHOICES = ['once', 'chat', 'always', 'reply'] as const;
export type PermissionChoice = (typeof PERMISSION_CHOICES)[number];
export type CardChoice = NeedsYouChoice | PermissionChoice;
export const MAX_OPEN_NEEDS_YOU = 5;
export const MAX_GRANT_REPOS = 10;
// An ask stays answerable this long; a build card's write tokens are minted this long after its decision.
export const ASK_OPEN_MS = 7 * 86_400_000;
export const BUILD_TOKEN_WINDOW_MS = 86_400_000;
// The branches a deploy may dispatch on, besides the repo's default branch.
export const DEPLOY_REFS = ['development', 'production'] as const;

// Every tool a role.md or skill may name. Bodhilander's tools server lists exactly these.
export const CREW_TOOL_NAMES = [
  'send',
  'send_file',
  'web_fetch',
  'screenshot',
  'note_read',
  'note_write',
  'skill_propose',
  'routines',
  'start_build',
  'request_repos',
  'ask_person',
  'message_person',
  'read_check_log',
  'raise_needs_you',
  'request_deploy',
  'note_list',
] as const;
export type CrewToolName = (typeof CREW_TOOL_NAMES)[number];

export const CARD_DECISIONS = ['approved', 'denied'] as const;
export type CardDecision = (typeof CARD_DECISIONS)[number];

// The automatic holds a home machine reports with an `audit` frame (event `hold`, design §6.3).
export const HOLD_STATES = [
  'held:missing',
  'held:signed-out',
  'held:rate-limited',
  'held:crew-cap',
  'held:hire-cap',
  'held:setup',
] as const;
export type HoldState = (typeof HOLD_STATES)[number];

// Every hire.state (design §6.3).
export const HIRE_STATES = [
  'provisioning',
  'provisioning:waiting-admin',
  'provisioning:failed',
  'active',
  ...HOLD_STATES,
  'held:no-home',
  'paused:backstop',
  'paused:rollback',
  'let_go',
] as const;
export type HireState = (typeof HIRE_STATES)[number];

export const GITHUB_ACCESS = ['read', 'write'] as const;
export type GithubAccess = (typeof GITHUB_ACCESS)[number];
// A role's GitHub level. `issues` is asked for as a write; the Hub mints issue writes only.
export const ROLE_GITHUB_ACCESS = ['read', 'issues', 'write'] as const;
export type RoleGithubAccess = (typeof ROLE_GITHUB_ACCESS)[number];

// What a Hub advertises on `challenge`; a machine echoes on `auth` the ones it understands.
export const HUB_FEATURES = ['hire-send', 'token-taint', 'products', 'repo-grant', 'people', 'needs-you', 'build', 'check-logs', 'deploy', 'chat', 'repo-list', 'job-description', 'tainted-upkeep', 'knowledge', 'boards', 'directory', 'permission-choices', 'owner-token', 'live-settings'] as const;
export type HubFeature = (typeof HUB_FEATURES)[number];
export const MAX_FEATURES = 32;

// With `boards`: the gh project subcommands a hire may run, done by the Hub. No other board op exists.
export const BOARD_OPS = ['view', 'field-list', 'item-list', 'item-add', 'item-edit', 'issue-field-set'] as const;
export type BoardOp = (typeof BOARD_OPS)[number];
// A board item's content. Draft and redacted items are never returned: board_page.withheld counts them.
export const BOARD_ITEM_TYPES = ['Issue', 'PullRequest'] as const;
export type BoardItemType = (typeof BOARD_ITEM_TYPES)[number];
// The values item-edit sets, one per request, or `clear`.
export const BOARD_EDIT_VALUES = ['text', 'number', 'date', 'singleSelectOptionId', 'iterationId'] as const;

// The audit events a gateway sends per GitHub write, and the only detail keys they may carry.
export const GH_WRITE_EVENTS = ['gh.write', 'gh.write-refused'] as const;
export const GH_WRITE_DETAIL_KEYS = ['jobId', 'repo', 'command', 'branch', 'pr'] as const;
export const GH_WRITE_DETAIL_MAX = 300;

// Who wrote a chat message, and for the owner's own, which window they wrote it in.
export const CHAT_FROM = ['owner', 'hire'] as const;
export type ChatFrom = (typeof CHAT_FROM)[number];
export const CHAT_VIA = ['teams', 'bodhilander'] as const;
export type ChatVia = (typeof CHAT_VIA)[number];
// A needs_you Reply's words, on card_answer as on the Teams card.
export const MAX_ANSWER_TEXT = 4000;

export const SYNC_KINDS = ['hire', 'role', 'skill_bundle', 'routine', 'note'] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];

// The kinds a machine may edit (design §9). Roles are code (H3b) and notes go through note_write.
export const EDIT_KINDS = ['hire', 'routine', 'skill_bundle'] as const;
export type EditKind = (typeof EDIT_KINDS)[number];

export const EDIT_OPS = ['create', 'update', 'delete', 'rehire'] as const;
export type EditOp = (typeof EDIT_OPS)[number];

export const EDIT_RESULTS = ['applied', 'conflict', 'refused'] as const;
export type EditResult = (typeof EDIT_RESULTS)[number];

// A refused edit_result's `code`, for the refusals a machine acts on. An older Hub sends none.
export const EDIT_REFUSAL_CODES = [
  'repos-invalid',
  'repo-outside-org',
  'repos-unchecked',
  'owner-no-github',
  'repo-unreadable',
  'scope-empty',
  'products-invalid',
  'scope-widened-by-run',
  'lead-invalid',
  'lead-cycle',
  'lead-too-deep',
  'manager-invalid',
  'setting-unknown',
  'setting-invalid',
  'setting-admin-only',
] as const;
export type EditRefusalCode = (typeof EDIT_REFUSAL_CODES)[number];

// The texts of those refusals, as `why` carries them.
export const EDIT_REFUSALS = {
  reposInvalid: `repos is up to ${MAX_HIRE_REPOS} distinct owner/name repositories`,
  repoOutsideOrg: (repo: string, org: string) => `${repo} is not in ${org}`,
  reposUnchecked: "repos can't be checked: GitHub tokens are not set up on this Hub",
  ownerNoGithub: 'the owner has no verified GitHub id, so no repo can be checked',
  repoUnreadable: (repos: string[]) => `the owner can't read ${repos.join(', ')}`,
  scopeEmpty: 'a hire needs a product or a repo',
  productsInvalid: "products is distinct catalog ids, and 'all' stands alone",
  scopeWidenedByRun: "a hire's run can't widen its scope or change its lead",
  jobDescriptionByRun: "a hire's run can't edit its job description",
  titleByRun: "a hire's run can't edit its title",
  bodhiApiByRun: "a hire's run can't change its Bodhi API access",
  nameLikePerson: (name: string, why: string) => `"${name}" reads as a person's name (${why}); name the hire by its role`,
  nameTaken: 'you already have a hire with that name',
  leadInvalid: 'leadHireId is another hire of the same owner, not let go',
  leadCycle: 'that lead would make a cycle',
  leadTooDeep: `a lead chain is at most ${MAX_LEAD_CHAIN} hires`,
  managerInvalid: 'a hire reports to a hire or to a person in the directory, not both',
} as const;

// ---- the two signed messages ---------------------------------------------------------------------

// Signed by the machine key on /ws. hubHost is the host the machine dialled.
export const authMessage = (hubHost: string, machineId: string, nonce: string) =>
  `bodhi-crew-hub-auth-v1:${hubHost}:${machineId}:${nonce}`;

// Signed by the machine key on POST /link/codes. name comes last and holds no control character.
export const linkMessage = (hubHost: string, ed25519Pub: string, x25519Pub: string, issuedAt: number, name: string) =>
  `bodhi-crew-link-v1\n${hubHost}\n${ed25519Pub}\n${x25519Pub}\n${issuedAt}\n${name}`;

// ---- machine -> Hub frames -----------------------------------------------------------------------

// features: only those the challenge advertised; an older Hub refuses the key.
export type AuthFrame = { type: 'auth'; version: number; machineId: string; sig: string; features?: string[] };
// Both directions: the machine acks a deliver or card_decision; the Hub acks a committed machine frame.
export type AckFrame = { type: 'ack'; id: string };
export type HeartbeatFrame = { type: 'heartbeat'; seq: number };
export type ReplyFrame = { type: 'reply'; id: string; hireId: string; epoch: number; text: string; tainted?: boolean };
// Best effort, no answer: the typing indicator in the conversation of inbound row inboundId.
export type TypingFrame = { type: 'typing'; hireId: string; epoch: number; inboundId: string };
// Live only, never through the outbox, never answered.
export type LeaseRevokedFrame = { type: 'lease_revoked'; hireId: string; epoch: number };
// One chunk of one file. name, size, sha256 and tainted are on index 0 only, with the target as for send.
export type FileFrame = {
  type: 'file';
  id: string;
  hireId: string;
  epoch: number;
  index: number;
  final: boolean;
  data: string;
  name?: string;
  size?: number;
  sha256?: string;
  inboundId?: string;
  recipient?: string;
  tainted?: boolean;
};
// A message to inboundId's conversation, to recipient (a Bodhi person's UPN, or with `people` a
// display name), or to toHireId (the sender's lead or direct report), exactly one. To a person from a
// tainted run, or outside the circle, the Hub raises an `outbound` card first. ask (recipient only)
// marks a question: its answer comes back as a deliver whose askId is this send's id.
export type SendFrame = { type: 'send'; id: string; hireId: string; epoch: number; text: string; tainted: boolean; inboundId?: string; recipient?: string; toHireId?: string; ask?: boolean };
export type PermissionPayload = { tool: string; summary: string };
export type SkillFile = { path: string; content: string };
export type SkillChangePayload = { baseBundle: string; files: SkillFile[] };
export type NotePatchPayload = { path: string; rev: number; baseContent: string; newContent: string };
// Raised from the target machine, which is not the hire's home: what it found for the account (§5.6).
export type MovePayload = { account: 'signed-in' | 'missing' | 'signed-out'; accountLabel: string };
// request_repos: owner/name repos the hire asks to have added to its scope; why is shown to the owner.
export type GrantPayload = { repos: string[]; why: string };
// raise_needs_you: a task for the owner, never a command to run. detail may be ''.
export type NeedsYouPayload = { title: string; detail: string };
// start_build: an issue in a repo of the hire's scope. The Hub reads the issue's fields and ready label itself.
export type BuildPayload = { repo: string; issue: number; why: string };
// request_deploy: a workflow file in .github/workflows; on approval the Hub dispatches it on ref, once.
export type DeployPayload = { repo: string; workflow: string; ref: string; why: string };
export type CardRaiseFrame = {
  type: 'card_raise';
  id: string;
  hireId: string;
  epoch: number;
  kind: MachineCardKind;
  inboundId?: string;
  tainted: boolean;
  payload: PermissionPayload | SkillChangePayload | NotePatchPayload | MovePayload | GrantPayload | NeedsYouPayload | BuildPayload | DeployPayload;
};
export type UsageWindow = { name: string; utilization: number; resetsAt: number; status: string };
export type UsageRecordFrame = {
  type: 'usage_record';
  id: string;
  hireId: string;
  epoch: number;
  runId: string;
  requestedBy: string;
  accountUuid: string;
  startedAt: number;
  durationMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  windows: UsageWindow[];
  windowsReadAt: number;
};
// The hire's totals since `since` (the day's start in the owner's timezone, or 7 days back).
export type UsageReadFrame = { type: 'usage_read'; id: string; hireId: string; epoch: number; since: number };
// Every change since global sequence `since`; `fetch` asks for the bodies of note and skill_bundle objects.
export type SyncRef = { kind: SyncKind; objectId: string };
export type SyncPullFrame = { type: 'sync_pull'; id: string; since: number; fetch?: SyncRef[] };
export type AccountRef = { accountUuid: string; email: string; label: string };
// repos is the explicit list; products are catalog ids resolved at token time. The scope is both.
export type HireBody = { name: string; roleId: string; skillBundleId: string; skillBundleHash: string; repos: string[]; sharedWith: string[]; accountRef: AccountRef; homeMachineId: string | null; epoch: number; state: HireState; dailyTokenCap: number | null; ownerTimezone: string | null; ownerId: string; products: string[]; leadHireId: string | null; jobDescription: string; reportsToPersonId: string | null; title: string; bodhiApi: boolean; roleText?: string; roleVersion?: string };
// skillBundleId and skillBundleHash pin the hire's bundle: an update only, and only together.
export type HireFields = { name?: string; roleId?: string; repos?: string[]; accountRef?: AccountRef; dailyTokenCap?: number | null; skillBundleId?: string; skillBundleHash?: string; products?: string[]; leadHireId?: string | null; jobDescription?: string; reportsToPersonId?: string | null; title?: string; bodhiApi?: boolean; roleText?: string };
export type RoutineBody = { hireId: string; cron: string; timezone: string; prompt: string; lastFired: number | null; lastRun: number | null; businessHoursOnly: boolean };
export type RoutineFields = { cron?: string; timezone?: string; prompt?: string; businessHoursOnly?: boolean };
export const NOTE_SCOPES = ['owner', 'shared'] as const;
export type NoteScope = (typeof NOTE_SCOPES)[number];
export type NoteBody = { hireId: string; scope: NoteScope; path: string; content: string };
// approvesPrs and deploys come from role.md frontmatter; an older Hub sends neither, which means false.
export type RoleBody = { role: string; roleMd: string; skillBundle: string; githubAccess: RoleGithubAccess; approvesPrs?: boolean; deploys?: boolean };
export type SkillBundleBody = { role: string; files: SkillFile[]; hash: string };
export type EditFrame = {
  type: 'edit';
  id: string;
  op: EditOp;
  kind: EditKind;
  objectId?: string;
  rev?: number;
  hireId?: string;
  epoch?: number;
  fields: Record<string, unknown>;
};
export type NoteWriteFrame = {
  type: 'note_write';
  id: string;
  hireId: string;
  epoch: number;
  scope: RunScope;
  inboundId?: string;
  path: string;
  rev: number;
  content: string;
  deleted: boolean;
};
export type RoutineFiredFrame = {
  type: 'routine_fired';
  id: string;
  hireId: string;
  epoch: number;
  routineId: string;
  dueAt: number;
  startedAt: number;
};
export type TokenRequestFrame = {
  type: 'token_request';
  id: string;
  hireId: string;
  epoch: number;
  requestedBy: string;
  // Absent with scope 'owner'.
  repos?: string[];
  // With `owner-token`: the hire owner's own token, for every repo the owner and the App reach. No repos, access or logs.
  scope?: 'owner';
  // Absent means read. A write names one repo.
  access?: GithubAccess;
  // A write is minted only when this is present and false: a run that read untrusted content gets none.
  tainted?: boolean;
  // A read of one repo's workflow logs (read_check_log), with `check-logs`.
  logs?: boolean;
  // A write from a build run: the approved build card's id, with `build`. Never with logs.
  buildId?: string;
};
// Local audit shipped to the Hub. Event `hold` with detail.state reports an automatic hold or its release.
export type AuditFrame = {
  type: 'audit';
  id: string;
  hireId?: string;
  epoch?: number;
  event: string;
  at: number;
  detail: Record<string, unknown>;
};
// Unlink this machine or another of the owner's.
export type UnlinkFrame = { type: 'unlink'; id: string; machineId: string };
export type ArtifactRequestFrame = { type: 'artifact_request'; id: string; name: string };
// With `chat`, from any of the owner's machines. A hire is named by id; the Hub picks the conversation.
// before: the id of the oldest message the machine holds; absent asks for the newest page.
export type ChatReadFrame = { type: 'chat_read'; id: string; hireId: string; before?: string };
// The owner's message from Bodhilander. Acked once stored; the Hub posts its Teams copy itself.
export type ChatSendFrame = { type: 'chat_send'; id: string; hireId: string; text: string };
// The owner answers a card from the chat. choice and text are a needs_you or permission card's, as on card_decision.
// It carries only the machine key, which also raises cards, so the Hub refuses it 'denied' on deploy,
// grant, outbound and tainted cards: those are decided by a tap in Teams alone, and their chat_card
// has no buttons. Any other card addressed to the machine's owner
// it takes as the owner's tap.
export type CardAnswerFrame = { type: 'card_answer'; id: string; cardId: string; decision: CardDecision; choice?: CardChoice; text?: string };
// With `repo-list`: the repos a hire's scope covers, addressed as token_request is. Mints nothing.
export type ReposReadFrame = { type: 'repos_read'; id: string; hireId: string; epoch: number; requestedBy: string };
// With `knowledge`: one page of a product's knowledge snapshot. after: the last path of the page before.
export type KnowledgeReadFrame = { type: 'knowledge_read'; id: string; hireId: string; epoch: number; product: string; after?: string };
// With `directory`: a page of the org directory. after is the last person id of the previous page.
export type PeopleReadFrame = { type: 'people_read'; id: string; after?: string };
// days: 0 is Sunday. start and end are HH:MM in the person's timezone.
export type WorkingHours = { days: number[]; start: string; end: string };
// The owner's directory edit, never a run's: personId absent creates. Answered by edit_result.
export type PersonFields = {
  name?: string;
  githubLogin?: string | null;
  aliases?: string[];
  title?: string;
  about?: string;
  responsibilities?: string;
  workingHours?: WorkingHours | null;
  timezone?: string | null;
  managerId?: string | null;
  gone?: boolean;
  email?: string | null;
};
export type PersonWriteFrame = { type: 'person_write'; id: string; personId?: string; fields: PersonFields };
// With `boards`: a hire's board read or write, addressed as token_request is. Only tainted false is answered.
// view and field-list take board; item-list board and after; item-add board and url;
// item-edit projectId, itemId, fieldId and exactly one value or clear.
export type BoardRequestFrame = {
  type: 'board_request';
  id: string;
  hireId: string;
  epoch: number;
  requestedBy: string;
  op: BoardOp;
  tainted?: boolean;
  board?: number;
  after?: string;
  url?: string;
  projectId?: string;
  itemId?: string;
  fieldId?: string;
  text?: string;
  number?: number;
  date?: string;
  singleSelectOptionId?: string;
  iterationId?: string;
  clear?: true;
  // issue-field-set: one org issue field on one issue, by GitHub's numeric field id.
  repo?: string;
  issue?: number;
  issueFieldId?: number;
  value?: string | number;
};
export type SettingValue = number | string | boolean | string[];
// With `live-settings`, from the owner's UI only, never a run's: value null resets the key to its default.
export type SettingEditFrame = { type: 'setting_edit'; id: string; scope: string; key: string; value: SettingValue | null };

export type MachineFrame =
  | AuthFrame
  | AckFrame
  | HeartbeatFrame
  | ReplyFrame
  | TypingFrame
  | LeaseRevokedFrame
  | FileFrame
  | SendFrame
  | CardRaiseFrame
  | UsageRecordFrame
  | UsageReadFrame
  | SyncPullFrame
  | EditFrame
  | NoteWriteFrame
  | RoutineFiredFrame
  | TokenRequestFrame
  | AuditFrame
  | UnlinkFrame
  | ArtifactRequestFrame
  | ChatReadFrame
  | ChatSendFrame
  | CardAnswerFrame
  | ReposReadFrame
  | KnowledgeReadFrame
  | PeopleReadFrame
  | PersonWriteFrame
  | BoardRequestFrame
  | SettingEditFrame;

// ---- Hub -> machine frames -----------------------------------------------------------------------

export type ChallengeFrame = { type: 'challenge'; version: number; nonce: string; hubTime: number; features?: string[] };
// repos: bare repo names in the org; patterns and exclude: case-insensitive whole-name globs, `*` any run.
// A name in repos is in scope even if exclude matches it. An older Hub sends id and label only.
// board: the product's org Projects number; grounding: what the product is, in plain words. Each absent when it has none.
export type Product = { id: string; label: string; repos?: string[]; patterns?: string[]; exclude?: string[]; board?: number; grounding?: string };
// products: the catalog a hire is scoped by, 'all' first. An older Hub sends none.
export type WelcomeFrame = { type: 'welcome'; machineId: string; hubTime: number; ownerName: string; ownerUpn: string; products?: Product[] };
export type DeliverFrame = {
  type: 'deliver';
  id: string;
  hireId: string;
  epoch: number;
  scope: RunScope;
  requestedBy: string;
  text: string;
  from: string;
  // Set on a message from another hire; tainted is that sender's taint, false otherwise.
  fromHireId?: string;
  tainted?: boolean;
  // Set on an answer to an ask, to a machine that declared `people`: the asking send's id.
  askId?: string;
};
export type Lease = { hireId: string; epoch: number };
export type RenewFrame = { type: 'renew'; seq: number; hubTime: number; leases: Lease[] };
// `why`, when set, is plain text for the hire, such as what a rate limit was.
export type RefusedFrame = { type: 'refused'; id: string; reason: RefusedReason; why?: string };
export type LeaseRevokeFrame = { type: 'lease_revoke'; hireId: string; mode: LeaseMode };
export type ErrorFrame = { type: 'error'; reason: ErrorReason };
// Something changed for this machine's owner: pull from your last sequence.
export type ChangeFrame = { type: 'change'; seq: number };
// One object as synced. body is absent on a header for note and skill_bundle until fetched.
export type SyncObject = {
  kind: SyncKind;
  objectId: string;
  rev: number;
  seq: number;
  hash: string;
  deleted: boolean;
  body?: Record<string, unknown>;
};
export type SyncPageFrame = { type: 'sync_page'; id: string; changes: SyncObject[]; next: number; more: boolean };
export type EditResultFrame = {
  type: 'edit_result';
  id: string;
  result: EditResult;
  objectId?: string;
  rev?: number;
  why?: string;
  code?: EditRefusalCode;
  current?: SyncObject;
};
// A decision on a card this machine raised (raiseId), delivered as a job; the machine acks it by id.
export type CardDecisionFrame = {
  type: 'card_decision';
  id: string;
  hireId: string;
  epoch: number;
  raiseId: string;
  decision: CardDecision;
  decidedBy: string;
  // The answer the owner chose: a needs_you card's, or with `permission-choices` a permission card's.
  choice?: CardChoice;
  // The owner's words on a needs_you card. With denied, why a card the Hub ran failed (a deploy:
  // why it was not dispatched). With an approved deploy, that its outcome is unknown and it may be
  // queued. A deploy dispatched for certain carries no text.
  text?: string;
};
export type UsageFrame = {
  type: 'usage';
  id: string;
  hireId: string;
  since: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  records: number;
};
// access: what was minted. An older Hub sends none, which means read.
// With scope 'owner': repos is [], access is absent, and login is the owner's GitHub login.
export type TokenFrame = { type: 'token'; id: string; token: string; expiresAt: number; repos: string[]; access?: GithubAccess; scope?: 'owner'; login?: string };
// With `owner-token`: the owner's GitHub authorization, pushed after welcome and on every change. Times are epoch ms.
export type GithubAuthFrame = { type: 'github_auth'; authorizedAt: number | null; lostAt: number | null; login: string | null; authorizeUrl: string };
// With `owner-token`: the org's repos only org members can write to, owner/name lowercase. Any other repo is not clean.
export type GithubTrustFrame = { type: 'github_trust'; cleanRepos: string[]; at: number };
// scope is 'org' or a hire id. updatedBy and updatedAt are null while the key holds its default.
export type SettingEntry = { scope: string; key: string; value: SettingValue; defaultValue: SettingValue; updatedBy: string | null; updatedAt: number | null };
// With `live-settings`: every key for org scope and this owner's hires, pushed after welcome and on every change.
// admin: the machine's owner is a Crew admin and may edit org scope. Absent means not.
export type SettingsFrame = { type: 'settings'; entries: SettingEntry[]; at: number; admin?: boolean };
export type ArtifactFrame = { type: 'artifact'; id: string; name: string; url: string; expiresAt: number };
// id: the inbound id for an owner message (a chat_send's own id), the outbox row id for a hire's.
// via is on owner messages only.
export type ChatMessage = { id: string; from: ChatFrom; text: string; at: number; via?: ChatVia };
export type ChatCardButton = { title: string; decision: CardDecision; choice?: NeedsYouChoice };
// A card as the Hub renders it: lines and status are the Teams card's words, buttons empty unless open
// and answerable from the chat; an open card only Teams decides has status 'Answer in Teams'.
export type ChatCardKind = MachineCardKind | 'outbound' | 'retry';
export type ChatCard = { cardId: string; kind: ChatCardKind; open: boolean; lines: string[]; status: string; tainted: boolean; buttons: ChatCardButton[]; raisedAt: number };
// messages: newest last. cards: those raised in the page's span, and every open one. more: older messages exist.
export type ChatPageFrame = { type: 'chat_page'; id: string; hireId: string; messages: ChatMessage[]; cards: ChatCard[]; more: boolean };
// Live and unacked: a missed one is read again with chat_read.
export type ChatMessageFrame = { type: 'chat_message'; hireId: string; message: ChatMessage };
export type ChatCardFrame = { type: 'chat_card'; hireId: string; card: ChatCard };
// The answer to repos_read: owner/name, sorted, possibly empty. Names only, never a token.
export type ReposPageFrame = { type: 'repos_page'; id: string; hireId: string; repos: string[] };
// path: under the product's folder. truncated: the Hub cut the text to fit one page; a file is never split.
export type KnowledgeFile = { path: string; text: string; truncated: boolean };
// The answer to knowledge_read: files sorted by path; ref: the tree sha of bodhi-code's products/; more: a later page exists.
export type KnowledgePageFrame = { type: 'knowledge_page'; id: string; hireId: string; product: string; ref: string; files: KnowledgeFile[]; more: boolean };
// One directory entry. upn is null until the person signs in; githubLogin is null for a non-member.
export type DirectoryPerson = {
  id: string;
  name: string;
  upn: string | null;
  githubLogin: string | null;
  aliases: string[];
  title: string;
  about: string;
  responsibilities: string;
  workingHours: WorkingHours | null;
  timezone: string | null;
  managerId: string | null;
};
// people sorted by name; more when a later page exists.
export type PeoplePageFrame = { type: 'people_page'; id: string; people: DirectoryPerson[]; more: boolean };
export type BoardProject = { id: string; number: number; title: string; url: string; shortDescription: string; closed: boolean };
export type BoardFieldOption = { id: string; name: string };
// options: a single-select field's; iterations: an iteration field's. Absent on other types.
export type BoardField = { id: string; name: string; type: string; options?: BoardFieldOption[]; iterations?: BoardFieldOption[] };
// repo: owner/name, lowercase. createdAt: ISO 8601, as GitHub gives it. fields: each board field's value by name, null when unset.
export type BoardItem = {
  id: string;
  type: BoardItemType;
  repo: string;
  number: number;
  title: string;
  state: string;
  url: string;
  createdAt: string;
  fields: Record<string, string | number | null>;
};
// The answer to board_request. op and board echo it (item-edit: the board projectId resolved to). Exactly one
// of project, fields, items or item. item-list: more and cursor page it, withheld counts items not returned.
// outside is true when an item is a pull request or in a repo not known private or internal.
export type BoardPageFrame = {
  type: 'board_page';
  id: string;
  hireId: string;
  op: BoardOp;
  // Absent for issue-field-set: an issue field is org-level, not a board's.
  board?: number;
  project?: BoardProject;
  fields?: BoardField[];
  items?: BoardItem[];
  item?: BoardItem;
  more?: boolean;
  cursor?: string;
  withheld?: number;
  outside?: boolean;
  // issue-field-set: the issue's field values read back after the write, field name to value or null.
  issueFields?: Record<string, string | number | null>;
};

export type HubFrame =
  | ChallengeFrame
  | WelcomeFrame
  | DeliverFrame
  | AckFrame
  | RenewFrame
  | RefusedFrame
  | LeaseRevokeFrame
  | ErrorFrame
  | ChangeFrame
  | SyncPageFrame
  | EditResultFrame
  | CardDecisionFrame
  | UsageFrame
  | TokenFrame
  | ArtifactFrame
  | ChatPageFrame
  | ChatMessageFrame
  | ChatCardFrame
  | ReposPageFrame
  | KnowledgePageFrame
  | PeoplePageFrame
  | BoardPageFrame
  | GithubAuthFrame
  | GithubTrustFrame
  | SettingsFrame;

// ---- parsing -------------------------------------------------------------------------------------

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Check = (v: unknown) => boolean;
const uuid: Check = v => typeof v === 'string' && UUID_V4.test(v);
const int: Check = v => Number.isSafeInteger(v) && (v as number) >= 0;
const bool: Check = v => typeof v === 'boolean';
const text = (max: number): Check => v => typeof v === 'string' && v.length <= max;
const nonEmpty = (max: number): Check => v => typeof v === 'string' && v.length > 0 && v.length <= max;
const oneOf = (set: readonly string[]): Check => v => typeof v === 'string' && set.includes(v);
const record: Check = v => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (each: Check, max: number): Check => v => Array.isArray(v) && v.length <= max && v.every(each);
const shape = (spec: Spec): Check => v => record(v) && fits(v as Record<string, unknown>, spec);
const b64 = (maxChars: number): Check => v => typeof v === 'string' && v.length <= maxChars && /^[A-Za-z0-9+/]*={0,2}$/.test(v) && v.length % 4 === 0;
const sha256Hex: Check = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const isRepo: Check = v => repo(v);
const repo: Check = v => typeof v === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(v);
// A workflow file name as it sits in .github/workflows, and a bare branch name, never refs/ or crew/.
const WORKFLOW_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.ya?ml$/;
const BARE_BRANCH = /^(?!refs\/|crew\/)[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,199}$/;

// A key spec: the check, and whether the key may be absent.
type Spec = Record<string, [Check, boolean?]>;

function fits(v: Record<string, unknown>, spec: Spec): boolean {
  for (const k of Object.keys(v)) if (!(k in spec)) return false;
  for (const [k, [check, optional]] of Object.entries(spec)) {
    if (v[k] === undefined) {
      if (!optional) return false;
    } else if (!check(v[k])) return false;
  }
  return true;
}

const OPT = true;
const hireFrame: Spec = { hireId: [uuid], epoch: [int] };
const settingValue: Check = v =>
  (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || (typeof v === 'string' && v.length <= MAX_TEXT) || list(text(300), 500)(v);

const PAYLOADS: Record<MachineCardKind, Spec> = {
  permission: { tool: [nonEmpty(200)], summary: [text(4000)] },
  skill_change: { baseBundle: [sha256Hex], files: [list(shape({ path: [nonEmpty(300)], content: [text(MAX_SKILL_BYTES)] }), 500)] },
  note_patch: { path: [nonEmpty(300)], rev: [int], baseContent: [text(100_000)], newContent: [text(100_000)] },
  move: { account: [oneOf(['signed-in', 'missing', 'signed-out'])], accountLabel: [text(200)] },
  grant: { repos: [v => list(repo, MAX_GRANT_REPOS)(v) && (v as string[]).length > 0 && new Set((v as string[]).map(r => r.toLowerCase())).size === (v as string[]).length], why: [text(4000)] },
  needs_you: { title: [nonEmpty(200)], detail: [text(4000)] },
  build: { repo: [repo], issue: [v => Number.isSafeInteger(v) && (v as number) > 0], why: [text(4000)] },
  deploy: { repo: [repo], workflow: [v => typeof v === 'string' && WORKFLOW_FILE.test(v)], ref: [v => typeof v === 'string' && BARE_BRANCH.test(v)], why: [text(4000)] },
};

const SPECS: Record<MachineFrameType, Spec> = {
  auth: { type: [bool], version: [int], machineId: [nonEmpty(64)], sig: [nonEmpty(200)], features: [list(nonEmpty(64), MAX_FEATURES), OPT] },
  ack: { type: [bool], id: [uuid] },
  heartbeat: { type: [bool], seq: [int] },
  reply: { type: [bool], id: [uuid], ...hireFrame, text: [text(MAX_TEXT)], tainted: [bool, OPT] },
  typing: { type: [bool], ...hireFrame, inboundId: [uuid] },
  lease_revoked: { type: [bool], ...hireFrame },
  file: {
    type: [bool],
    id: [uuid],
    ...hireFrame,
    index: [int],
    final: [bool],
    data: [b64(Math.ceil(FILE_CHUNK_BYTES / 3) * 4)],
    name: [nonEmpty(255), OPT],
    size: [int, OPT],
    sha256: [sha256Hex, OPT],
    inboundId: [uuid, OPT],
    recipient: [nonEmpty(320), OPT],
    tainted: [bool, OPT],
  },
  send: { type: [bool], id: [uuid], ...hireFrame, text: [nonEmpty(MAX_TEXT)], tainted: [bool], inboundId: [uuid, OPT], recipient: [nonEmpty(320), OPT], toHireId: [uuid, OPT], ask: [bool, OPT] },
  card_raise: {
    type: [bool],
    id: [uuid],
    ...hireFrame,
    kind: [oneOf(MACHINE_CARD_KINDS)],
    inboundId: [uuid, OPT],
    tainted: [bool],
    payload: [record],
  },
  usage_record: {
    type: [bool],
    id: [uuid],
    ...hireFrame,
    runId: [uuid],
    requestedBy: [uuid],
    accountUuid: [nonEmpty(64)],
    startedAt: [int],
    durationMs: [int],
    model: [nonEmpty(100)],
    inputTokens: [int],
    outputTokens: [int],
    cacheCreationTokens: [int],
    cacheReadTokens: [int],
    windows: [list(shape({ name: [nonEmpty(40)], utilization: [v => typeof v === 'number' && v >= 0 && v <= 1], resetsAt: [int], status: [nonEmpty(40)] }), 10)],
    windowsReadAt: [int],
  },
  usage_read: { type: [bool], id: [uuid], ...hireFrame, since: [int] },
  sync_pull: { type: [bool], id: [uuid], since: [int], fetch: [list(shape({ kind: [oneOf(SYNC_KINDS)], objectId: [nonEmpty(64)] }), 200), OPT] },
  edit: {
    type: [bool],
    id: [uuid],
    op: [oneOf(EDIT_OPS)],
    kind: [oneOf(EDIT_KINDS)],
    objectId: [nonEmpty(64), OPT],
    rev: [int, OPT],
    hireId: [uuid, OPT],
    epoch: [int, OPT],
    fields: [record],
  },
  note_write: {
    type: [bool],
    id: [uuid],
    ...hireFrame,
    scope: [oneOf(RUN_SCOPES)],
    inboundId: [uuid, OPT],
    path: [nonEmpty(300)],
    rev: [int],
    content: [text(100_000)],
    deleted: [bool],
  },
  routine_fired: { type: [bool], id: [uuid], ...hireFrame, routineId: [uuid], dueAt: [int], startedAt: [int] },
  token_request: { type: [bool], id: [uuid], ...hireFrame, requestedBy: [uuid], repos: [list(repo, MAX_TOKEN_REPOS), OPT], scope: [oneOf(['owner']), OPT], access: [oneOf(GITHUB_ACCESS), OPT], tainted: [bool, OPT], logs: [bool, OPT], buildId: [uuid, OPT] },
  audit: { type: [bool], id: [uuid], hireId: [uuid, OPT], epoch: [int, OPT], event: [nonEmpty(64)], at: [int], detail: [record] },
  unlink: { type: [bool], id: [uuid], machineId: [uuid] },
  artifact_request: { type: [bool], id: [uuid], name: [nonEmpty(200)] },
  chat_read: { type: [bool], id: [uuid], hireId: [uuid], before: [uuid, OPT] },
  chat_send: { type: [bool], id: [uuid], hireId: [uuid], text: [nonEmpty(MAX_TEXT)] },
  card_answer: { type: [bool], id: [uuid], cardId: [uuid], decision: [oneOf(CARD_DECISIONS)], choice: [oneOf([...NEEDS_YOU_CHOICES, ...PERMISSION_CHOICES]), OPT], text: [text(MAX_ANSWER_TEXT), OPT] },
  repos_read: { type: [bool], id: [uuid], ...hireFrame, requestedBy: [uuid] },
  knowledge_read: { type: [bool], id: [uuid], ...hireFrame, product: [nonEmpty(40)], after: [nonEmpty(300), OPT] },
  people_read: { type: [bool], id: [uuid], after: [uuid, OPT] },
  person_write: { type: [bool], id: [uuid], personId: [uuid, OPT], fields: [record] },
  board_request: {
    type: [bool],
    id: [uuid],
    ...hireFrame,
    requestedBy: [uuid],
    op: [oneOf(BOARD_OPS)],
    tainted: [bool, OPT],
    board: [v => Number.isSafeInteger(v) && (v as number) > 0, OPT],
    after: [nonEmpty(300), OPT],
    url: [nonEmpty(300), OPT],
    projectId: [nonEmpty(200), OPT],
    itemId: [nonEmpty(200), OPT],
    fieldId: [nonEmpty(200), OPT],
    text: [text(1024), OPT],
    number: [v => typeof v === 'number' && Number.isFinite(v), OPT],
    date: [v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v), OPT],
    singleSelectOptionId: [nonEmpty(200), OPT],
    iterationId: [nonEmpty(200), OPT],
    clear: [v => v === true, OPT],
    repo: [v => typeof v === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(v), OPT],
    issue: [v => Number.isSafeInteger(v) && (v as number) > 0, OPT],
    issueFieldId: [v => Number.isSafeInteger(v) && (v as number) > 0, OPT],
    value: [v => (typeof v === 'string' && v.length <= 1024) || (typeof v === 'number' && Number.isFinite(v)), OPT],
  },
  setting_edit: { type: [bool], id: [uuid], scope: [nonEmpty(64)], key: [nonEmpty(100)], value: [v => v === null || settingValue(v)] },
};
// `type` is checked by the switch, not by the spec.
for (const spec of Object.values(SPECS)) spec.type = [v => typeof v === 'string'];

export type Parsed =
  | { ok: true; frame: MachineFrame }
  | { ok: false; bad: 'unreadable' }
  | { ok: false; bad: 'unknown-type'; frameType: string }
  | { ok: false; bad: 'malformed'; frameType: MachineFrameType; id?: string };

const isMachineType = (t: unknown): t is MachineFrameType =>
  typeof t === 'string' && (MACHINE_FRAME_TYPES as readonly string[]).includes(t);

// Anything that doesn't match a frame exactly is refused, never coerced. Extra keys fail.
export function parseMachineFrame(raw: string): Parsed {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, bad: 'unreadable' };
  }
  if (!record(v)) return { ok: false, bad: 'unreadable' };
  const o = v as Record<string, unknown>;
  if (!isMachineType(o.type)) {
    return typeof o.type === 'string' ? { ok: false, bad: 'unknown-type', frameType: o.type.slice(0, 64) } : { ok: false, bad: 'unreadable' };
  }
  const id = uuid(o.id) ? (o.id as string) : undefined;
  const malformed = { ok: false as const, bad: 'malformed' as const, frameType: o.type, id };
  if (hasNul(o)) return malformed;
  if (!fits(o, SPECS[o.type])) return malformed;
  if (o.type === 'card_raise' && !fits(o.payload as Record<string, unknown>, PAYLOADS[o.kind as MachineCardKind])) return malformed;
  if (o.type === 'file' && !fileChunkFits(o)) return malformed;
  if (o.type === 'send' && [o.inboundId, o.recipient, o.toHireId].filter(t => t !== undefined).length !== 1) return malformed;
  if (o.type === 'send' && o.ask !== undefined && o.recipient === undefined) return malformed;
  if (o.type === 'token_request' && !tokenKindFits(o)) return malformed;
  if (o.type === 'audit' && (GH_WRITE_EVENTS as readonly unknown[]).includes(o.event) && !ghWriteDetailFits(o.event, o.detail as Record<string, unknown>)) return malformed;
  if (o.type === 'edit' && o.op !== 'create' && (o.objectId === undefined || o.rev === undefined)) return malformed;
  if (o.type === 'board_request' && !boardKeysFit(o)) return malformed;
  return { ok: true, frame: o as unknown as MachineFrame };
}

// Postgres stores neither a NUL nor a lone UTF-16 surrogate in text or jsonb, so a frame carrying
// one, in any key or string, could never be written: it is refused malformed, not failed on every resend.
const unstorable = (s: string) => s.includes('\0') || !s.isWellFormed();
function hasNul(v: unknown): boolean {
  if (typeof v === 'string') return unstorable(v);
  if (Array.isArray(v)) return v.some(hasNul);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => unstorable(k) || hasNul(x));
  return false;
}

// A GitHub write's audit names the job, repo, command and branch or PR: never argv, a body or a token.
// A refusal made before any repo is known (a read-only role, a hard-line command) has no repo.
const ghText: Check = nonEmpty(GH_WRITE_DETAIL_MAX);
const GH_WRITE_DETAIL: Spec = {
  jobId: [ghText],
  repo: [ghText],
  command: [ghText],
  branch: [ghText, OPT],
  pr: [v => int(v) || ghText(v), OPT],
};
const GH_WRITE_REFUSED_DETAIL: Spec = { ...GH_WRITE_DETAIL, repo: [ghText, OPT] };
function ghWriteDetailFits(event: unknown, d: Record<string, unknown>): boolean {
  return fits(d, event === 'gh.write-refused' ? GH_WRITE_REFUSED_DETAIL : GH_WRITE_DETAIL);
}

// Each op takes its own keys and no other; item-edit sets exactly one value or clears.
const BOARD_KEYS: Record<BoardOp, { need: string[]; may: string[] }> = {
  view: { need: ['board'], may: [] },
  'field-list': { need: ['board'], may: [] },
  'item-list': { need: ['board'], may: ['after'] },
  'item-add': { need: ['board', 'url'], may: [] },
  'item-edit': { need: ['projectId', 'itemId', 'fieldId'], may: [...BOARD_EDIT_VALUES, 'clear'] },
  'issue-field-set': { need: ['repo', 'issue', 'issueFieldId', 'value'], may: [] },
};
const BOARD_BASE = new Set(['type', 'id', 'hireId', 'epoch', 'requestedBy', 'op', 'tainted']);
function boardKeysFit(o: Record<string, unknown>): boolean {
  const { need, may } = BOARD_KEYS[o.op as BoardOp];
  const keys = Object.keys(o).filter(k => !BOARD_BASE.has(k) && o[k] !== undefined);
  if (!need.every(k => keys.includes(k)) || !keys.every(k => need.includes(k) || may.includes(k))) return false;
  return o.op !== 'item-edit' || keys.filter(k => may.includes(k)).length === 1;
}

// An owner token names no repos, access or logs. A logs token reads one repo and is never a write or a build's;
// a buildId is only on a write.
function tokenKindFits(o: Record<string, unknown>): boolean {
  if (o.scope === 'owner') return o.repos === undefined && o.access === undefined && o.logs === undefined;
  if (o.repos === undefined) return false;
  if (o.logs === true && (o.access === 'write' || o.buildId !== undefined || (o.repos as unknown[]).length !== 1)) return false;
  return o.buildId === undefined || o.access === 'write';
}

// index 0 carries name, size, sha256, tainted and exactly one target; later chunks carry none of them.
function fileChunkFits(o: Record<string, unknown>): boolean {
  const head = ['name', 'size', 'sha256', 'tainted'].map(k => o[k] !== undefined);
  const targets = [o.inboundId, o.recipient].filter(t => t !== undefined).length;
  if (o.index === 0) return head.every(Boolean) && targets === 1 && (o.size as number) <= FILE_MAX_BYTES;
  return !head.some(Boolean) && targets === 0;
}
