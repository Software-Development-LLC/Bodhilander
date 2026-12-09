/**
 * The per-run `--settings` file: the sandbox that binds Bash, and the
 * permission rules that hold the file tools, which run outside it.
 */
import * as path from 'path';
import { KNOWLEDGE_DIR } from '../knowledge';
import { CREW_TOOL_NAMES, type RunScope } from '../protocol';
import { trimTrailingSlashes } from '../protocol-parse';
import { APPROVE_SERVER, TOOLS_SERVER } from './mcp-config';
import { cwdFor, docsPluginDir, pluginDir, type HirePaths } from './scope';

export interface SandboxInput {
  paths: HirePaths;
  scope: RunScope;
  /** The hire's account config dir; never readable or writable by a run. */
  configDir: string;
  /** Every Claude account config dir on this machine. */
  accountDirs: readonly string[];
  /** Bodhilander's userData; everything in it but the hire's folder is denied. */
  userData: string;
  /** The other entries of userData and of `<userData>/crew`, listed by the caller. */
  userDataEntries: readonly string[];
  crewEntries: readonly string[];
  home: string;
  /** The run's gateway sockets, and the socket root denied to writes. */
  sockets: readonly string[];
  socketRoot: string;
  allowedDomains: readonly string[];
  /** The hire's repo clones, readable and (on an owner run) writable. */
  clones?: readonly string[];
  /** The app bundle, the shim and `claude`'s own directory; re-opened when a default deny covers them. */
  reopen?: readonly string[];
  /** The entries of a directory, for the file tools' per-level denies. */
  listDir?(dir: string): readonly string[];
  /**
   * Whether a listed entry matches a path segment regardless of case; macOS by default.
   * On a case-sensitive volume a wrong fold still fails closed: the next level is
   * listed under the path's own spelling, finds nothing, and the run is refused.
   */
  foldCase?: boolean;
  /** The Crew runtime folder (the Python venv): readable by every run, writable by none. */
  runtime?: string;
  /** A build run: it reads and writes its own folder only, and reaches the package registries. `cwd` is under `dir`. */
  build?: { dir: string; cwd?: string };
}

export interface RunSettings {
  autoMemoryEnabled: false;
  permissions: { allow: string[]; deny: string[] };
  sandbox: {
    enabled: true;
    allowUnsandboxedCommands: false;
    failIfUnavailable: true;
    autoAllowBashIfSandboxed: true;
    enableWeakerNetworkIsolation: true;
    filesystem: { allowWrite: string[]; allowRead: string[]; denyRead: string[]; denyWrite: string[] };
    network: { allowedDomains: string[]; allowUnixSockets: string[]; allowLocalBinding?: true };
  };
  enabledPlugins?: Record<string, boolean>;
}

/**
 * The package registries a build's installs need; chat runs reach none, and GitHub is reached only through the gateway.
 * Known risk: what a registry returns (a package's readme, say) never passes the taint check, so a build's write
 * token is narrowed to the build's one repo instead.
 */
export const BUILD_NETWORK_ALLOWLIST: readonly string[] = [
  'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'proxy.golang.org', 'sum.golang.org', 'api.nuget.org',
];
/** A build pushes branches, but never rewrites a remote's history. */
export const FORCE_PUSH_RULES: readonly string[] = [
  'Bash(git push --force:*)', 'Bash(git push -f:*)', 'Bash(git push --force-with-lease:*)',
  'Bash(git push * --force*)', 'Bash(git push * -f)', 'Bash(git push * -f *)', 'Bash(git push * +*)', 'Bash(git push +*)',
];
/** Tools team-up needs to split a build's work, which a chat run would raise a card for. */
export const BUILD_TOOLS: readonly string[] = ['Agent', 'Task', 'TodoWrite', 'Skill', 'Workflow'];

// Credential stores under home that no run may read, whoever asked for it.
const HOME_SECRETS = [
  '.ssh', '.aws', '.azure', '.config/gcloud', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube', '.npmrc', '.git-credentials',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Safari', 'Library/Cookies',
];

