import { app, BrowserWindow, ipcMain, dialog, shell, crashReporter, Notification, screen } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { ptyManager } from './pty-manager';
import { recordPtyEnded } from './pty-ended';
import { runGuardedShutdown } from './shutdown';
import { withSpawnRetry, isTransientSpawnError } from './spawn-retry';
import { isAppQuitting, markAppQuitting, shouldHideToTrayOnClose } from './quit-state';
import { resolveLaunchProviderId } from './providers';
import { startProviderInstall, cancelProviderInstall } from './provider-install';
import { detectProviders } from './provider-detector';
import * as keyVault from './key-vault';
import { getDatabase, closeDatabase } from './database';
import * as groupsRepo from './repositories/groups';
import * as runsRepo from './repositories/runs';
import { startCleanupService, stopCleanupService, runCleanup, removeConfirmedOrphans, lastCleanupReport, storageUsage, applyRetentionNow } from './run-cleanup/cleanup-service';
import { startRunLoopService, stopRunLoopService, startBoardWatcherService, stopBoardWatcherService, listRunPermissions, answerRunPermission, armInitiativeDir, listHarnessRepos, prepareInitiativeFromApp, prepareCrossRepoRun, initiateFromBoard, getBoardWithRunState, readRunManifest, approveRunManifest, rejectRunManifest } from './run-engine/run-loop-service';
import { loadOrchestrationConfig } from './github/orchestration-config';
import * as sessionsRepo from './repositories/sessions';
import * as prefsRepo from './repositories/preferences';
import {
  OutputWatchdog, outputRoot, listOutputFiles, readHead as readOutputHead, readConfig as readWatchdogConfig,
  describe as describeStopped,
} from './output-watchdog';
import { findWriters as findOutputWriters, killWriter } from './output-writers';
import { crewDistroDirFor, crewLeftoverDirs, describeCrewLeftovers, removeLegacyCrewFiles, unregisterBodhiCrew } from './legacy-crew-files';
import * as sessionEventsRepo from './repositories/session-events';
import * as arenaRepo from './repositories/arena';
import { arenaEngine } from './arena/engine';
import * as chatEventsRepo from './repositories/chat-events';
import { ChatParser } from './api/chat-parser';
import * as accountsRepo from './repositories/accounts';
import * as accountAuth from './account-auth';
import { withAccountIdentity } from './account-identity';
import * as accountSwitch from './account-switch';
import * as accountFailover from './account-failover';
import { exportSessions, ExportFormat } from './session-export';
import { exportGroupsAndSessions, importGroupsAndSessions, importFromClaudeLander } from './group-import-export';
import {
  declineMachineHandoff,
  prepareMachineHandoff,
  readHandoffOffer,
  restoreMachineHandoff,
} from './machine-handoff';
import { dismissArrival, readArrival, resolveRelink } from './arrival';
import { StateMonitor } from './state-monitor';
import { createApplicationMenu } from './menu';
import { initAutoUpdater, checkForUpdatesManual, downloadUpdate, getUpdateChannel, setUpdateChannel, UpdateChannel, hasPendingMacUpdate, armPendingMacUpdateInstall } from './auto-updater';
import { notificationManager } from './notification-manager';
import { trayManager } from './tray-manager';
import { soundManager, SoundEvent } from './sound-manager';
import { AccountFailoverEvent, Group, Session, SessionState } from '../shared/types';
import { USAGE_SINK_PREF, USAGE_THRESHOLD_PREF } from '../shared/usage';
import { teamsAuthService } from './teams/teams-auth';
import { teamsNotifier } from './teams/teams-notifier';
import { registerHooks, cleanupLegacyMcpServer, getStatuslineScriptPath } from './mcp-config';
import { candidateAccountForGroup, resolveAccountForGroup } from './account-resolver';
import { credentialStoreFor } from './credential-store';
import { saveHeldRotations } from './token-refresh';
import { QUIT_CLEANUP_BUDGET_MS, runQuitCleanup } from './quit-cleanup';
import { restoreMainWindowBounds, watchMainWindowLoad } from './window-bounds';
import { openNewWindowsInBrowser, openWebLink } from './external-links';
import { sinkLaunchFor } from './statusline-sink';
import { routeNewSessionByUsage, sessionTokenRefreshSettled, setSessionRoutedListener } from './session-routing';
import { createUsageService, UsageService } from './usage-service';
import * as usageStore from './usage-store';
import log from 'electron-log';
import { getApiServer } from './api';
import { getRelayClient } from './api/relay';
import type { GuestResizeRequest } from './api/relay/session-tunnel';
import { remoteSessionEvents } from './api/relay/remote-sessions';
import { openInEditor, detectAvailableEditors, getEditorOptions, EditorType } from './editor-launcher';
import { dispatchAttentionPush } from './api/web-push/dispatcher';
import { createClaudeDesktopAccess, ClaudeDesktopAccess } from './claude-desktop-access';
import { MCPB_FILE_NAME } from '../shared/claude-desktop';
import { registerClaudeDesktopIpc } from './claude-desktop-ipc';

/**
 * How often parked sessions are reconsidered for going home (#207).
 *
 * A minute is far finer than the thing it is waiting on — usage limits reset on
 * the hour scale — and the sweep is a couple of indexed reads over a table with
 * tens of rows, so the cost of checking often is not worth optimising away.
 */
const FAILBACK_SWEEP_MS = 60_000;

// ---------------------------------------------------------------------------
// Logging & crash reporting configuration
// ---------------------------------------------------------------------------

// Enable Electron's native crash reporter — writes minidump files locally
// so we can diagnose native-module crashes (e.g. node-pty SIGSEGV, the
// onnxruntime BFCArena trap behind BDHLNDR-40). BDHLNDR-45 (re-scoped from a
// worker→utilityProcess refactor — superseded by the -40/-46 fixes — down to
// just local minidump capture): tag dumps with the app version so they're
// triageable without guesswork, and log the dump directory at startup so we
// never again have to talk a user through hunting for crash reports by hand.
crashReporter.start({
  submitURL: '',       // No remote server — dumps stay local (upload = BDHLNDR-47)
  uploadToServer: false,
  compress: false,
  extra: { appVersion: app.getVersion() },
});
try {
  log.info('[CrashReporter] Native crash minidumps written to:', app.getPath('crashDumps'));
} catch {
  // getPath('crashDumps') can throw very early on some platforms — non-fatal.
}

// Configure electron-log: file rotation to prevent unbounded disk growth
log.transports.file.maxSize = 5 * 1024 * 1024; // 5 MB per log file
log.transports.file.level = 'info';

// Global error handlers — last-resort logger of genuinely unexpected faults.
// BDHLNDR-41: the recurring mDNS (`send ENETUNREACH 224.0.0.251:5353`) and
// relay (`getaddrinfo ENOTFOUND`) uncaught exceptions are now handled at their
// source (mdns-advertiser socket handler / relay emit guard), so this should
// no longer see those transient network floods. Intentionally non-exiting:
// keep the process alive and logged rather than hard-crash.
process.on('uncaughtException', (error: Error) => {
  log.error('[Main] Uncaught exception:', error);
  log.error('[Main] Stack:', error.stack);
  // Don't exit immediately - let the error be logged
  // The process may still crash, but at least we'll have a log
});

process.on('unhandledRejection', (reason: unknown, promise: Promise<unknown>) => {
  const errorMsg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  log.error('[Main] Unhandled rejection:', errorMsg);
  log.error('[Main] Promise:', promise);
});

// Use separate userData directory for development to avoid cache conflicts
if (!app.isPackaged) {
  const devUserData = path.join(app.getPath('userData'), 'dev');
  app.setPath('userData', devUserData);
}

// Set app name for Windows notifications
if (process.platform === 'win32') {
  app.setAppUserModelId('Bodhilander');
}

let mainWindow: BrowserWindow | null = null;
let stateMonitor: StateMonitor | null = null;
// "App is quitting" is tracked in the shared, electron-free quit-state module
// (see ./quit-state) so auto-updater.ts can flag a quitAndInstall the same way.

// Register deep link protocol
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('bodhilander', process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  }
} else {
  app.setAsDefaultProtocolClient('bodhilander');
}

// Handle deep link on macOS
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

// Handle deep link on Windows/Linux (second instance)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine) => {
    const url = commandLine.find((arg) => arg.startsWith('bodhilander://'));
    if (url) {
      handleDeepLink(url);
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

// Broadcast an event to all open windows
function broadcastToAllWindows(channel: string, ...args: any[]) {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(channel, ...args);
  }
}

async function handleDeepLink(url: string) {
  log.info('Received deep link:', url);
  const parsed = new URL(url);

  // Teams OAuth callback
  if (parsed.pathname === '/auth/teams' || (parsed.hostname === 'auth' && parsed.pathname.includes('teams'))) {
    const code = parsed.searchParams.get('code');
    if (code) {
      try {
        const user = await teamsAuthService.handleCallback(code);
        broadcastToAllWindows('teams:authChanged', { user, connected: true });
      } catch (e) {
        log.error('Teams auth callback failed:', e);
        broadcastToAllWindows('teams:authChanged', { error: (e as Error).message, connected: false });
      }
    }
  }
}

// Track sessions by state for tray updates
const sessionStates: Map<string, { name: string; state: string }> = new Map();

// Provide state lookup to sound manager for debounce validation
soundManager.setSessionStateLookup((sessionId: string) => {
  return sessionStates.get(sessionId)?.state;
});

