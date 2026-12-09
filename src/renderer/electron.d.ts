import { Group, Session, SessionEvent, SessionStats, GlobalStats, ClaudeAccount, AccountSwitchResult, AccountFailoverEvent, AccountUsageMap, LiveAccountBinding, LiveAccountBindings, ProviderStatus, ProviderInstallHint, ArenaRun, ArenaUpdate, KeyVaultStatus, RelayStatus, RelayShare, RelayResizeRequest, PortableExportResult, PortableImportResult, HandoffOfferState, HandoffPrepareResult, ArrivalReport, AccountRemovalCost, RunInboxRow, RunActiveRow, BoardResult, ConfigResult, RunPermissionRequest, RunArmResult, RunPrepareResult, RunCrossRepoPrepareResult, SeamManifest, ClaudeDesktopStatus, ClaudeDesktopActionResult, CrewStatus, CrewHireSummary, CrewHireDetail, CrewHireUsage, CrewCardList, CrewLinkView, CrewEditResult, CrewRoutineInput, CrewSignInStarted, CrewRole, CrewHireInput, CrewHireResult, CrewProduct, CrewHireAccount, CrewOfficeEmployees, CrewOfficeImportResult, CrewChatPage, CrewChatResult, CrewCardAnswerInput, CrewChatEvent, CrewPeople, CrewPersonInput, CrewInterruptedRun } from '../shared/types';
import type { CrewSavedCopy, CrewWindowsProgress, CrewWindowsRepairResult, CrewWindowsSetupResult, CrewWindowsSignInResult, CrewWindowsState } from '../shared/types';
import type { CrewGithubAuth, CrewSettingsView, CrewSettingValue, CrewSkillFile } from '../shared/types';

interface ElectronAPI {
  platform: string;
  homedir: string;

  // PTY operations
  createSession: (id: string, cwd: string, launchClaude?: boolean, providerId?: string) => Promise<void>;
  writeToSession: (id: string, data: string) => void;
  resizeSession: (id: string, cols: number, rows: number) => void;
  killSession: (id: string) => Promise<void>;
  primePty: (id: string) => void;
  /** Live account bindings for every running agent pty, keyed by session id (#165). */
  getLiveAccounts: () => Promise<LiveAccountBindings>;
  /** A pty's live account changed: spawned, respawned, or (binding === null) died. */
  onPtyLiveAccount: (callback: (sessionId: string, binding: LiveAccountBinding | null) => void) => () => void;

  // PTY events
  onPtyData: (callback: (id: string, data: string) => void) => () => void;
  onPtyExit: (callback: (id: string, exitCode: number) => void) => () => void;
  onPtyResize: (callback: (id: string, cols: number, rows: number) => void) => () => void;
  /** A guest asked to be fitted to their screen — a request the owner answers. */
  onRelayResizeRequest: (callback: (request: RelayResizeRequest) => void) => () => void;
  onStateChange: (callback: (event: { sessionId: string; state: string; event: string; timestamp: number }) => void) => () => void;
  onSessionsRefresh: (callback: () => void) => () => void;
  onGroupsRefresh: (callback: () => void) => () => void;

  // Menu events
  onMenuNewSession: (callback: () => void) => () => void;
  onMenuCloseSession: (callback: () => void) => () => void;
  onMenuNextSession: (callback: () => void) => () => void;
  onMenuPrevSession: (callback: () => void) => () => void;
  onMenuNextWaiting: (callback: () => void) => () => void;
  onMenuOpenAccounts: (callback: () => void) => () => void;

  // View menu events — content-area switcher + sidebar focus
  onMenuViewTerminal: (callback: () => void) => () => void;
  onMenuViewAnalytics: (callback: () => void) => () => void;
  onMenuViewArena: (callback: () => void) => () => void;
  onMenuViewRuns: (callback: () => void) => () => void;
  onMenuFocusSidebar: (callback: () => void) => () => void;

  // Edit menu events
  onMenuCopy: (callback: () => void) => () => void;
  onMenuPaste: (callback: () => void) => () => void;
  onMenuSelectAll: (callback: () => void) => () => void;
  onMenuClearTerminal: (callback: () => void) => () => void;