export const MAC_USERS = '/Users';
const MAC_VOLUMES = '/Volumes';
const MAC_DATA = '/System/Volumes/Data';
/**
 * /Users and /Volumes are firmlinks into the Data volume. Every file-tool read and
 * write deny under either is written in both spellings, so nothing relies on Claude
 * Code mapping one onto the other.
 */
const MAC_FIRMLINKS = [MAC_USERS, MAC_VOLUMES];
export const MAC_USERS_SPELLINGS = [MAC_USERS, `${MAC_DATA}${MAC_USERS}`];
export const MAC_DEFAULT_DENY = [...MAC_USERS_SPELLINGS, MAC_VOLUMES];

const FILE_WRITERS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const FILE_READERS = ['Read', 'Glob', 'Grep'];

const rulePath = (p: string): string => `/${trimTrailingSlashes(p)}`;
const readRules = (p: string): string[] => FILE_READERS.flatMap((t) => [`${t}(${rulePath(p)})`, `${t}(${rulePath(p)}/**)`]);
const writeRules = (p: string): string[] => FILE_WRITERS.flatMap((t) => [`${t}(${rulePath(p)})`, `${t}(${rulePath(p)}/**)`]);

/** The Crew tools that check scope, taint and recipients themselves, so they need no permission card. */
export const SELF_CHECKED_TOOLS = CREW_TOOL_NAMES;

/** The self-checked Crew tools, request_approval (it only records words), and the file tools' reads of the hire's skills. */
export function runAllow(skills: string): string[] {
  return [...SELF_CHECKED_TOOLS.map((t) => `mcp__${TOOLS_SERVER}__${t}`), `mcp__${APPROVE_SERVER}__request_approval`, ...readRules(skills)];
}

export const isUnder = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);

/** A level matched only by folding case: the path through it as userData spells it, and as the disk does. */
interface Fold { from: string; to: string }

/** Each path, its on-disk spelling below the deepest fold over it, and the Data-volume spelling of each under a firmlink. */
function withSpellings(paths: readonly string[], folds: readonly Fold[]): string[] {
  return [...new Set(paths.flatMap((p) => {
    const fold = [...folds].reverse().find((f) => isUnder(p, f.from));
    const local = fold ? [p, `${fold.to}${p.slice(fold.from.length)}`] : [p];
    return local.flatMap((q) => (MAC_FIRMLINKS.some((f) => isUnder(q, f)) ? [q, `${MAC_DATA}${q}`] : [q]));
  }))];
}

const levelRefused = (level: string, next: string): Error => new Error(`the listing of ${level} does not hold ${next}, so its denies cannot be written`);