// Track which sessions have already had their state logged in this tick,
// to deduplicate when both stateMonitor and ptyManager fire for the same transition.
const recentlyLoggedStates: Map<string, { state: string; timestamp: number }> = new Map();

/**
 * Per-session ChatParser instances (BDHLNDR-51). Each session needs its own
 * because the parser buffers incomplete lines across PTY chunks. Lazily
 * created on first PTY data, freed when the PTY exits.
 */
const chatParsers: Map<string, ChatParser> = new Map();

/**
 * Shared handler for session state change event logging (BDHLNDR-17).
 * Called from both stateMonitor and ptyManager handlers.
 * Deduplicates: if the same session+state was logged within the last 2 seconds, skips.
 */
function logSessionStateEvent(
  sessionId: string,
  newState: SessionState,
  stopData: Record<string, unknown> | null = null,
): void {
  // Dedup guard: skip if same session+state was logged within 2 seconds
  const recent = recentlyLoggedStates.get(sessionId);
  const now = Date.now();
  // A stop that carries how the process ended is never deduped away (#435).
  if (!stopData && recent && recent.state === newState && (now - recent.timestamp) < 2000) {
    return;
  }
  recentlyLoggedStates.set(sessionId, { state: newState, timestamp: now });

  try {
    const previousState = sessionStates.get(sessionId)?.state ?? 'unknown';
    sessionEventsRepo.createEvent(sessionId, 'state_change', {
      from: previousState,
      to: newState,
    });
    if (newState === 'stopped') {
      sessionEventsRepo.createEvent(sessionId, 'session_stop', stopData);
      const breakdown = sessionEventsRepo.getStateBreakdown(sessionId);
      const activeSeconds = (breakdown['working'] || 0) + (breakdown['waiting'] || 0);
      sessionsRepo.updateSession(sessionId, {
        endedAt: new Date(),
        durationSeconds: activeSeconds,
      });
    }
  } catch (error) {
    log.error('Failed to log session event:', error);
  }
}


function updateTrayWithWaitingSessions(): void {
  const waitingSessions = Array.from(sessionStates.entries())
    .filter(([_, info]) => info.state === 'waiting')
    .map(([id, info]) => ({ id, name: info.name }));

  trayManager.updateWaitingSessions(waitingSessions);
}

/** Resolve a session's display name and project path for notifications. */
function resolveSessionMeta(sessionId: string, provided?: string): { name: string; projectPath: string } {
  const existing = sessionStates.get(sessionId);
  let name = provided;
  if (!name && existing?.name && existing.name !== sessionId) name = existing.name;
  let projectPath = '';
  try {
    const session = sessionsRepo.getAllSessions().find(s => s.id === sessionId);
    if (session) {
      if (!name && session.name) name = session.name;
      projectPath = session.workingDir ?? '';
    }
  } catch {
    // DB unavailable — fall back to whatever name we already have.
  }
  return { name: name?.length ? name : 'Session', projectPath };
}

/** Fan a state transition out to Teams, mapping app state → notification kind. */
function sendTeamsForState(
  sessionId: string,
  name: string,
  projectPath: string,
  state: string,
  previousState?: string,
): void {
  if (state === 'waiting') {
    notificationManager.sendTeamsNotification(sessionId, name, projectPath, 'waiting');
  } else if (state === 'error') {
    notificationManager.sendTeamsNotification(sessionId, name, projectPath, 'error');
  } else if (state === 'idle' && previousState === 'working') {
    notificationManager.sendTeamsNotification(sessionId, name, projectPath, 'complete');
  }
}

function handleStateChange(sessionId: string, state: string, sessionName?: string): void {
  // Ignore phantom state changes for a session whose PTY is no longer alive
  // (e.g. a resume-failed / ended session whose leftover agent process keeps
  // pinging the state socket). This prevents dead sessions from flapping
  // idle<->working every few seconds — spamming state events and firing the
  // notification sound. Only the terminal 'stopped' transition is allowed
  // through so a session can still finalize cleanly.
  if (state !== 'stopped' && !ptyManager.getSession(sessionId)) {
    return;
  }

  const { name, projectPath } = resolveSessionMeta(sessionId, sessionName);
  const previousState = sessionStates.get(sessionId)?.state;

  if (state === 'waiting') {
    sessionStates.set(sessionId, { name, state });
    notificationManager.showWaitingNotification({
      sessionId,
      sessionName: name,
      message: 'Waiting for input',
    });
  } else {
    // Update state but keep the existing name if we have one.
    const existing = sessionStates.get(sessionId);
    sessionStates.set(sessionId, existing ? { ...existing, state } : { name, state });
  }

  // Play sound notification
  soundManager.handleStateChange(sessionId, state, previousState);

  // Teams notifications
  sendTeamsForState(sessionId, name, projectPath, state, previousState);

  // Update tray
  updateTrayWithWaitingSessions();

  // BDHLNDR-49: Web Push fan-out to mobile companions when a session needs
  // attention. The dispatcher is per-(session, state) debounced (30s) and
  // prunes dead subscriptions on 404/410. Sent to *all* paired devices that
  // have an active subscription — notification is purely informational, so
  // canControl gating would only hide useful info from non-controlling
  // observers. Fire-and-forget: errors are logged inside the dispatcher.
  if (state === 'waiting' || state === 'error') {
    void dispatchAttentionPush({
      sessionId,
      sessionName: name,
      state,
    }).catch((err) => {
      log.error('[Main] Web Push dispatch failed:', err);
    });
  }
}

/**
 * Register the Bodhilander hook script into every Claude config dir we know
 * about: the global ~/.claude plus each registered account's isolated .claude
 * (BDHLNDR-31).
 */
function registerHooksEverywhere(): void {
  const targets: (string | undefined)[] = [undefined]; // undefined = global ~/.claude
  try {
    for (const acc of accountsRepo.getAllAccounts()) {
      targets.push(acc.configDir);
    }
  } catch (err) {
    log.warn('[MCP Config] Failed to list accounts for hook registration:', err);
  }

  for (const configDir of targets) {
    const label = configDir ?? '(default)';
    const hooksResult = registerHooks(configDir);
    if (hooksResult.success) {
      if (hooksResult.action !== 'unchanged') {
        log.info(`Hooks ${hooksResult.action} for ${label}`);
      }
    } else {
      log.warn(`Hooks registration failed for ${label}:`, hooksResult.error);
    }
  }
}

/**
 * Tell the renderer and the user about one account switch (#207).
 *
 * The renderer gets the session ids because it is the only side that can act
 * on them; the notification goes out regardless of whether a window is
 * focused, because this happened without being asked for.
 */
function publishFailover(event: AccountFailoverEvent, sessionId?: string): void {
  // The assignment rows moved under the renderer's feet. Without this its
  // cached sessions keep the old claudeAccountId, and every account badge in
  // the sidebar names the account the session just left.
  if (event.sessionIds.length > 0) mainWindow?.webContents.send('sessions:refresh');
  mainWindow?.webContents.send('accounts:failover', event);
  const { title, body } = accountFailover.describeFailover(event);
  notificationManager.showAccountNotification({ title, body, sessionId });
}

/**
 * Return parked sessions to their own account once its limit lifts.
 *
 * Called from every state change AND from a timer, because the two miss
 * different cases: a session that went idle an hour before the reset never
 * emits another state change, and a session working straight through the reset
 * never becomes eligible until it stops. Between them, every parked session is
 * reconsidered at the first moment interrupting it is free.
 */
function sweepFailbacks(): void {
  if (!accountFailover.isFailbackEnabled()) return;
  try {
    for (const candidate of accountFailover.failbackCandidates()) {
      const session = sessionsRepo.getSession(candidate.sessionId);
      if (!session) continue;
      const idleSinceMs = Date.now() - session.lastActivityAt.getTime();
      if (!accountFailover.canFailBackNow(session.state, idleSinceMs)) continue;
      const event = accountFailover.failBackSession(candidate.sessionId);
      if (event) publishFailover(event, candidate.sessionId);
    }
  } catch (err) {
    log.error('[Failover] Fail-back sweep failed:', err);
  }
}

/**
 * Subscribe to usage limits and start the fail-back timer, exactly once.
 *
 * createWindow runs again on 'activate' and after a renderer crash, so wiring
 * registered from inside it is wiring registered twice — and a second
 * subscription here would run the whole failover for one limit twice, sending
 * the user two notifications about a single event. The window is not this
 * feature's lifetime; the app is.
 */
let failoverWired = false;
function registerFailoverWiring(): void {
  if (failoverWired) return;
  failoverWired = true;

  // The pty only reports the observation; where the work goes is
  // account-failover's call, and applying the move is the renderer's — a switch
  // reaches the CLI as CLAUDE_CONFIG_DIR, which is fixed at spawn, so it takes a
  // respawn and only the renderer owns those.
  ptyManager.on('usageLimit', ({ id, accountId, resetAt, rateLimitType }) => {
    try {
      const event = accountFailover.handleUsageLimit({
        sessionId: id,
        accountId,
        resetAt,
        rateLimitType,
        liveAccounts: ptyManager.getLiveAccounts(),
      });
      if (event) publishFailover(event, id);
    } catch (err) {
      // A failed failover must never take the data pipeline down with it: the
      // session is limited, not broken, and the user can still switch by hand.
      log.error('[Failover] Could not handle a usage limit:', err);
    }
  });

  const failbackTimer = setInterval(sweepFailbacks, FAILBACK_SWEEP_MS);
  app.on('will-quit', () => clearInterval(failbackTimer));
}

let usageService: UsageService | null = null;

