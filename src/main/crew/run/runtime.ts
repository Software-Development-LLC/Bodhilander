/**
 * The document and screenshot runtime runs share: a Crew-owned Python venv
 * with the document libraries and Playwright, and a pinned headless Chromium.
 * Built once, and rebuilt only when the pins change or the venv breaks.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface ChromiumPin {
  revision: string;
  version: string;
  files: Record<string, { url: string; sha256: string }>;
}

export interface RuntimePins {
  python: Record<string, string>;
  chromium: ChromiumPin;
  /** requirements.txt: every package, dependencies included, with its hashes. */
  lock: string;
}

export class RuntimeUnavailable extends Error {
  constructor(message: string, readonly kind: 'python' | 'repair') {
    super(message);
  }
}

/** userData's entry for the runtime; runs read it and never write it. */
export const CREW_RUNTIME = 'crew-runtime';

export interface RuntimePaths {
  root: string;
  bin: string;
  python: string;
  browsers: string;
  marker: string;
  requirements: string;
}

export function runtimePaths(root: string, join: (...p: string[]) => string = path.join): RuntimePaths {
  return { root, bin: join(root, 'venv', 'bin'), python: join(root, 'venv', 'bin', 'python'), browsers: join(root, 'ms-playwright'), marker: join(root, 'ready.json'), requirements: join(root, 'requirements.txt') };
}

/** What the marker holds: the runtime is current only while this matches. */
export const runtimeMarker = (pins: RuntimePins): string => JSON.stringify({ python: pins.python, chromium: pins.chromium.revision, lock: createHash('sha256').update(pins.lock).digest('hex') });

const MODULES: Record<string, string> = { 'python-docx': 'docx', 'python-pptx': 'pptx' };
export const importCheck = (pins: RuntimePins): string => `import ${Object.keys(pins.python).map((p) => MODULES[p] ?? p.replace(/-/g, '_')).join(', ')}`;
export const pipArgs = (requirements: string): string[] => ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-q', '--require-hashes', '--no-deps', '--only-binary', ':all:', '-r', requirements];

const pkg = (name: string): string => name.toLowerCase().replaceAll(/[-_.]+/g, '-');

/** Throws unless every requirement is an exact pin with a SHA-256, and every top-level pin is in it at its version. */
export function checkPythonLock(lock: string, top: Record<string, string>): void {
  const pinned = new Map<string, string>();
  const lines = lock.replaceAll(/\\\r?\n/g, ' ').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  for (const line of lines) {
    const m = /^([A-Za-z0-9][\w.-]*)==([\w.]+)(?:\s|$)(.*)$/.exec(line);
    if (!m || !/--hash=sha256:[0-9a-f]{64}\b/.test(m[3])) throw new Error(`requirements.txt has a line without a pinned hash: ${line.slice(0, 80)}`);
    pinned.set(pkg(m[1]), m[2]);
  }
  for (const [name, version] of Object.entries(top)) {
    if (pinned.get(pkg(name)) !== version) throw new Error(`requirements.txt does not pin ${name}==${version}`);
  }
}

/** Playwright's own name for the folder it launches the headless shell from. */
export const chromiumDir = (paths: RuntimePaths, pin: ChromiumPin, join: (...p: string[]) => string = path.join): string => join(paths.browsers, `chromium_headless_shell-${pin.revision}`);

export function chromiumPlatform(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux64';
  return null;
}

/** Downloads the pinned zip, refuses it unless its SHA-256 matches, and unpacks it where Playwright looks. */
export const INSTALL_CHROMIUM_PY = String.raw`
import hashlib, os, shutil, stat, sys, urllib.request, zipfile
url, want, dest = sys.argv[1:4]
tmp = dest + '.part'
shutil.rmtree(tmp, ignore_errors=True)
os.makedirs(tmp)
zp = os.path.join(tmp, 'download.zip')
h = hashlib.sha256()
with urllib.request.urlopen(url, timeout=120) as r, open(zp, 'wb') as f:
    for b in iter(lambda: r.read(1 << 20), b''):
        h.update(b)
        f.write(b)
if h.hexdigest() != want:
    sys.exit('chromium sha256 mismatch: ' + h.hexdigest())
root = os.path.realpath(tmp)
def inside(p):
    return (os.path.normpath(p) + os.sep).startswith(root + os.sep)
with zipfile.ZipFile(zp) as z:
    for i in z.infolist():
        mode = (i.external_attr >> 16) & 0xFFFF
        out = os.path.join(root, i.filename)
        if os.path.isabs(i.filename) or not inside(out):
            sys.exit('zip entry leaves the folder: ' + i.filename)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        if not inside(os.path.realpath(os.path.dirname(out))):
            sys.exit('zip entry leaves the folder: ' + i.filename)
        if stat.S_ISLNK(mode):
            target = z.read(i).decode()
            if os.path.isabs(target) or not inside(os.path.join(os.path.dirname(out), target)):
                sys.exit('zip link leaves the folder: ' + i.filename)
            os.symlink(target, out)
        elif i.is_dir():
            os.makedirs(out, exist_ok=True)
        else:
            with z.open(i) as s, open(out, 'wb') as d:
                shutil.copyfileobj(s, d)
            if mode & 0o777:
                os.chmod(out, mode & 0o777)
os.remove(zp)
for m in ('INSTALLATION_COMPLETE', 'DEPENDENCIES_VALIDATED'):
    open(os.path.join(tmp, m), 'w').close()
shutil.rmtree(dest, ignore_errors=True)
os.rename(tmp, dest)
`;