/** Claude Code's `projects/` entry name for a cwd. */
export function projectsEntry(configDir: string, cwd: string): string {
  return path.join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

/** The paths no run may write, because they configure the next run. */
export function steeringPaths(paths: HirePaths): string[] {
  return [paths.root, paths.owner, paths.circle].flatMap((dir) => [path.join(dir, '.claude'), path.join(dir, 'CLAUDE.md')])
    .concat(knowledgeDirs(paths, path.join), paths.skills, paths.run, paths.shell, paths.ghConfig, paths.git, paths.mirrors, pluginDir(paths), docsPluginDir(paths));
}

/** The run's product knowledge, one per cwd: read with the cwd, never written. */
export function knowledgeDirs(paths: Pick<HirePaths, 'owner' | 'circle'>, join: (...p: string[]) => string): string[] {
  return [join(paths.owner, KNOWLEDGE_DIR), join(paths.circle, KNOWLEDGE_DIR)];
}

/** Claude Code reads CLAUDE.md and .claude/ in the cwd and every folder above it, so each level inside the build folder is steering. */
export function buildSteeringPaths(build: { dir: string; cwd?: string }): string[] {
  const cwd = build.cwd ?? build.dir;
  if (!isUnder(cwd, build.dir)) throw new Error(`the build's cwd must be inside its folder: ${cwd}`);
  const levels = [build.dir];
  for (const step of path.relative(build.dir, cwd).split(path.sep).filter(Boolean)) levels.push(path.join(levels[levels.length - 1], step));
  return levels.flatMap((dir) => [path.join(dir, '.claude'), path.join(dir, 'CLAUDE.md')]);
}

function assertAbsolute(label: string, p: string): void {
  if (!path.isAbsolute(p)) throw new Error(`${label} must be absolute: ${p}`);
}

/** The denies kept by name whatever the default: accounts, the keychain, credential stores, other hires, the rest of userData. */
export function namedDenyRead(input: SandboxInput): string[] {
  const { paths } = input;
  const crewDir = path.join(input.userData, 'crew');
  const keychains = path.join(input.home, 'Library', 'Keychains');
  const otherHires = input.crewEntries.map((n) => path.join(crewDir, n)).filter((p) => p !== paths.root);
  const otherUserData = input.userDataEntries.filter((n) => n !== 'crew').map((n) => path.join(input.userData, n)).filter((p) => p !== input.runtime);
  const accounts = [...new Set([input.configDir, ...input.accountDirs])];
  const scoped = input.scope === 'circle' ? [paths.owner, projectsEntry(input.configDir, paths.owner)] : [];
  const secrets = HOME_SECRETS.map((p) => path.join(input.home, p));
  return [...new Set([...accounts, keychains, ...secrets, ...otherHires, ...otherUserData, ...scoped])];
}

/** Whether send_file may hand this resolved path on: refused under any named deny. */
export function namedDenyCovers(input: SandboxInput, resolved: string): boolean {
  return namedDenyRead(input).some((d) => isUnder(resolved, d));
}

function scopeRoots(input: SandboxInput): string[] {
  if (input.build) return [input.build.dir];
  const clones = [...(input.clones ?? [])];
  return input.scope === 'circle' ? [input.paths.circle, ...clones] : [input.paths.owner, input.paths.circle, ...clones];
}

/** What send_file may read for this run: the scope's roots, from the scope's cwd, minus every named deny. */
export function sendFileAccess(input: SandboxInput): { cwd: string; roots: string[]; denied(resolved: string): boolean } {
  const build = input.build;
  return { cwd: build ? (build.cwd ?? build.dir) : cwdFor(input.paths, input.scope), roots: scopeRoots(input), denied: (p) => namedDenyCovers(input, p) };
}

/** What Bash may read under the default deny: the scope's roots, the hire's own run inputs, and the app and `claude` where a deny covers them. */
export function macAllowRead(input: SandboxInput): string[] {
  const { paths } = input;
  const reopen = (input.reopen ?? []).filter((p) => MAC_DEFAULT_DENY.some((d) => isUnder(p, d)));
  const mirrors = input.scope === 'circle' ? [] : [paths.mirrors];
  const plugin = [pluginDir(paths), docsPluginDir(paths)];
  const runtime = input.runtime ? [input.runtime] : [];
  return [...new Set([...scopeRoots(input), paths.skills, paths.shell, paths.ghConfig, paths.git, ...mirrors, ...plugin, ...runtime, ...reopen])];
}

/** From /Users down to `<userData>/crew`, every entry but the next step toward the hire is denied to the file tools. */
export function levelDenies(input: SandboxInput): { denies: string[]; folds: Fold[] } {
  const crewDir = path.join(input.userData, 'crew');
  if (!isUnder(crewDir, MAC_USERS)) return { denies: [...MAC_USERS_SPELLINGS], folds: [] };
  if (!input.listDir) throw new Error('the per-level denies need a directory listing');
  const foldCase = input.foldCase ?? process.platform === 'darwin';
  const steps = path.relative(MAC_USERS, input.paths.root).split(path.sep);
  const out: string[] = [];
  const folds: Fold[] = [];
  let level = MAC_USERS;
  let onDisk = MAC_USERS;
  for (const next of steps) {
    const entries = input.listDir(level);
    const step = entries.includes(next) ? next : entries.find((e) => foldCase && e.toLowerCase() === next.toLowerCase());
    if (step === undefined) throw levelRefused(level, next);
    for (const entry of entries) if (entry !== step) out.push(path.join(level, entry));
    level = path.join(level, next);
    onDisk = path.join(onDisk, step);
    if (step !== next) folds.push({ from: level, to: onDisk });
    if (level === input.paths.root) break;
  }
  return { denies: out, folds };
}

export function buildRunSettings(input: SandboxInput): RunSettings {
  for (const [label, p] of [['the config dir', input.configDir], ['userData', input.userData], ['home', input.home], ['the hire folder', input.paths.root]] as const) {
    assertAbsolute(label, p);
  }
  const { paths, scope } = input;
  const named = namedDenyRead(input);
  const allowRead = macAllowRead(input);
  const clash = named.find((d) => allowRead.some((a) => isUnder(d, a)));
  if (clash) throw new Error(`a named deny sits under a re-opened path: ${clash}`);
  const ownerOnly = scope === 'circle' ? [paths.mirrors, paths.repos] : [];
  const denyRead = [...new Set([...MAC_DEFAULT_DENY, ...named, paths.run, paths.drop, ...ownerOnly])];
  const crewDir = path.join(input.userData, 'crew');
  const otherHires = input.crewEntries.map((n) => path.join(crewDir, n)).filter((p) => p !== paths.root);
  const accounts = [...new Set([input.configDir, ...input.accountDirs])];
  const scoped = scope === 'circle' ? [paths.owner, projectsEntry(input.configDir, paths.owner)] : [];
  const build = input.build;
  if (build && !isUnder(build.dir, path.join(paths.root, 'builds'))) throw new Error(`the build folder must be under the hire's builds folder: ${build.dir}`);
  const buildSteering = build ? buildSteeringPaths(build) : [];
  const denyWrite = [...new Set([...accounts, ...otherHires, input.socketRoot, ...steeringPaths(paths), ...buildSteering, ...scoped, ...(input.runtime ? [input.runtime] : [])])];
  const levels = levelDenies(input);
  const fileReadDenies = withSpellings([...named, ...levels.denies, ...MAC_DEFAULT_DENY.filter((d) => !MAC_USERS_SPELLINGS.includes(d)), paths.run, paths.drop, ...ownerOnly], levels.folds);
  return {
    autoMemoryEnabled: false,
    permissions: {
      allow: [...runAllow(paths.skills), ...(build ? [...withSpellings([build.dir], levels.folds).flatMap((d) => FILE_WRITERS.map((t) => `${t}(${rulePath(d)}/**)`)), ...BUILD_TOOLS] : [])],
      deny: [
        ...fileReadDenies.flatMap(readRules),
        ...FILE_READERS.flatMap((t) => [`${t}(//proc/**)`, `${t}(//dev/fd/**)`]),
        ...withSpellings(denyWrite, levels.folds).flatMap(writeRules),
        ...(build ? [...FORCE_PUSH_RULES, ...withSpellings([build.dir], levels.folds).flatMap((d) => FILE_WRITERS.map((t) => `${t}(${rulePath(d)}/**/.github/workflows/**)`))] : []),
      ],
    },
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      enableWeakerNetworkIsolation: true,
      filesystem: { allowWrite: scope === 'circle' && !build ? [paths.circle] : [...scopeRoots(input), paths.drop], allowRead, denyRead, denyWrite },
      network: build
        ? { allowedDomains: [...BUILD_NETWORK_ALLOWLIST], allowUnixSockets: [...input.sockets], allowLocalBinding: true }
        : { allowedDomains: [...input.allowedDomains], allowUnixSockets: [...input.sockets] },
    },
  };
}