function startUsagePolling(): void {
  if (usageService) return;
  const service = createUsageService({
    listAccounts: () => accountsRepo.getAllAccounts(),
    getPreference: key => prefsRepo.getPreference(key),
    liveAccounts: () => ptyManager.getLiveAccounts(),
    activeRuns: () => runsRepo.listActiveRuns(),
    ownership: {
      candidate: groupId => candidateAccountForGroup(groupId)?.id ?? null,
      resolved: groupId => resolveAccountForGroup(groupId)?.id ?? null,
      launchedDirs: runsRepo.runningGateConfigDirs,
      accountIdForDir: dir => accountsRepo.getAccountByConfigDir(dir)?.id ?? null,
    },
    fetch: (url, init) => fetch(url, init),
    credentials: credentialStoreFor(process.platform),
    sink: sinkLaunchFor(getStatuslineScriptPath()),
    publish: usage => mainWindow?.webContents.send('usage:updated', usage),
    notify: (title, body) => notificationManager.showAccountNotification({ title, body }),
  });
  usageService = service;
  service.start();
  app.on('will-quit', () => service.stop());
}

setSessionRoutedListener(() => mainWindow?.webContents.send('sessions:refresh'));

/** #482: stop a background task whose output file would fill the disk. */
function startOutputWatchdog(): void {
  const root = outputRoot();
  const watchdog = new OutputWatchdog({
    config: () => readWatchdogConfig(key => prefsRepo.getPreference(key)),
    sessions: () =>
      sessionsRepo.getAllSessions().flatMap(s =>
        s.claudeSessionId
          ? [{ id: s.id, claudeSessionId: s.claudeSessionId, name: s.name || 'Session', ptyPid: ptyManager.getSession(s.id)?.pty.pid ?? null }]
          : [],
      ),
    list: known => listOutputFiles(root, known),
    now: () => Date.now(),
    findWriters: findOutputWriters,
    kill: killWriter,
    readHead: file => readOutputHead(file),
    truncate: (file, bytes) => fs.truncateSync(file, bytes),
    notify: stopped => {
      const { title, body } = describeStopped(stopped);
      notificationManager.showAccountNotification({ title, body, sessionId: stopped.session.id });
    },
    log: message => log.warn(message),
  });
  watchdog.start();
  app.on('will-quit', () => watchdog.stop());
}

function createWindow(): void {
  // BDHLNDR-44: never construct a BrowserWindow before app 'ready' — defends
  // the rapid-relaunch race that produced "Cannot create BrowserWindow before
  // app is ready". Defer rather than throw.
  if (!app.isReady()) {
    app.whenReady().then(() => createWindow());
    return;
  }

  // Initialize database
  getDatabase();

  // Register hooks with Claude Code (auto-configure on startup). Registers into
  // the user's global ~/.claude plus each registered account's isolated config
  // dir (BDHLNDR-31), so the hook script fires regardless of which account the
  // session is running under.
  registerHooksEverywhere();

  // One-shot sweep: rip the retired 'bodhilander-memory' MCP server back out of
  // any Claude config an older build wrote it into.
  cleanupLegacyMcpServer();

  // Mark all sessions as stopped on startup (PTY processes don't survive restarts)
  sessionsRepo.markAllSessionsStopped();

  // Settle arena responses orphaned mid-run by a quit/restart, so history
  // never shows a column stuck on "running" (#100).
  try {
    const settled = arenaRepo.settleInterruptedResponses();
    if (settled > 0) {
      log.info(`[Arena] Settled ${settled} response(s) interrupted by a previous app run`);
    }
  } catch (error) {
    log.error('[Arena] Failed to settle interrupted responses:', error);
  }

  // Prune session events older than 90 days (BDHLNDR-17)
  try {
    const pruned = sessionEventsRepo.pruneEvents(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
    if (pruned > 0) {
      log.info(`[SessionEvents] Pruned ${pruned} events older than 90 days`);
    }
  } catch (error) {
    log.error('Failed to prune session events:', error);
  }

  // Start state monitor
  stateMonitor = new StateMonitor(ptyManager.getSocketPath());
  stateMonitor.start();

  stateMonitor.on('stateChange', (event) => {
    mainWindow?.webContents.send('state:change', event);
    // Update database with error handling
    try {
      sessionsRepo.updateSession(event.sessionId, {
        state: event.state,
        lastActivityAt: new Date(),
      });
    } catch (error) {
      console.error('Failed to update session state in database:', error);
    }
    // Log session event with dedup (BDHLNDR-17)
    logSessionStateEvent(event.sessionId, event.state);
    // Handle notifications and tray updates
    handleStateChange(event.sessionId, event.state);
    // A session that just went idle may be one parked off its own account,
    // waiting for a free moment to go back (#207). In practice this handler
    // is the dead half of the pair below: nothing currently connects to
    // StateMonitor's socket and writes it a StateEvent, so `idle`/`working`
    // state is driven entirely by the pty's own silence-timeout detection —
    // see the sibling comment on the ptyManager 'stateChange' handler, and
    // `canFailBackNow`'s idle-duration guard (#297), which exists because
    // that silence timeout alone is not a reliable "between turns" signal.
    sweepFailbacks();
  });

  const placement = restoreMainWindowBounds(
    prefsRepo,
    screen.getAllDisplays().map(display => display.workArea),
    screen.getPrimaryDisplay().workArea,
    log,
  );
  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    icon: path.join(__dirname, '../../build/icon.png'),
    ...placement.bounds,
    show: false, // shown on 'ready-to-show' to avoid a blank-window flash
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  };

  const win = new BrowserWindow(windowOptions);
  mainWindow = win;
  watchMainWindowLoad(win, log);
  openNewWindowsInBrowser(win, (url) => shell.openExternal(url), log);

  // maximize() can show the window, so it comes after the watcher that settles on 'show'.
  if (placement.maximize) {
    win.maximize();
  }

  win.loadFile(path.join(__dirname, '../renderer/index.html'));

  // Create custom application menu
  createApplicationMenu(mainWindow);

  // Initialize notification manager
  notificationManager.setMainWindow(mainWindow);

  // Initialize sound manager
  soundManager.setMainWindow(mainWindow);

  // Initialize tray manager
  trayManager.initialize(mainWindow);
  trayManager.setShowSettingsHandler(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('open-settings');
    }
  });

  // Defer non-critical startup tasks until after first paint
  setTimeout(() => {
    // Initialize auto-updater (only in production)
    if (app.isPackaged) {
      initAutoUpdater(mainWindow!);
    }

    // Initialize Teams auth service
    teamsAuthService.initialize();

    // Auto-start the API server — it serves the relay/PWA clients and the
    // hook callbacks that feed session_events. Claude Desktop access listens
    // first, and drops any discovery file a crash left, so the extension only
    // ever sees the port this start lands on.
    if (!getApiServer().isRunning) claudeDesktopAccess().onApiStopped();
    getApiServer().start().then(({ port }) => {
      log.info(`[Main] API server auto-started on port ${port}`);
    }).catch((err) => {
      log.error('[Main] Failed to auto-start API server:', err);
    });

    // Resume remote-hosting relay connection if the user enabled it.
    try {
      getRelayClient().startIfEnabled();
    } catch (err) {
      log.error('[Main] Failed to start relay client:', err);
    }
  }, 1500); // Defer 1.5s to prioritize UI rendering

  // Relay status forwarding
  // A guest is asking to join. This deliberately bypasses shouldNotify(),
  // which suppresses notifications precisely when the owner is at their desk —
  // the opposite of what a consent prompt needs. It also fires an OS
  // notification, because a renderer modal in a minimised window is invisible
  // and the request would simply expire unanswered.
  getRelayClient().on('join-request', (grant: { granteeLogin: string | null; granteeName: string | null }) => {
    const who = grant.granteeLogin ? `@${grant.granteeLogin}` : (grant.granteeName ?? 'Someone');
    try {
      const notification = new Notification({
        title: 'Someone wants to watch a session',
        body: `${who} is asking to join. Open Bodhilander to decide.`,
        silent: false,
      });
      // The codebase has no notification action buttons, so the click restores
      // and focuses instead — otherwise the prompt stays unreachable.
      notification.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      notification.show();
    } catch (e) {
      log.warn('[Relay] could not raise a join-request notification:', (e as Error).message);
    }
  });

  getRelayClient().on('grants-changed', () => {
    mainWindow?.webContents.send('relay:status', getRelayClient().getStatus());
  });

  // A guest asked for a session to be resized to fit their screen. No OS
  // notification: unlike a join request this decides nothing about access,
  // and the answer is a one-tap prompt on the terminal it is about.
  getRelayClient().on('resize-request', (request: GuestResizeRequest) => {
    mainWindow?.webContents.send('relay:resize-request', request);
  });

  getRelayClient().on('status', (status) => {
    mainWindow?.webContents.send('relay:status', status);
  });

  // A session created remotely (relay / mobile) → tell the renderer to refresh
  // its list so the new session appears without a manual reload.
  remoteSessionEvents.removeAllListeners('created');
  remoteSessionEvents.on('created', () => {
    mainWindow?.webContents.send('sessions:refresh');
    getApiServer().broadcastSessionsUpdated();
  });
  remoteSessionEvents.removeAllListeners('groupsChanged');
  remoteSessionEvents.on('groupsChanged', () => {
    mainWindow?.webContents.send('groups:refresh');
  });

  // Arena streaming updates (#100)
  arenaEngine.on('update', (update) => {
    mainWindow?.webContents.send('arena:update', update);
  });

  // PTY data forwarding
  ptyManager.on('data', ({ id, data }) => {
    mainWindow?.webContents.send('pty:data', id, data);
    // Broadcast to mobile clients
    const apiServer = getApiServer();
    apiServer.broadcastTerminalData(id, data);

    // BDHLNDR-72: chat-event extraction via a headless xterm Terminal per
    // session. The parser harvests committed rows asynchronously (debounced
    // by ~250ms after each chunk burst) and delivers events through the
    // onEvents callback rather than synchronously from parse(). Persistence
    // + WS broadcast happen inside that callback. The terminal:output
    // stream above is untouched and remains the authoritative live view.
    try {
      let parser = chatParsers.get(id);
      if (!parser) {
        parser = new ChatParser((events) => {
          for (const event of events) {
            try {
              chatEventsRepo.createEvent(id, event);
            } catch (persistErr) {
              log.error(`[chat-parser] persist failed for session ${id}:`, persistErr);
            }
            apiServer.broadcastChatEvent(id, event);
          }
        });
        chatParsers.set(id, parser);
      }
      // Fire-and-forget — onEvents handles delivery on settle, not here.
      void parser.parse(data).catch((parseErr) => {
        log.error(`[chat-parser] parse failed for session ${id}:`, parseErr);
      });
    } catch (parseErr) {
      // Parser construction error etc. — never crash the data pipeline.
      log.error(`[chat-parser] setup failed for session ${id}:`, parseErr);
    }
  });

  // Dynamic sizing: forward PTY resizes to the renderer so a session that was
  // shrunk by a mobile viewer can show a "resized for mobile" banner + Resume.
  ptyManager.on('resize', ({ id, cols, rows }) => {
    mainWindow?.webContents.send('pty:resized', id, cols, rows);
  });

  ptyManager.on('exit', ({ id, exitCode, signal, unexpected }) => {
    mainWindow?.webContents.send('pty:exit', id, exitCode, signal ?? null, !!unexpected);

    // BDHLNDR-72: force-harvest the cursor row (which the settle loop skips),
    // dispose the underlying Terminal, and free the parser so we don't leak
    // a 800KB-ish virtual screen for every stopped session.
    const parser = chatParsers.get(id);
    if (parser) {
      try {
        parser.flush();
      } catch (flushErr) {
        log.error(`[chat-parser] flush failed for session ${id}:`, flushErr);
      }
      try {
        parser.dispose();
      } catch (disposeErr) {
        log.error(`[chat-parser] dispose failed for session ${id}:`, disposeErr);
      }
      chatParsers.delete(id);
    }
  });

  // #435: a session's pty ended. Record it, and when nobody asked for it mark
  // the session stopped so the tab stops claiming to be live.
  ptyManager.on('ended', ending => {
    recordPtyEnded(ending, {
      hasSession: id => !!sessionsRepo.getSession(id),
      recordStop: (id, data) => { sessionEventsRepo.createEvent(id, 'session_stop', data); },
      markStopped: (id, at) => { sessionsRepo.updateSession(id, { state: 'stopped', lastActivityAt: at }); },
      notifyWindow: (id, at) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.send('state:change', {
          sessionId: id,
          state: 'stopped',
          event: 'pty_exit',
          timestamp: at.getTime(),
        });
      },
      logStopped: (id, data) => logSessionStateEvent(id, 'stopped', data),
      handleStateChange: id => handleStateChange(id, 'stopped'),
      logError: (message, error) => log.error(message, error),
    });
  });

  // Live account changes (#165): which account a pty ACTUALLY spawned under.
  // The DB assignment can't answer that — CLAUDE_CONFIG_DIR is fixed at spawn —
  // so the header would otherwise report a switch that has not happened yet.
  ptyManager.on('liveAccount', ({ id, binding }) => {
    mainWindow?.webContents.send('pty:live-account', id, binding);
  });

  ptyManager.startLivenessCheck();
  registerFailoverWiring();
  startUsagePolling();

  // PTY state detection forwarding
  ptyManager.on('stateChange', (event) => {
    mainWindow?.webContents.send('state:change', event);
    // Update database
    try {
      sessionsRepo.updateSession(event.sessionId, {
        state: event.state,
        lastActivityAt: new Date(),
      });
    } catch (error) {
      console.error('Failed to update session state in database:', error);
    }
    // Log session event with dedup (BDHLNDR-17)
    logSessionStateEvent(event.sessionId, event.state);
    // Handle notifications and tray updates
    handleStateChange(event.sessionId, event.state);
    // The pty's own idle detection is the ONLY way a session becomes safe to
    // move back to its own account (#207). The comment above this one, on the
    // StateMonitor handler, used to claim a second "hook-driven" signal here
    // as corroboration; investigating #297 found nothing wires Claude Code's
    // Stop hook to that socket, so this silence-based detection alone is what
    // `canFailBackNow`'s idle-duration guard exists to distrust.
    sweepFailbacks();
    // Broadcast to mobile clients
    getApiServer().broadcastSessionState(event.sessionId, event.state, event.event);
  });

  // Provider CLI launch-failure hints (missing/broken install banner)
  ptyManager.on('providerHint', (hint) => {
    mainWindow?.webContents.send('provider:install-hint', hint);
  });

  // Save window bounds on resize/move
  const saveWindowBounds = () => {
    if (!mainWindow) return;
    const isMaximized = mainWindow.isMaximized();
    if (!isMaximized) {
      const bounds = mainWindow.getBounds();
      prefsRepo.setWindowBounds({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized: false,
      });
    } else {
      // Just save the maximized state, keep previous bounds
      const currentBounds = prefsRepo.getWindowBounds();
      if (currentBounds) {
        prefsRepo.setWindowBounds({ ...currentBounds, isMaximized: true });
      }
    }
  };

  mainWindow.on('resize', saveWindowBounds);
  mainWindow.on('move', saveWindowBounds);

  // Handle close-to-tray behavior. Crucially, when the app is quitting (e.g.
  // autoUpdater.quitAndInstall() closes all windows before app.quit()), we must
  // NOT hide to tray — otherwise the window never closes, app.quit() is never
  // reached, before-quit never runs, and Squirrel's ShipIt waits forever for a
  // PID that never dies (issue #139).
  mainWindow.on('close', (event) => {
    const closeToTray = prefsRepo.getPreference('closeToTray');
    if (shouldHideToTrayOnClose(isAppQuitting(), closeToTray ?? undefined)) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Safe IPC wrappers that catch and log errors
function safeHandle(channel: string, handler: (...args: any[]) => any): void {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      log.error(`[IPC] ${channel} failed:`, err);
      throw err;
    }
  });
}