  // Session selection
  onSessionSelect: (callback: (sessionId: string) => void) => () => void;
  onOpenSettings: (callback: () => void) => () => void;

  // Dialogs
  selectDirectory: (defaultPath?: string) => Promise<string | null>;

  // The run inbox (CO-722). Read-only by design: there is no channel here
  // that starts, stops or advances a run.
  getRunInbox: () => Promise<RunInboxRow[]>;
  getActiveRuns: () => Promise<RunActiveRow[]>;
  /** Halt a run: mark it abandoned so it stops being driven and leaves the lists. */
  abandonRun: (runId: string) => Promise<boolean>;
  getProjectBoard: (projectNumber?: number) => Promise<BoardResult>;
  getOrchestrationConfig: (force?: boolean) => Promise<ConfigResult>;
  getRunPermissions: (runId: string) => Promise<RunPermissionRequest[]>;
  answerRunPermission: (runId: string, repo: string, toolUseId: string, verdict: 'allow' | 'deny', message: string) => Promise<boolean>;
  pickInitiativeDir: () => Promise<string | null>;
  armRun: (initiativeDir: string) => Promise<RunArmResult>;
  listHarnessRepos: () => Promise<string[]>;
  prepareInitiative: (issueId: string, repo: string, budgetUsd?: number) => Promise<RunPrepareResult>;
  prepareCrossRepoRun: (issueId: string, repos: string[], budgetUsd?: number) => Promise<RunCrossRepoPrepareResult>;
  initiateFromBoard: (projectNumber: number, repo: string, issueNumber: number) => Promise<RunCrossRepoPrepareResult>;
  readRunManifest: (runId: string) => Promise<SeamManifest | null>;
  approveRunManifest: (runId: string) => Promise<boolean>;
  rejectRunManifest: (runId: string, reason: string) => Promise<boolean>;

  // Database - Groups
  getAllGroups: () => Promise<Group[]>;
  createGroup: (group: Group) => Promise<void>;
  updateGroup: (id: string, updates: Partial<Group>) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;

  // Database - Sessions
  getAllSessions: () => Promise<Session[]>;
  createDbSession: (session: Session) => Promise<void>;
  updateDbSession: (id: string, updates: Partial<Session>) => Promise<void>;
  deleteDbSession: (id: string) => Promise<void>;

  // Session Events (BDHLNDR-17)
  getSessionEvents: (sessionId: string, limit?: number) => Promise<SessionEvent[]>;
  getSessionStats: (sessionId: string) => Promise<SessionStats>;
  getGlobalStats: (since?: string) => Promise<GlobalStats>;
  getToolUseCounts: (sessionId?: string) => Promise<Record<string, number>>;

  // Session Export (BDHLNDR-20)
  exportSessions: (format: 'csv' | 'json', since?: string) => Promise<{ success: boolean; filePath?: string; error?: string; sessionCount?: number; eventCount?: number }>;

  // Group & Session Import/Export
  exportGroups: () => Promise<PortableExportResult>;
  importGroups: () => Promise<PortableImportResult>;
  importFromClaudeLander: () => Promise<PortableImportResult>;

  // Machine handoff, over the relay
  handoffPrepare: () => Promise<HandoffPrepareResult>;
  handoffPeek: () => Promise<HandoffOfferState>;
  handoffRestore: (phrase: string) => Promise<PortableImportResult>;
  arrivalRead: () => Promise<ArrivalReport | null>;
  arrivalDismiss: () => Promise<void>;
  arrivalResolveRelink: (sessionId: string, workingDir: string, kind?: 'session' | 'group') => Promise<ArrivalReport | null>;
  resumeAccountLogin: (accountId: string) => Promise<{ account: ClaudeAccount; ptyId: string }>;
  handoffDecline: (handoffId: string) => Promise<void>;

  // Preferences
  getPreference: (key: string) => Promise<string | null>;
  setPreference: (key: string, value: string) => Promise<void>;
  getAllPreferences: () => Promise<Record<string, string>>;