/** Builds a run's settings; a failure names the hire and run it was for. */
export function settingsForRun<T>(ids: { hireId: string; runId: string }, build: () => T): T {
  try {
    return build();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`run settings for hire ${ids.hireId}, run ${ids.runId}: ${message}`, { cause: err });
  }
}

export function runSettingsJson(input: SandboxInput): string {
  return JSON.stringify(buildRunSettings(input), null, 2);
}

// ---- WSL2 (bubblewrap inside BodhiCrew) --------------------------------------------------------

const posix = path.posix;

export const WSL_HOME_ROOT = '/home';
export const WSL_CREW_DIR = '/home/crew/.bodhilander/crew';
export const WSL_HIRES_DIR = `${WSL_CREW_DIR}/hires`;
export const WSL_NODE_DIR = `${WSL_CREW_DIR}/node`;
export const WSL_BIN_DIR = `${WSL_CREW_DIR}/bin`;
/** The image's Python venv and Chromium, read by every run. */
export const WSL_RUNTIME_DIR = `${WSL_CREW_DIR}/runtime`;
/** WSL's interop sockets and init, and WSLg's X11, Wayland and PulseAudio sockets. */
export const WSL_HIDDEN = ['/run/WSL', '/init', '/mnt/wslg', '/tmp/.X11-unix'];
/** Every process's environment; the rest of /proc stays readable, as ps, nproc and `<(...)` need it. */
export const WSL_PROC_ENVIRON = '/proc/*/environ';