function safeOn(channel: string, handler: (...args: any[]) => void): void {
  ipcMain.on(channel, (_event, ...args) => {
    try {
      handler(...args);
    } catch (err) {
      log.error(`[IPC] ${channel} failed:`, err);
    }
  });
}

// IPC Handlers
ipcMain.handle('pty:create', async (_, id: string, cwd: string, launchClaude: boolean = false, providerId?: string) => {
  try {
    // Look up the session to get its persisted provider.
    const sessions = sessionsRepo.getAllSessions();
    const session = sessions.find(s => s.id === id);

    // The persisted row is authoritative (#96); the explicit providerId (#98)
    // only bridges first launches where the terminal mounted before the row
    // was persisted. Unknown ids degrade to the default inside
    // PtyManager.createSession (resolveProvider).
    //
    // Wrapped in withSpawnRetry so a transient `posix_spawnp failed` (EAGAIN —
    // the process/PTY limit momentarily hit under load) is ridden out rather
    // than surfaced as a failed "new session". createSession throws before it
    // registers the pty in its map, so a retry starts from a clean slate.
    await sessionTokenRefreshSettled(id);
    await withSpawnRetry(() =>
      ptyManager.createSession(id, cwd, launchClaude, resolveLaunchProviderId(session?.provider, providerId)),
    );
    // Play session start sound
    soundManager.playStartSound();
  } catch (error) {
    log.error('[Main] Failed to create PTY session:', error);
    // A transient resource failure survived the retries: tell the renderer
    // something the user can act on, instead of the raw node-pty string.
    if (isTransientSpawnError(error)) {
      throw new Error(
        'Could not start a terminal — the system is temporarily out of process resources. ' +
          'This usually clears in a few seconds; try again, or close some sessions.',
      );
    }
    throw error; // Re-throw so renderer knows it failed
  }
});

safeOn('pty:write', (id: string, data: string) => {
  ptyManager.write(id, data);
});

safeOn('pty:resize', (id: string, cols: number, rows: number) => {
  ptyManager.resize(id, cols, rows);
});

// Awaited (#164): the renderer restarts a session by killing the pty and
// re-creating one under the SAME id. Fire-and-forget made that a race the
// dying pty always won — its exit landed on the replacement. safeHandle
// re-throws, so the renderer catches.
safeHandle('pty:kill', (id: string) => ptyManager.kill(id));

// Which account each running pty actually launched under (#165). The renderer
// seeds its map from this on mount, then follows 'pty:live-account'.
safeHandle('pty:get-live-accounts', () => ptyManager.getLiveAccounts());

// Prime a deferred-emission pty (BDHLNDR-33): flushes any buffered scrollback
// as a single 'data' event then unlocks live emission. Used by the Terminal
// component for the Add Account login flow, which attaches its listener
// after the pty has already started producing output.
safeOn('pty:prime', (id: string) => {
  ptyManager.primePty(id);
});