  // Shell
  openExternal: (url: string) => Promise<void>;
  detectProviders: () => Promise<ProviderStatus[]>;
  runProviderInstall: (providerId: string, confirmedCommand: string) => Promise<{ ptyId: string; command: string }>;
  cancelProviderInstall: (ptyId: string) => Promise<void>;
  onProviderInstallHint: (callback: (hint: ProviderInstallHint) => void) => () => void;
  vaultList: () => Promise<KeyVaultStatus[]>;
  vaultSetKey: (providerId: string, key: string) => Promise<void>;
  vaultDeleteKey: (providerId: string) => Promise<void>;
  vaultSetUseKey: (providerId: string, use: boolean) => Promise<void>;
  vaultTestKey: (providerId: string) => Promise<{ ok: boolean; status: number | null; error: string | null }>;
  arenaStart: (prompt: string, contestants: string[], workingDir?: string | null) => Promise<ArenaRun>;
  arenaLaunch: (runId: string) => Promise<void>;
  arenaFollowUp: (runId: string, prompt: string) => Promise<ArenaRun>;
  arenaCancel: (runId: string) => Promise<void>;
  arenaListRuns: () => Promise<ArenaRun[]>;
  arenaGetRun: (id: string) => Promise<ArenaRun | null>;
  onArenaUpdate: (callback: (update: ArenaUpdate) => void) => () => void;

  // Remote Hosting (Relay)
  relayGetStatus: () => Promise<RelayStatus>;
  relayEnable: () => Promise<RelayStatus>;
  relayDisable: () => Promise<RelayStatus>;
  relaySetUrl: (url: string) => Promise<RelayStatus>;
  relayGenerateLinkCode: (machineName: string) => Promise<{ code: string; expiresAt: number }>;
  relaySetKeepAwake: (on: boolean) => Promise<RelayStatus>;
  relayGetPendingOwner: () => Promise<RelayStatus['pendingOwner']>;
  relayConfirmOwner: (userId: string) => Promise<RelayStatus>;
  relayRejectOwner: () => Promise<RelayStatus>;
  relayCreateShare: (input: {
    sessionId: string;
    expectedGithubLogin: string | null;
    role: 'viewer' | 'operator';
    grantTtlSeconds: number;
    inviteTtlSeconds: number;
  }) => Promise<{ code: string; url: string; expiresAt: number }>;
  relayApproveShare: (grantId: string, sessionIds?: string[]) => Promise<RelayStatus>;
  relayDenyShare: (grantId: string) => Promise<RelayStatus>;
  relayRevokeShare: (grantId: string) => Promise<RelayStatus>;
  relayListShares: () => Promise<RelayShare[]>;
  onRelayStatus: (callback: (status: RelayStatus) => void) => () => void;

  // Sound notifications
  testSound: (event: 'waiting' | 'error' | 'start' | 'complete') => Promise<void>;
  selectSoundFile: () => Promise<string | null>;
  onSoundPlay: (callback: (data: { path: string; volume: number }) => void) => () => void;

  // Mobile API Server
  apiStart: (config?: { port?: number }) => Promise<any>;
  apiStop: () => Promise<any>;
  apiGetStatus: () => Promise<{ running: boolean; port?: number; address?: string }>;
  apiGeneratePairingCode: (options?: { canControl?: boolean; canModify?: boolean }) => Promise<{
    success: boolean;
    code?: string;
    qrCode?: string;
    expiresAt?: number;
    addresses?: string[];
    port?: number;
    error?: string;
  }>;
  apiCancelPairing: () => Promise<any>;
  apiGetPairedDevices: () => Promise<Array<{
    id: string;
    name: string;
    platform: string;
    createdAt: string;
    lastUsedAt: string;
    canControl: boolean;
    canModify: boolean;
  }>>;
  apiUnpairDevice: (deviceId: string) => Promise<any>;
  apiUpdateDevicePermissions: (deviceId: string, permissions: { canControl?: boolean; canModify?: boolean }) => Promise<any>;
  apiHasPairingCode: () => Promise<{ active: boolean }>;