export function wslHirePaths(hireId: string): HirePaths {
  const root = posix.join(WSL_HIRES_DIR, hireId);
  return {
    root,
    owner: posix.join(root, 'owner'),
    circle: posix.join(root, 'circle'),
    skills: posix.join(root, 'skills'),
    run: posix.join(root, 'run'),
    ghConfig: posix.join(root, 'gh-config'),
    shell: posix.join(root, 'empty-shell'),
    git: posix.join(root, 'git'),
    repos: posix.join(root, 'repos'),
    mirrors: posix.join(root, 'mirrors'),
    drop: posix.join(root, 'git-drop'),
  };
}

export interface WslSandboxInput {
  hireId: string;
  scope: RunScope;
  uid: number;
  /** The hire's account config dir inside the distro, and every other one there. */
  configDir: string;
  accountDirs: readonly string[];
  /** The hire's repo clones; readable and writable on an owner run only. */
  clones: readonly string[];
  /** The run's `/tmp/cr-<uid>/<rd>/` and its private `/tmp/crt-<uid>/<random>/`. */
  runDir: string;
  tmpDir: string;
  /** Entries of each directory from /home down to the hires dir, listed when the settings are written. */
  levels: Readonly<Record<string, readonly string[]>>;
  allowedDomains: readonly string[];
}

export interface WslRunSettings {
  autoMemoryEnabled: false;
  permissions: { allow: string[]; deny: string[] };
  sandbox: {
    enabled: true;
    allowUnsandboxedCommands: false;
    failIfUnavailable: true;
    autoAllowBashIfSandboxed: true;
    enableWeakerNetworkIsolation: true;
    filesystem: { allowRead: string[]; allowWrite: string[]; denyRead: string[]; denyWrite: string[] };
    network: { allowedDomains: string[]; allowAllUnixSockets: true };
  };
}

/** At each level from /home to the hires dir, every entry but the next segment of the hire's path. */
function wslLevelDenies(hireRoot: string, levels: WslSandboxInput['levels']): string[] {
  if (!isUnder(hireRoot, WSL_HOME_ROOT) || hireRoot === WSL_HOME_ROOT) throw new Error(`the hire folder is not under ${WSL_HOME_ROOT}: ${hireRoot}`);
  const out: string[] = [];
  let level = WSL_HOME_ROOT;
  for (const next of posix.relative(WSL_HOME_ROOT, hireRoot).split('/')) {
    const entries = Object.hasOwn(levels, level) ? levels[level] : [];
    if (!entries.includes(next)) throw levelRefused(level, next);
    out.push(...entries.filter((e) => e !== next).map((e) => posix.join(level, e)));
    level = posix.join(level, next);
  }
  return out;
}