// The run inbox (CO-722). Read-only: nothing here starts, stops or advances a
// run. The engine ships dark until one real run has passed, and a read
// channel is what lets somebody watch that happen without being able to
// set it off from a window.
safeHandle('db:runs:inbox', () => runsRepo.listInbox());
safeHandle('db:runs:active', () => runsRepo.listActive());
safeHandle('db:runs:abandon', (runId: string) => runsRepo.abandonRun(runId));
safeHandle('db:projects:board', (projectNumber?: number) => getBoardWithRunState(projectNumber));
safeHandle('db:config:load', (force?: boolean) => loadOrchestrationConfig({ force }));

// The permission requests a run's gate is blocked on, and a person's answer
// to one (CO-722, #288). Writing a reply is the one run-engine action the app
// exposes -- a decision only a person can make -- so unlike the read-only
// inbox above, `answer` mutates the channel the gate is polling.
safeHandle('db:runs:permissions', (runId: string) =>
  listRunPermissions(app.getPath('userData'), runId),
);
safeHandle(
  'db:runs:permissions:answer',
  (runId: string, repo: string, toolUseId: string, verdict: 'allow' | 'deny', message: string) =>
    answerRunPermission(app.getPath('userData'), runId, repo, toolUseId, verdict, message ?? ''),
);

// Arm a run from a prepared initiative directory (CO-722). Reading the
// initiative and writing the run's rows -- armRun checks the machine first
// and refuses with a list rather than writing a half-armed run.
safeHandle('db:runs:arm', (initiativeDir: string) => armInitiativeDir(initiativeDir));

// Prepare an initiative from the app (CO-722): run the harness's bootstrap
// (init_task then spawn) so a person never drops to a terminal to start one.
// The repo list feeds the picker; both refuse clearly when the machine config
// is not yet set.
safeHandle('db:runs:repos', () => listHarnessRepos());
safeHandle('db:runs:prepare', (issueId: string, repo: string, budgetUsd?: number) =>
  prepareInitiativeFromApp(issueId, repo, budgetUsd),
);
safeHandle('db:runs:prepareCrossRepo', (issueId: string, repos: string[], budgetUsd?: number) =>
  prepareCrossRepoRun(issueId, repos, budgetUsd),
);
safeHandle('db:runs:initiateFromBoard', (projectNumber: number, repo: string, issueNumber: number) =>
  initiateFromBoard(projectNumber, repo, issueNumber),
);
safeHandle('db:runs:bootstrap:manifest', (runId: string) => readRunManifest(runId));
safeHandle('db:runs:bootstrap:approve', (runId: string) => approveRunManifest(runId));
safeHandle('db:runs:bootstrap:reject', (runId: string, reason: string) => rejectRunManifest(runId, reason));

// The directory picker arming uses. A cancel returns null; the renderer
// treats that as "changed my mind", not an error.
safeHandle('dialog:pickInitiative', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Pick a prepared initiative directory',
    properties: ['openDirectory'],
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
});

// Database IPC Handlers - Groups
safeHandle('db:groups:getAll', () => {
  return groupsRepo.getAllGroups();
});

safeHandle('db:groups:create', (group: Group) => {
  groupsRepo.createGroup(group);
  getApiServer().broadcastGroupsUpdated();
});

safeHandle('db:groups:update', (id: string, updates: Partial<Group>) => {
  groupsRepo.updateGroup(id, updates);
  getApiServer().broadcastGroupsUpdated();
});

safeHandle('db:groups:delete', (id: string) => {
  groupsRepo.deleteGroup(id);
  getApiServer().broadcastGroupsUpdated();
});

// Dialog IPC Handlers
safeHandle('dialog:selectDirectory', async (defaultPath?: string) => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'showHiddenFiles'],
    title: 'Select Working Directory',
    // BDHLNDR-36: open the picker at the group's current working directory
    // (or the last path the caller passed), not the OS's last-remembered dir.
    ...(defaultPath ? { defaultPath } : {}),
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

// Database IPC Handlers - Sessions
safeHandle('db:sessions:getAll', () => {
  return sessionsRepo.getAllSessions();
});

safeHandle('db:sessions:create', (session: Session) => {
  sessionsRepo.createSession(session);
  routeNewSessionByUsage(session.id);
  // Log session start event (BDHLNDR-17)
  try {
    sessionEventsRepo.createEvent(session.id, 'session_start', null);
  } catch (error) {
    log.error('Failed to log session_start event:', error);
  }
  getApiServer().broadcastSessionsUpdated();
});

safeHandle('db:sessions:update', (id: string, updates: Partial<Session>) => {
  sessionsRepo.updateSession(id, updates);
  getApiServer().broadcastSessionsUpdated();
});

ipcMain.handle('db:sessions:delete', async (_, id: string) => {
  sessionsRepo.deleteSession(id);
  getApiServer().broadcastSessionsUpdated();
});

// Claude account IPC handlers (BDHLNDR-31)
// Login state is resolved from each config dir here rather than read off the
// row: the stored email is a one-shot write from the login flow, so accounts
// that logged in without producing one present as logged out forever.
safeHandle('accounts:list', () => {
  // Failover order, not insertion order (#207). With no ranks set this is
  // byte-for-byte the old ordering (default first, then oldest), so nothing
  // moves for an estate whose owner has never touched the order — and once
  // they have, the list they arranged is the list they see everywhere.
  return accountsRepo.getAccountsInFallbackOrder().map(withAccountIdentity);
});

safeHandle('accounts:startLogin', (label: string) => {
  const trimmed = (label ?? '').toString().trim();
  if (!trimmed) throw new Error('Account label is required');
  return accountAuth.startLoginFlow(ptyManager, mainWindow, trimmed);
});

// Signing in to an account a restore brought back. Separate from startLogin
// because that one MINTS an account and rolls it back on a spawn failure.
safeHandle('accounts:resumeLogin', (accountId: string) => {
  const id = (accountId ?? '').toString().trim();
  if (!id) throw new Error('Account id is required');
  return accountAuth.resumeLoginFlow(ptyManager, mainWindow, id);
});

safeHandle('accounts:cancelLogin', (ptyId: string, deleteAccount: boolean) => {
  accountAuth.cancelLoginFlow(ptyManager, ptyId, deleteAccount);
});

safeHandle('accounts:confirmLoginMacOS', (ptyId: string) => {
  accountAuth.confirmLoginMacOS(mainWindow, ptyId);
});

safeHandle('accounts:removalCost', (id: string) => accountAuth.accountRemovalCost(id));

safeHandle('accounts:delete', (id: string) => {
  accountAuth.deleteAccountAndDir(id);
});

safeHandle('accounts:update', (
  id: string,
  updates: { label?: string; color?: string; email?: string | null },
) => {
  accountsRepo.updateAccount(id, updates);
});

safeHandle('accounts:setDefault', (id: string) => {
  return accountsRepo.setDefaultAccount(id);
});

// Failover order and cooldowns (#207).
safeHandle('accounts:setFallbackOrder', (orderedIds: string[]) => {
  if (!Array.isArray(orderedIds) || orderedIds.some(id => typeof id !== 'string')) {
    throw new Error('A fallback order must be a list of account ids');
  }
  accountsRepo.setFallbackOrder(orderedIds);
});

/**
 * Hand an account back before its recorded cooldown expires.
 *
 * Worth having as a user action because the cooldown is a guess whenever the
 * CLI's message named no reset time: five hours is the honest upper bound for a
 * rolling window, not a measurement, and someone who knows their quota is back
 * should not have to wait out an estimate.
 */
safeHandle('accounts:clearLimit', (id: string) => {
  accountsRepo.clearAccountLimit(id);
});

// Usage meters: the merged record per account, and an immediate poll for the
// accounts panel opening. Pushed updates arrive on 'usage:updated'.
safeHandle('usage:list', () => usageStore.allUsage());

safeHandle('usage:refresh', async () => {
  await usageService?.poller.refreshNow();
  return usageStore.allUsage();
});

/** Which account failover would pick next, for the accounts panel to show. */
safeHandle('accounts:nextInLine', (excludeId: string | null) => {
  return accountFailover.nextHealthyAccount(excludeId ?? null);
});

// Assigning an account is routed through account-switch (not db:sessions:update)
// so the conversation transcript follows the session into the new account's
// config dir, and the renderer learns which ptys to respawn — CLAUDE_CONFIG_DIR
// is fixed at spawn time, so a live session ignores the column write otherwise.
safeHandle('accounts:assignToSession', (sessionId: string, accountId: string | null) => {
  const result = accountSwitch.assignSessionAccount(sessionId, accountId);
  // The user has just said where this session belongs, which retires any
  // pending fail-back: moving it again later, on the strength of a decision the
  // app made hours ago, would be the app overruling them (#207).
  accountFailover.clearFailoverRecord(sessionId);
  getApiServer().broadcastSessionsUpdated();
  return result;
});

safeHandle('accounts:assignToGroup', (groupId: string, accountId: string | null) => {
  const result = accountSwitch.assignGroupAccount(groupId, accountId);
  getApiServer().broadcastGroupsUpdated();
  getApiServer().broadcastSessionsUpdated();
  return result;
});

// Database IPC Handlers - Session Events (BDHLNDR-17)
safeHandle('db:sessionEvents:getBySession', (sessionId: string, limit?: number) =>
  sessionEventsRepo.getEventsBySession(sessionId, limit)
);

safeHandle('db:sessionEvents:getSessionStats', (sessionId: string) =>
  sessionEventsRepo.getSessionStats(sessionId)
);

safeHandle('db:sessionEvents:getGlobalStats', (since?: string) =>
  sessionEventsRepo.getGlobalStats(since ? new Date(since) : undefined)
);