  // Claude Desktop
  claudeDesktopGetStatus: () => Promise<ClaudeDesktopStatus>;
  claudeDesktopEnable: () => Promise<ClaudeDesktopActionResult>;
  claudeDesktopDisable: () => Promise<ClaudeDesktopActionResult>;
  claudeDesktopInstall: () => Promise<ClaudeDesktopActionResult>;
  claudeDesktopSaveExtension: () => Promise<ClaudeDesktopActionResult>;

  // Crew. The renderer never talks to the Hub; every read and edit goes through the main process.
  crewGetStatus: () => Promise<CrewStatus>;
  crewListSavedCopies: () => Promise<CrewSavedCopy[]>;
  crewDeleteSavedCopy: (name: string) => Promise<CrewEditResult>;
  crewWindowsSignIn: (accountId: string) => Promise<CrewWindowsSignInResult>;
  crewWindowsSignInCode: (code: string) => Promise<boolean>;
  crewWindowsSignInCancel: () => Promise<void>;
  crewWindowsCheckState: () => Promise<CrewWindowsState | null>;
  crewWindowsSetup: () => Promise<CrewWindowsSetupResult>;
  crewWindowsRepair: (confirmed: boolean) => Promise<CrewWindowsRepairResult>;
  onCrewWindowsSetupProgress: (callback: (data: CrewWindowsProgress) => void) => () => void;
  crewListHires: () => Promise<CrewHireSummary[]>;
  crewGetHire: (hireId: string) => Promise<CrewHireDetail | null>;
  crewGetHireUsage: (hireId: string) => Promise<CrewHireUsage>;
  crewSetDailyCap: (hireId: string, cap: number | null) => Promise<CrewEditResult>;
  crewSetName: (hireId: string, name: string) => Promise<CrewEditResult>;
  crewSetJobDescription: (hireId: string, text: string) => Promise<CrewEditResult>;
  crewSetTitle: (hireId: string, title: string) => Promise<CrewEditResult>;
  crewSetBodhiApi: (hireId: string, on: boolean) => Promise<CrewEditResult>;
  crewSetRepos: (hireId: string, repos: string[]) => Promise<CrewEditResult>;
  crewSetProducts: (hireId: string, products: string[]) => Promise<CrewEditResult>;
  crewSetLead: (hireId: string, leadHireId: string | null) => Promise<CrewEditResult>;
  crewListProducts: () => Promise<CrewProduct[] | null>;
  crewSetManager: (hireId: string, personId: string | null) => Promise<CrewEditResult>;
  crewListPeople: () => Promise<CrewPeople>;
  crewWritePerson: (personId: string | null, input: CrewPersonInput) => Promise<CrewEditResult>;
  crewOfficeEmployees: () => Promise<CrewOfficeEmployees>;
  crewMakeHome: (hireId: string) => Promise<CrewEditResult>;
  crewUnlink: () => Promise<CrewEditResult>;
  crewImportFromOffice: (hireId: string, handle: string) => Promise<CrewOfficeImportResult>;
  crewPinSkillBundle: (hireId: string, bundleId: string) => Promise<CrewEditResult>;
  crewSetRoleText: (hireId: string, text: string) => Promise<CrewEditResult>;
  crewGetSkillFiles: (hireId: string) => Promise<CrewSkillFile[] | null>;
  crewSaveSkillFiles: (hireId: string, files: CrewSkillFile[]) => Promise<CrewEditResult>;
  crewGetSettings: () => Promise<CrewSettingsView | null>;
  crewEditSetting: (scope: string, key: string, value: CrewSettingValue | null) => Promise<CrewEditResult>;
  crewGetGithubAuth: () => Promise<CrewGithubAuth | null>;
  crewAuthorizeGithub: () => Promise<boolean>;
  crewCreateRoutine: (hireId: string, input: CrewRoutineInput) => Promise<CrewEditResult>;
  crewUpdateRoutine: (hireId: string, routineId: string, input: CrewRoutineInput) => Promise<CrewEditResult>;
  crewDeleteRoutine: (hireId: string, routineId: string) => Promise<CrewEditResult>;
  crewRemoveAllowRule: (hireId: string, rule: string) => Promise<CrewEditResult>;
  crewChangeAccount: (hireId: string, accountId: string) => Promise<CrewEditResult>;
  crewLetGo: (hireId: string) => Promise<CrewEditResult>;
  crewRehire: (hireId: string) => Promise<CrewEditResult>;
  crewListRoles: () => Promise<CrewRole[]>;
  crewCreateHire: (input: CrewHireInput) => Promise<CrewHireResult>;
  crewHireAccounts: () => Promise<CrewHireAccount[]>;
  crewSignInAgain: (accountId: string) => Promise<CrewEditResult>;
  onCrewSignInStarted: (callback: (data: CrewSignInStarted) => void) => () => void;
  crewListCards: () => Promise<CrewCardList>;
  crewOpenCard: (raiseId: string) => Promise<boolean>;
  crewListInterrupted: () => Promise<CrewInterruptedRun[] | null>;
  crewDecideInterrupted: (jobId: string, resume: boolean) => Promise<boolean>;
  crewBeginLink: () => Promise<CrewLinkView>;
  crewConfirmLinkOwner: (isMe: boolean) => Promise<boolean>;
  onCrewChanged: (callback: () => void) => () => void;
  crewChatRead: (hireId: string, before?: string) => Promise<CrewChatPage>;
  crewChatSend: (id: string, hireId: string, text: string) => Promise<CrewChatResult>;
  crewCardAnswer: (input: CrewCardAnswerInput) => Promise<CrewChatResult>;
  onCrewChatEvent: (callback: (event: CrewChatEvent) => void) => () => void;