/**
 * Reads are denied by default: /home and /mnt whole, with only the run's own
 * paths opened again. allowAllUnixSockets is needed because seccomp can't see
 * socket paths, so isolation comes from what the run can see.
 */
export function buildWslRunSettings(input: WslSandboxInput): WslRunSettings {
  for (const p of [input.configDir, input.runDir, input.tmpDir, ...input.clones]) if (!posix.isAbsolute(p)) throw new Error(`must be absolute: ${p}`);
  const paths = wslHirePaths(input.hireId);
  const sockRoot = socketRootDir(input.uid);
  if (!isUnder(input.runDir, sockRoot)) throw new Error(`the run dir must be under ${sockRoot}: ${input.runDir}`);
  const scoped = input.scope === 'circle' ? [paths.circle] : [paths.owner, paths.circle, ...input.clones];
  const accounts = [...new Set([input.configDir, ...input.accountDirs])];
  const denyRead = [
    WSL_HOME_ROOT, '/mnt', ...WSL_HIDDEN, WSL_PROC_ENVIRON, sockRoot,
    '/tmp/cc-socks', `/tmp/cc-socks-${input.uid}`, posix.join(input.tmpDir, 'cc-socks'),
    ...accounts, ...(input.scope === 'circle' ? [paths.owner, paths.mirrors, paths.repos, ...input.clones] : []),
  ];
  for (const d of denyRead) if (isUnder(input.tmpDir, d)) throw new Error(`the run's TMPDIR sits under a denyRead: ${d}`);
  const drop = input.scope === 'circle' ? [] : [paths.drop];
  const mirrors = input.scope === 'circle' ? [] : [paths.mirrors];
  const plugins = [posix.join(paths.root, 'plugin'), posix.join(paths.root, 'plugin-docs')];
  const allowRead = [...scoped, ...drop, paths.skills, paths.shell, paths.ghConfig, paths.git, ...mirrors, ...plugins, WSL_NODE_DIR, WSL_BIN_DIR, WSL_RUNTIME_DIR, input.runDir];
  const steering = [paths.root, paths.owner, paths.circle].flatMap((d) => [posix.join(d, '.claude'), posix.join(d, 'CLAUDE.md')])
    .concat(knowledgeDirs(paths, posix.join), paths.skills, paths.run, paths.shell, paths.ghConfig, paths.git, paths.mirrors, ...plugins);
  const denyWrite = [...new Set(['/mnt', '/run/WSL', '/init', WSL_NODE_DIR, WSL_BIN_DIR, WSL_RUNTIME_DIR, sockRoot, ...accounts, ...steering])];
  const fileDenies = [...new Set([...wslLevelDenies(paths.root, input.levels), '/mnt', ...WSL_HIDDEN, sockRoot, ...accounts, ...(input.scope === 'circle' ? [paths.owner, paths.mirrors, paths.repos] : []), paths.run, paths.drop])];
  return {
    autoMemoryEnabled: false,
    permissions: {
      allow: runAllow(paths.skills),
      deny: [
        ...fileDenies.flatMap(readRules),
        ...FILE_READERS.flatMap((t) => [`${t}(//proc/**)`, `${t}(//dev/fd/**)`]),
        ...denyWrite.flatMap(writeRules),
      ],
    },
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      enableWeakerNetworkIsolation: true,
      filesystem: { allowRead, allowWrite: [...scoped, ...drop, input.tmpDir], denyRead, denyWrite },
      network: { allowedDomains: [...input.allowedDomains], allowAllUnixSockets: true },
    },
  };
}

export function socketRootDir(uid: number): string {
  return `/tmp/cr-${uid}`;
}