safeHandle('db:sessionEvents:getToolUseCounts', (sessionId?: string) =>
  sessionEventsRepo.getToolUseCounts(sessionId)
);

// Session Export IPC Handlers (BDHLNDR-20)
safeHandle('export:sessions', (format: ExportFormat, since?: string) =>
  exportSessions({ format, since })
);

// Group & Session Import/Export
safeHandle('export:groups', () => exportGroupsAndSessions());
safeHandle('import:groups', () => importGroupsAndSessions());
safeHandle('import:fromClaudeLander', () => importFromClaudeLander());

// Machine handoff, over the relay rather than a file
safeHandle('handoff:prepare', () => prepareMachineHandoff(getRelayClient().handoffTransport()));
safeHandle('handoff:peek', () => readHandoffOffer(getRelayClient().handoffTransport()));
safeHandle('handoff:restore', (phrase: string) =>
  restoreMachineHandoff(getRelayClient().handoffTransport(), phrase)
);
safeHandle('handoff:decline', (handoffId: string) =>
  declineMachineHandoff(getRelayClient().handoffTransport(), handoffId)
);

// What the last restore left outstanding, kept so it can be opened again
safeHandle('arrival:read', () => readArrival());
safeHandle('arrival:dismiss', () => dismissArrival());
safeHandle('arrival:resolveRelink', (sessionId: string, workingDir: string, kind?: 'session' | 'group') => {
  const id = (sessionId ?? '').toString().trim();
  const dir = (workingDir ?? '').toString().trim();
  if (!id || !dir) throw new Error('A session id and a folder are both required');
  const report = resolveRelink(id, dir, undefined, kind === 'group' ? 'group' : 'session');
  // Every renderer's session list derives `workingDirMissing` in main, so a
  // relink is only visible once they reload. This is the broadcast they
  // already listen to.
  mainWindow?.webContents.send('sessions:refresh');
  return report;
});

// Preferences IPC Handlers
safeHandle('cleanup:usage', () => storageUsage());
safeHandle('cleanup:last', () => lastCleanupReport());
safeHandle('cleanup:run', () => runCleanup());
safeHandle('cleanup:removeOrphans', (paths: string[]) => removeConfirmedOrphans(Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []));
safeHandle('cleanup:applyRetention', () => applyRetentionNow());
safeHandle('prefs:get', (key: string) => {
  return prefsRepo.getPreference(key);
});

safeHandle('prefs:set', (key: string, value: string) => {
  prefsRepo.setPreference(key, value);
  usageService?.preferenceChanged(key);
});

safeHandle('prefs:getAll', () => {
  // Return all app settings as an object
  const settings = {
    autoLaunchClaude: prefsRepo.getPreference('autoLaunchClaude') ?? 'true',
    customShellPath: prefsRepo.getPreference('customShellPath') ?? '',
    enableNotifications: prefsRepo.getPreference('enableNotifications') ?? 'true',
    notificationSound: prefsRepo.getPreference('notificationSound') ?? 'true',
    closeToTray: prefsRepo.getPreference('closeToTray') ?? 'true',
    fontSize: prefsRepo.getPreference('fontSize') ?? '14',
    webglRenderer: prefsRepo.getPreference('webglRenderer') ?? 'true',
    // Sound notification settings
    soundVolume: prefsRepo.getPreference('soundVolume') ?? '70',
    soundWaitingEnabled: prefsRepo.getPreference('soundWaitingEnabled') ?? 'true',
    soundWaitingCustomPath: prefsRepo.getPreference('soundWaitingCustomPath') ?? '',
    soundErrorEnabled: prefsRepo.getPreference('soundErrorEnabled') ?? 'true',
    soundErrorCustomPath: prefsRepo.getPreference('soundErrorCustomPath') ?? '',
    soundStartEnabled: prefsRepo.getPreference('soundStartEnabled') ?? 'true',
    soundStartCustomPath: prefsRepo.getPreference('soundStartCustomPath') ?? '',
    soundCompleteEnabled: prefsRepo.getPreference('soundCompleteEnabled') ?? 'true',
    soundCompleteCustomPath: prefsRepo.getPreference('soundCompleteCustomPath') ?? '',
    accountFailoverEnabled: prefsRepo.getPreference('accountFailoverEnabled') ?? 'true',
    accountFailbackEnabled: prefsRepo.getPreference('accountFailbackEnabled') ?? 'true',
    [USAGE_THRESHOLD_PREF]: prefsRepo.getPreference(USAGE_THRESHOLD_PREF) ?? '',
    [USAGE_SINK_PREF]: prefsRepo.getPreference(USAGE_SINK_PREF) ?? 'true',
  };
  return settings;
});

// Sound IPC Handlers
safeHandle('sound:test', (event: SoundEvent, volume?: number, customPath?: string) => {
  soundManager.testSound(event, volume, customPath);
});