  // Vector Search

  // Editor Integration
  openInEditor: (filePath: string, line?: number, column?: number) => Promise<{ success: boolean; error?: string }>;
  detectAvailableEditors: () => Promise<string[]>;
  getEditorOptions: () => Promise<{ value: string; label: string }[]>;

  // Error logging
  logError: (source: string, message: string, stack?: string) => Promise<void>;
  logWarn: (source: string, message: string) => Promise<void>;
  getLogPaths: () => Promise<{ logFile: string | null; crashDumps: string }>;

  // Claude accounts (BDHLNDR-31)
  listAccounts: () => Promise<ClaudeAccount[]>;
  startAccountLogin: (label: string) => Promise<{ account: ClaudeAccount; ptyId: string }>;
  cancelAccountLogin: (ptyId: string, deleteAccount: boolean) => Promise<void>;
  confirmAccountLoginMacOS: (ptyId: string) => Promise<void>;
  accountRemovalCost: (id: string) => Promise<AccountRemovalCost>;
  deleteAccount: (id: string) => Promise<void>;
  updateAccount: (id: string, updates: { label?: string; color?: string; email?: string | null }) => Promise<void>;
  setDefaultAccount: (id: string) => Promise<boolean>;
  setAccountFallbackOrder: (orderedIds: string[]) => Promise<void>;
  clearAccountLimit: (id: string) => Promise<void>;
  nextAccountInLine: (excludeId: string | null) => Promise<ClaudeAccount | null>;
  assignAccountToSession: (sessionId: string, accountId: string | null) => Promise<AccountSwitchResult>;
  assignAccountToGroup: (groupId: string, accountId: string | null) => Promise<AccountSwitchResult>;
  onAccountLoginCompleted: (callback: (data: { accountId: string; email: string | null; verified: boolean }) => void) => () => void;
  onAccountLoginExited: (callback: (data: { accountId: string; exitCode: number }) => void) => () => void;
  onAccountFailover: (callback: (event: AccountFailoverEvent) => void) => () => void;
  getAccountUsage: () => Promise<AccountUsageMap>;
  refreshAccountUsage: () => Promise<AccountUsageMap>;
  onAccountUsageUpdated: (callback: (usage: AccountUsageMap) => void) => () => void;

  // Update channel (BDHLNDR-32)
  getUpdateChannel: () => Promise<'stable' | 'beta'>;
  setUpdateChannel: (channel: 'stable' | 'beta') => Promise<'stable' | 'beta'>;
  isPrereleaseBuild: () => Promise<boolean>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

export {};