export type RuntimeExec = (cmd: string, args: string[], env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Where a Mac's python3 may live; the system stub counts only when the developer tools are installed, so it never prompts. */
export const MAC_PYTHONS = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/Library/Frameworks/Python.framework/Versions/Current/bin/python3', '/usr/bin/python3'];
const PYTHON_OK = 'import sys, venv, ensurepip; sys.exit(0 if sys.version_info >= (3, 11) else 1)';

export async function findPython(exec: RuntimeExec, candidates: readonly string[], exists: (p: string) => boolean): Promise<string | null> {
  for (const py of candidates) {
    if (!exists(py)) continue;
    if (py === '/usr/bin/python3' && (await exec('/usr/bin/xcode-select', ['-p'])).code !== 0) continue;
    if ((await exec(py, ['-c', PYTHON_OK])).code === 0) return py;
  }
  return null;
}

export interface MacRuntimeDeps {
  root: string;
  pins: RuntimePins;
  exec: RuntimeExec;
  platform: NodeJS.Platform;
  arch: string;
  pythons?: readonly string[];
  log?(line: string): void;
  /** A background build failed; told once per distinct reason. */
  onFailure?(err: RuntimeUnavailable): void;
  now?(): number;
}

/** How long a failed background build waits before a run starts another. */
export const RUNTIME_RETRY_MS = 10 * 60_000;

const firstLine = (s: string): string => s.trim().split('\n').pop() ?? '';

/** The Mac runtime under userData. `ensure` builds it at most once at a time, and returns at once when it is current. */
export class MacRuntime {
  private building: Promise<RuntimePaths> | null = null;
  private failedAt = Number.NEGATIVE_INFINITY;
  private failure: string | null = null;
  readonly paths: RuntimePaths;

  constructor(private readonly deps: MacRuntimeDeps) {
    this.paths = runtimePaths(deps.root);
  }

  current(): boolean {
    try {
      return fs.readFileSync(this.paths.marker, 'utf8') === runtimeMarker(this.deps.pins) && fs.existsSync(this.paths.python) && fs.existsSync(chromiumDir(this.paths, this.deps.pins.chromium));
    } catch {
      return false;
    }
  }

  ensure(): Promise<RuntimePaths> {
    if (this.current()) return Promise.resolve(this.paths);
    this.building ??= this.build().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  /** The runtime when it is current; otherwise null, with a build started in the background. A run never waits on it. */
  ready(): RuntimePaths | null {
    if (this.current()) return this.paths;
    const now = this.deps.now?.() ?? Date.now();
    if (this.building === null && now - this.failedAt >= RUNTIME_RETRY_MS) {
      this.ensure().then(
        () => {
          this.failure = null;
        },
        (err: unknown) => {
          this.failedAt = this.deps.now?.() ?? Date.now();
          const failed = err instanceof RuntimeUnavailable ? err : new RuntimeUnavailable((err as Error).message, 'repair');
          if (failed.message !== this.failure) this.deps.onFailure?.(failed);
          this.failure = failed.message;
        },
      );
    }
    return null;
  }

  private async step(what: string, cmd: string, args: string[], env?: Record<string, string>): Promise<void> {
    this.deps.log?.(`[Crew] runtime: ${what}`);
    const r = await this.deps.exec(cmd, args, env);
    if (r.code !== 0) throw new RuntimeUnavailable(`${what} failed: ${firstLine(r.stderr || r.stdout)}`, 'repair');
  }

  private async build(): Promise<RuntimePaths> {
    const { pins, exec } = this.deps;
    const platform = chromiumPlatform(this.deps.platform, this.deps.arch);
    const file = platform ? pins.chromium.files[platform] : undefined;
    if (!file) throw new RuntimeUnavailable(`no pinned Chromium for ${this.deps.platform}-${this.deps.arch}`, 'repair');
    const python = await findPython(exec, this.deps.pythons ?? MAC_PYTHONS, fs.existsSync);
    if (!python) throw new RuntimeUnavailable('python3 (3.11 or later) is not installed', 'python');
    const p = this.paths;
    fs.mkdirSync(p.root, { recursive: true, mode: 0o755 });
    fs.rmSync(p.marker, { force: true });
    fs.rmSync(path.dirname(p.bin), { recursive: true, force: true });
    await this.step('creating the venv', python, ['-m', 'venv', path.dirname(p.bin)]);
    fs.writeFileSync(p.requirements, pins.lock);
    await this.step('installing the document libraries', p.python, pipArgs(p.requirements));
    fs.mkdirSync(p.browsers, { recursive: true });
    if (!fs.existsSync(chromiumDir(p, pins.chromium))) await this.step('installing Chromium', p.python, ['-I', '-c', INSTALL_CHROMIUM_PY, file.url, file.sha256, chromiumDir(p, pins.chromium)]);
    await this.step('checking the libraries', p.python, ['-I', '-c', importCheck(pins)]);
    fs.writeFileSync(p.marker, runtimeMarker(pins));
    return p;
  }
}