safeHandle('sound:selectFile', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    title: 'Select Sound File',
    filters: [
      { name: 'Audio Files', extensions: ['wav', 'mp3', 'ogg', 'm4a'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

// Teams IPC Handlers
safeHandle('teams:login', () => {
  teamsAuthService.startLogin();
});

safeHandle('teams:logout', () => {
  teamsAuthService.logout();
  teamsNotifier.clearCache();
  return { success: true };
});

safeHandle('teams:getStatus', () => {
  return {
    connected: teamsAuthService.isAuthenticated,
    user: teamsAuthService.currentUser,
  };
});

safeHandle('teams:testNotification', async () => {
  return teamsNotifier.sendTestNotification();
});

// App update check (for About dialog)
safeHandle('app:check-for-update', async () => {
  return checkForUpdatesManual();
});

// App update download (for About dialog)
safeHandle('app:download-update', () => {
  downloadUpdate();
});

// App restart and update (for About dialog)
safeHandle('app:restart-and-update', async () => {
  // Flag the quit BEFORE quitAndInstall so the close-to-tray handler lets the
  // window actually close (issue #139). Without this the app hides to tray and
  // never terminates, so the downloaded update never installs.
  markAppQuitting();
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.quitAndInstall(false, true);
});

// Update channel (BDHLNDR-32) — opt-in beta builds
safeHandle('app:get-update-channel', () => {
  return getUpdateChannel();
});

safeHandle('app:set-update-channel', (channel: UpdateChannel) => {
  const normalized: UpdateChannel = channel === 'beta' ? 'beta' : 'stable';
  setUpdateChannel(normalized);
  return normalized;
});

// Whether the currently-running build is itself a beta — used by the
// renderer to show a BETA pill in the title bar.
safeHandle('app:is-prerelease-build', () => {
  return app.getVersion().includes('-beta.');
});

// Open external URL
ipcMain.handle('shell:openExternal', (_, url: string) => {
  openWebLink(url, (u) => shell.openExternal(u), log);
});

// ============================================================================
// Mobile API Server IPC Handlers
// ============================================================================

ipcMain.handle('api:start', async () => {
  try {
    const apiServer = getApiServer();
    if (apiServer.isRunning) {
      return {
        success: true,
        port: apiServer.port,
        addresses: apiServer.addresses,
        message: 'API server is already running',
      };
    }
    const result = await apiServer.start();
    return { success: true, port: result.port, addresses: result.addresses };
  } catch (error) {
    log.error('[ApiHandlers] Failed to start API server:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
});

ipcMain.handle('api:stop', async () => {
  try {
    const apiServer = getApiServer();
    await apiServer.stop();
    return { success: true };
  } catch (error) {
    log.error('[ApiHandlers] Failed to stop API server:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
});

safeHandle('api:getStatus', () => {
  const apiServer = getApiServer();
  return apiServer.getStatus();
});

ipcMain.handle('api:generatePairingCode', async (_, options?: { canControl?: boolean; canModify?: boolean }) => {
  try {
    const apiServer = getApiServer();
    if (!apiServer.isRunning) {
      return { success: false, error: 'API server is not running. Start it first.' };
    }

    const pairingInfo = apiServer.pairingManager.generatePairingCode(options);
    const QRCode = require('qrcode');
    const { hostname, networkInterfaces } = require('os');

    const addresses = getLocalAddresses();
    const primaryAddress = addresses[0] || '127.0.0.1';

    const qrData = {
      type: 'bodhilander-pair',
      host: primaryAddress,
      port: apiServer.port,
      code: pairingInfo.code,
      hostname: hostname(),
      expiresAt: pairingInfo.expiresAt,
    };

    const qrCodeDataUrl = await QRCode.toDataURL(JSON.stringify(qrData), {
      errorCorrectionLevel: 'M',
      width: 256,
      margin: 2,
    });

    return {
      success: true,
      code: pairingInfo.code,
      qrCode: qrCodeDataUrl,
      expiresAt: pairingInfo.expiresAt,
      addresses,
      port: apiServer.port,
    };
  } catch (error) {
    log.error('[ApiHandlers] Failed to generate pairing code:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
});

safeHandle('api:cancelPairing', () => {
  const apiServer = getApiServer();
  apiServer.pairingManager.cancelPairing();
  return { success: true };
});

safeHandle('api:getPairedDevices', () => {
  const apiServer = getApiServer();
  const devices = apiServer.pairingManager.getAllDevices();
  return devices.map(d => ({
    id: d.id,
    name: d.name,
    platform: d.platform,
    canControl: d.canControl,
    canModify: d.canModify,
    createdAt: d.createdAt.toISOString(),
    lastUsedAt: d.lastUsedAt.toISOString(),
  }));
});

ipcMain.handle('api:unpairDevice', (_, deviceId: string) => {
  try {
    const apiServer = getApiServer();
    const success = apiServer.unpairDevice(deviceId);
    return { success };
  } catch (error) {
    log.error('[ApiHandlers] Failed to unpair device:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
});

ipcMain.handle('api:updateDevicePermissions', (_, deviceId: string, permissions: { canControl?: boolean; canModify?: boolean }) => {
  try {
    const apiServer = getApiServer();
    const success = apiServer.pairingManager.updateDevicePermissions(deviceId, permissions);
    return { success };
  } catch (error) {
    log.error('[ApiHandlers] Failed to update device permissions:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
});

safeHandle('api:hasPairingCode', () => {
  const apiServer = getApiServer();
  return { active: apiServer.pairingManager.hasActivePairingCode() };
});

// ============================================================================
// Claude Desktop IPC Handlers
// ============================================================================

function claudeDesktopExtensionPath(): string | null {
  const file = app.isPackaged
    ? path.join(process.resourcesPath, MCPB_FILE_NAME)
    : path.join(app.getAppPath(), 'dist', 'mcpb', MCPB_FILE_NAME);
  return fs.existsSync(file) ? file : null;
}

let claudeDesktopAccessInstance: ClaudeDesktopAccess | null = null;

function claudeDesktopAccess(): ClaudeDesktopAccess {
  if (!claudeDesktopAccessInstance) {
    const apiServer = getApiServer();
    claudeDesktopAccessInstance = createClaudeDesktopAccess({
      userData: app.getPath('userData'),
      pairing: apiServer.pairingManager,
      api: {
        isRunning: () => apiServer.isRunning,
        port: () => apiServer.port,
        start: () => apiServer.start(),
      },
      unpair: (deviceId) => apiServer.unpairDevice(deviceId),
      extensionPath: claudeDesktopExtensionPath,
    });
    apiServer.on('stopped', () => {
      try {
        claudeDesktopAccessInstance?.onApiStopped();
      } catch (err) {
        log.error('[ClaudeDesktop] Failed to remove the discovery file:', err);
      }
    });
    apiServer.on('deviceUnpaired', () => {
      try {
        claudeDesktopAccessInstance?.onDeviceUnpaired();
      } catch (err) {
        log.error('[ClaudeDesktop] Failed to remove the extension files after an unpair:', err);
      }
    });
    apiServer.on('started', ({ port }: { port: number }) => {
      try {
        claudeDesktopAccessInstance?.onApiStarted(port);
      } catch (err) {
        log.error('[ClaudeDesktop] Failed to refresh the discovery file:', err);
      }
    });
  }
  return claudeDesktopAccessInstance;
}

registerClaudeDesktopIpc({
  handle: (channel, handler) => safeHandle(channel, handler),
  access: claudeDesktopAccess,
  extensionPath: claudeDesktopExtensionPath,
  openPath: (file) => shell.openPath(file),
  chooseSavePath: async (defaultName) => {
    const options = { defaultPath: defaultName, filters: [{ name: 'Claude Desktop Extension', extensions: ['mcpb'] }] };
    const choice = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    return choice.canceled || !choice.filePath ? null : choice.filePath;
  },
});

// ============================================================================
// Remote Hosting (Relay) IPC Handlers
// ============================================================================

safeHandle('relay:getStatus', () => getRelayClient().getStatus());

safeHandle('relay:enable', () => {
  getRelayClient().enable();
  return getRelayClient().getStatus();
});

safeHandle('relay:disable', () => {
  getRelayClient().disable();
  return getRelayClient().getStatus();
});

safeHandle('relay:setUrl', (url: string) => {
  getRelayClient().setRelayUrl(url);
  return getRelayClient().getStatus();
});

safeHandle('relay:generateLinkCode', async (machineName: string) => {
  return getRelayClient().generateLinkCode(machineName);
});

safeHandle('relay:setKeepAwake', (on: boolean) => {
  getRelayClient().setKeepAwake(on);
  return getRelayClient().getStatus();
});

safeHandle('relay:getPendingOwner', () => getRelayClient().getPendingOwner());

safeHandle('relay:confirmOwner', (userId: string) => {
  getRelayClient().confirmOwner(userId);
  return getRelayClient().getStatus();
});

safeHandle('relay:rejectOwner', () => {
  getRelayClient().rejectOwner();
  return getRelayClient().getStatus();
});

// --- session sharing (M5.2) ---

safeHandle(
  'relay:createShare',
  async (input: {
    sessionId: string;
    expectedGithubLogin: string | null;
    role: 'viewer' | 'operator';
    grantTtlSeconds: number;
    inviteTtlSeconds: number;
  }) => getRelayClient().createShareInvite(input),
);

safeHandle('relay:approveShare', (grantId: string, sessionIds?: string[]) => {
  getRelayClient().approveGrant(grantId, sessionIds);
  return getRelayClient().getStatus();
});

safeHandle('relay:denyShare', (grantId: string) => {
  getRelayClient().denyGrant(grantId);
  return getRelayClient().getStatus();
});

safeHandle('relay:revokeShare', (grantId: string) => {
  getRelayClient().revokeGrant(grantId);
  return getRelayClient().getStatus();
});

safeHandle('relay:listShares', () => getRelayClient().listShares());

// ============================================================================
// Editor Integration IPC Handlers
// ============================================================================

safeHandle('editor:open', async (filePath: string, line?: number, column?: number) => {
  const preferredEditor = prefsRepo.getPreference('preferredEditor') as EditorType | null;
  return openInEditor(filePath, line ?? 1, column ?? 1, preferredEditor ?? undefined);
});

safeHandle('editor:detectAvailable', async () => {
  return detectAvailableEditors();
});

safeHandle('providers:detect', async () => {
  return detectProviders();
});

// Run a provider's install command in a visible pty the renderer attaches a
// Terminal to (Settings → Providers "Install" button / launch-failure
// banner). Validation + orchestration live in provider-install.ts.
safeHandle('providers:run-install', (providerId: unknown, confirmedCommand: unknown) =>
  startProviderInstall(ptyManager, providerId, confirmedCommand));

safeHandle('providers:cancel-install', (ptyId: unknown) =>
  cancelProviderInstall(ptyManager, ptyId));

// Provider API-key vault (#99). Keys go in and are tested; they are never
// returned to the renderer. IPC is a trust boundary — validate argument
// types at runtime rather than relying on the preload's TS types.
function requireIpcString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}
safeHandle('vault:list', async () => {
  return keyVault.listVaultStatuses();
});
safeHandle('vault:setKey', async (providerId: unknown, key: unknown) => {
  keyVault.setKey(requireIpcString(providerId, 'providerId'), requireIpcString(key, 'key'));
});
safeHandle('vault:deleteKey', async (providerId: unknown) => {
  keyVault.deleteKey(requireIpcString(providerId, 'providerId'));
});
safeHandle('vault:setUseKey', async (providerId: unknown, use: unknown) => {
  if (typeof use !== 'boolean') {
    throw new Error('Invalid use flag');
  }
  keyVault.setUseKey(requireIpcString(providerId, 'providerId'), use);
});
safeHandle('vault:testKey', async (providerId: unknown) => {
  return keyVault.testKey(requireIpcString(providerId, 'providerId'));
});

// Arena mode (#100). Two-phase: 'start' only creates the run so the renderer
// can subscribe with the run id; 'launch' then spawns the contestants.
safeHandle('arena:start', async (prompt: string, contestants: string[], workingDir?: string | null) => {
  if (!prompt?.trim() || !Array.isArray(contestants) || contestants.length === 0) {
    throw new Error('Arena run needs a prompt and at least one contestant');
  }
  // Optional project scoping: contestants spawn inside this folder. Checked
  // up front so a stale group dir fails the run before any rows are created.
  let dir: string | null = null;
  if (typeof workingDir === 'string' && workingDir.trim()) {
    dir = workingDir.trim();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`Arena working directory does not exist: ${dir}`);
    }
  }
  return arenaEngine.prepare(prompt, Array.from(new Set(contestants)), dir);
});
safeHandle('arena:launch', async (runId: string) => {
  arenaEngine.launch(runId);
});
// Follow-up round: same two-phase contract — 'followUp' creates the new
// round's rows (resuming each contestant's CLI session), 'launch' spawns.
safeHandle('arena:followUp', async (runId: string, prompt: string) => {
  const trimmed = prompt?.trim();
  if (!runId || !trimmed) {
    throw new Error('Arena follow-up needs a run id and a prompt');
  }
  return arenaEngine.prepareFollowUp(runId, trimmed);
});
safeHandle('arena:cancel', async (runId: string) => {
  arenaEngine.cancelRun(runId);
});
safeHandle('arena:listRuns', async () => {
  return arenaRepo.listRuns();
});
safeHandle('arena:getRun', async (id: string) => {
  return arenaRepo.getRun(id);
});

safeHandle('editor:getOptions', () => {
  return getEditorOptions();
});

function getLocalAddresses(): string[] {
  const { networkInterfaces } = require('os');
  const addresses: string[] = [];
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const nets = interfaces[name];
    if (!nets) continue;
    for (const net of nets) {
      if (net.internal) continue;
      if (net.family === 'IPv4') {
        addresses.push(net.address);
      }
    }
  }
  // Prioritize 192.168.x.x (typical LAN) over 172.x.x (often Docker/WSL/Hyper-V) and 10.x.x
  return addresses.sort((a, b) => {
    const score = (ip: string) => {
      if (ip.startsWith('192.168.')) return 0;
      if (ip.startsWith('10.')) return 1;
      if (ip.startsWith('172.')) return 2;
      return 3;
    };
    return score(a) - score(b);
  });
}

app.whenReady().then(() => {
  createWindow();
  startOutputWatchdog();
  const distroDir = crewDistroDirFor(process.platform, process.env.LOCALAPPDATA, app.getPath('userData'));
  void removeLegacyCrewFiles({
    dirs: crewLeftoverDirs(app.getPath('userData')),
    distroDir,
    getPref: (key) => prefsRepo.getPreference(key),
    setPref: (key, value) => prefsRepo.setPreference(key, value),
    unregisterDistro: distroDir ? () => unregisterBodhiCrew(distroDir) : undefined,
    confirm: async (present) => {
      const { response } = await dialog.showMessageBox({
        type: 'question',
        message: "Delete Crew's old files?",
        detail: `Crew is no longer part of Bodhilander. Its ${describeCrewLeftovers(present, distroDir)} are still on this computer:\n\n${present.join('\n')}\n\nCopy anything you need before deleting.`,
        buttons: ['Delete', 'Ask me later', 'Keep them'],
        defaultId: 1,
        cancelId: 1,
      });
      return (['delete', 'later', 'keep'] as const)[response] ?? 'later';
    },
    notifyGaveUp: (left) =>
      new Notification({
        title: "Some of Crew's old files are still here",
        body: `Bodhilander couldn't remove them. Delete them yourself: ${left.join(', ')}`,
      }).show(),
  }).catch((error) => log.warn('[Main] Crew cleanup failed:', error));
  // The run engine drives itself from here: a timer that advances every
  // active run on its cadence, so no one has to type step/watch/answer. It
  // spawns nothing on its own -- only runs that were armed -- and never
  // answers a permission prompt, which is the inbox's job (CO-722).
  try {
    startRunLoopService();
    // The auto-drive watcher starts alongside it but does nothing until a person
    // turns auto-drive on in Settings (CO-722 Workstream B). Its own try/catch
    // above the loop's would swallow the loop's failure, so keep them separate.
    startBoardWatcherService();
  } catch (error) {
    // A loop that fails to start must not take the app down with it: the app
    // is a session manager first, and the engine ships behind it.
    log.error('[Main] Failed to start the run loop:', error);
  }
  // Temp expiry and transcript retention do not depend on the engine, so they start whether or not it did.
  try {
    startCleanupService();
  } catch (error) {
    log.error('[Main] Failed to start storage cleanup:', error);
  }
}).catch((error) => {
  log.error('[Main] Failed to initialize app:', error);
});

// BDHLNDR-44: recover from renderer/GPU process crashes instead of leaving
// the window blank. Bounded against a crash→reload storm: at most
// MAX_PROCESS_RELOADS within RELOAD_WINDOW_MS, then stop and just log.
const MAX_PROCESS_RELOADS = 3;
const RELOAD_WINDOW_MS = 60_000;
let processReloadTimes: number[] = [];

function recoverWindowAfterCrash(reason: string): void {
  const now = Date.now();
  processReloadTimes = processReloadTimes.filter((t) => now - t < RELOAD_WINDOW_MS);
  if (processReloadTimes.length >= MAX_PROCESS_RELOADS) {
    log.error(
      `[Main] Skipping recovery after ${reason} — ${processReloadTimes.length} ` +
        `reloads within ${RELOAD_WINDOW_MS}ms (reload-storm guard)`
    );
    return;
  }
  processReloadTimes.push(now);

  if (mainWindow && !mainWindow.isDestroyed()) {
    log.warn(`[Main] Recovering UI after ${reason} — reloading main window`);
    try {
      mainWindow.webContents.reload();
    } catch (e) {
      log.error('[Main] Reload after crash failed:', e);
    }
  } else if (app.isReady()) {
    log.warn(`[Main] Recovering after ${reason} — recreating main window`);
    createWindow();
  }
}

// Handle render process crashes (if any child window crashes)
app.on('render-process-gone', (event, webContents, details) => {
  log.error('[Main] Render process gone:', details.reason, details.exitCode);
  // 'clean-exit'/'killed' are intentional teardown (quit, manual kill) — don't
  // fight those. Anything else (crashed/oom/abnormal-exit/launch-failed) left
  // the renderer dead → reload so the user isn't staring at a blank window.
  if (details.reason === 'clean-exit' || details.reason === 'killed') return;
  recoverWindowAfterCrash(`render-process-gone (${details.reason})`);
});

// Handle child process crashes
app.on('child-process-gone', (event, details) => {
  log.error('[Main] Child process gone:', details.type, details.reason, details.exitCode);
  // Electron auto-relaunches the GPU process, but on macOS the renderer is
  // often left blank/unresponsive afterwards — reload so it re-establishes
  // its GPU channel and re-paints. (Bounded by the reload-storm guard.)
  if (details.type === 'GPU' && details.reason !== 'clean-exit') {
    recoverWindowAfterCrash('GPU process crash');
  }
});

// Renderer error forwarding — renderer calls this via IPC so errors land in the log file
safeHandle('log:error', (source: string, message: string, stack?: string) => {
  log.error(`[Renderer:${source}]`, message);
  if (stack) log.error(`[Renderer:${source}] Stack:`, stack);
});

safeHandle('log:warn', (source: string, message: string) => {
  log.warn(`[Renderer:${source}]`, message);
});

// Expose log file path and crash dump directory so user can find them
safeHandle('log:getPaths', () => {
  return {
    logFile: log.transports.file.getFile()?.path || null,
    crashDumps: app.getPath('crashDumps'),
  };
});

app.on('window-all-closed', () => {
  // On macOS, apps typically stay open until explicitly quit
  // For other platforms, only quit if not using close-to-tray
  if (process.platform !== 'darwin') {
    const closeToTray = prefsRepo.getPreference('closeToTray');
    if (closeToTray === 'false') {
      app.quit();
    }
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  } else {
    mainWindow.show();
  }
});

// Set synchronously at the top of the handler (not inside forceExit, which may
// not fire for up to QUIT_CLEANUP_BUDGET_MS) so a second before-quit within that
// window — e.g. a tray-quit racing quitAndInstall — can't start a second
// concurrent teardown and double-run killAll/closeDatabase/etc.
let shuttingDown = false;

// Squirrel.Mac's ShipIt cancels an in-progress update with "App Still Running
// Error" (Code=-9) if this process is still alive shortly after quitAndInstall,
// so macOS auto-updates downloaded but never installed (issue #133). The
// teardown below can hang on a wedged native worker, so it MUST NOT gate the
// process exit — runGuardedShutdown force-exits within the budget regardless.
// The budget lives in ./quit-cleanup; better-sqlite3 WAL is crash-safe.

// After arming a pending macOS update install on quit, give electron-updater /
// Squirrel this long to take over the process exit before we hard-exit anyway,
// so a wedged install handoff can never strand the app running.
const UPDATE_INSTALL_FALLBACK_MS = 3000;

app.on('before-quit', (event) => {
  if (shuttingDown) return;
  shuttingDown = true;

  event.preventDefault();
  markAppQuitting();

  // A cleanup pass partway through a folder gets a moment to stop before the database closes.
  let cleanupStopped: Promise<void> = Promise.resolve();
  runGuardedShutdown({
    budgetMs: QUIT_CLEANUP_BUDGET_MS,
    log: (msg) => log.info(msg),
    // Hard exit guarantees the PID is gone for ShipIt; ShipIt handles the
    // post-install relaunch itself, so app.quit() vs app.exit() is moot here.
    // On the timeout path this also cuts off any teardown still in flight —
    // notably ptyManager.killAll(), so child terminals may be orphaned to the
    // OS. That's an accepted tradeoff: a stuck teardown blocking the update
    // forever is worse, and the OS reaps orphaned PTYs on session end.
    //
    // EXCEPTION: a plain app.exit(0) skips electron-updater's
    // autoInstallOnAppQuit, so a downloaded macOS update that the user didn't
    // "Restart Now" into never installs — it loops in pending/ forever. When one
    // is staged, arm Squirrel's install (mirroring the Restart-Now path) and let
    // electron-updater manage the quit + relaunch, with a hard-exit fallback so a
    // wedged handoff can't leave the app alive.
    forceExit: () => {
      if (hasPendingMacUpdate()) {
        // Arm the hard-exit fallback FIRST, so even a synchronously-throwing
        // quitAndInstall (e.g. the staged file was removed) can't strand the
        // app running — the timer still fires. Then hand off to electron-updater.
        setTimeout(() => app.exit(0), UPDATE_INSTALL_FALLBACK_MS).unref?.();
        try {
          armPendingMacUpdateInstall();
        } catch (e) {
          log.error('[quit] arming macOS update install failed; hard-exiting now', e);
          app.exit(0);
        }
        return;
      }
      app.exit(0);
    },
    cleanup: () => runQuitCleanup({
      saveHeldRotations,
      killPtys: () => ptyManager.killAll(),
      stopServices: () => {
        trayManager.destroy();
        stateMonitor?.stop();
        try {
          getRelayClient().stop();
        } catch (e) {
          log.error('Error stopping relay client on quit:', e);
        }
        stopBoardWatcherService();
        stopRunLoopService();
        cleanupStopped = stopCleanupService();
        try {
          claudeDesktopAccessInstance?.onApiStopped();
        } catch (e) {
          log.error('Error removing the Claude Desktop discovery file on quit:', e);
        }
      },
      settleServices: () => cleanupStopped,
      closeDatabase,
      logError: (message, err) => log.error(message, err),
    }),
  });
});
