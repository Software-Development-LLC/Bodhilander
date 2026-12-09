/**
 * Playwright's headless Chromium from the Crew runtime, run as the run's user,
 * writing a PNG into the run's folder. A public page may load only public
 * addresses, and a localhost page only loopback ones, so it never needs a taint.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import { posix } from 'path';
import * as path from 'path';
import type { RunScope } from '../protocol';
import { chromiumDir, runtimePaths, type RuntimeExec, type RuntimePaths, type RuntimePins } from '../run/runtime';
import { asCrew, type WslExec } from '../wsl';
import { cwdFor, hirePaths } from '../run/scope';
import { WSL_RUNTIME_DIR, wslHirePaths } from '../run/sandbox-settings';
import { isLocalUrl } from '../run/use-taint';
import { liveSettings } from '../live-settings';

export const SCREENSHOT_DIR = 'screenshots';
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const LIMITS = { width: [320, 3840], height: [240, 4320] } as const;

export interface ScreenshotRequest {
  url: string;
  width: number;
  height: number;
  local: boolean;
}

export type ScreenshotResult = { ok: true; path: string } | { ok: false; reason: string };
export type Screenshotter = (job: { hireId: string; scope: RunScope }, req: ScreenshotRequest) => Promise<ScreenshotResult>;

/** The tool's arguments checked, or the reason they are refused. */
export function screenshotRequest(args: Record<string, unknown>): ScreenshotRequest | string {
  const raw = typeof args.url === 'string' ? args.url.trim() : '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'url must be a full http or https address.';
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || raw.length > 2000 || url.username || url.password) return 'url must be a full http or https address, with no user name or password.';
  const viewport = (args.viewport ?? {}) as Record<string, unknown>;
  const size = (k: 'width' | 'height'): number | string => {
    const v = viewport[k] ?? DEFAULT_VIEWPORT[k];
    const [lo, hi] = LIMITS[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : `viewport.${k} must be a whole number from ${lo} to ${hi}.`;
  };
  const width = size('width');
  const height = size('height');
  if (typeof width === 'string') return width;
  if (typeof height === 'string') return height;
  return { url: url.href, width, height, local: isLocalUrl(url.href) };
}

/**
 * A proxy every browser connection goes through. It resolves each host once, checks every address, and connects
 * to the one it checked, so a redirect, a WebSocket or a rebinding host cannot reach a private address. A local
 * page reaches loopback on its own port only.
 */
export const PINNING_PROXY_PY = String.raw`
import ipaddress, select, socket, threading
from urllib.parse import urlsplit
FORBIDDEN = b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
def pinned(host, port, local, allowed=None):
    if local and port != allowed:
        return None
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        ips = [ipaddress.ip_address(i[4][0].split('%')[0]) for i in infos]
    except (OSError, ValueError):
        return None
    if not ips or not all(a.is_loopback if local else a.is_global for a in ips):
        return None
    return infos[0]
def pipe(a, b):
    while True:
        ready, _, _ = select.select([a, b], [], [], 60)
        if not ready:
            return
        for s in ready:
            data = s.recv(65536)
            if not data:
                return
            (b if s is a else a).sendall(data)
def target(head):
    method, where, _ = head.split(b'\r\n', 1)[0].decode('latin-1').split(' ', 2)
    if method == 'CONNECT':
        host, _, port = where.rpartition(':')
        return method, host.strip('[]'), int(port)
    u = urlsplit(where)
    if u.scheme not in ('http', 'ws') or not u.hostname:
        raise ValueError(where)
    return method, u.hostname, u.port or 80
def handle(c, local, allowed):
    up = None
    try:
        head = b''
        while b'\r\n\r\n' not in head:
            data = c.recv(65536)
            if not data or len(head) > 65536:
                return
            head += data
        method, host, port = target(head)
        info = pinned(host, port, local, allowed)
        if info is None:
            c.sendall(FORBIDDEN)
            return
        up = socket.socket(info[0], info[1], info[2])
        up.settimeout(30)
        up.connect(info[4])
        if method == 'CONNECT':
            c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
            rest = head.split(b'\r\n\r\n', 1)[1]
            if rest:
                up.sendall(rest)
        else:
            up.sendall(head)
        pipe(c, up)
    except (OSError, ValueError):
        pass
    finally:
        c.close()
        if up:
            up.close()
def serve(local, allowed=None):
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    s.listen(64)
    def loop():
        while True:
            c, _ = s.accept()
            threading.Thread(target=handle, args=(c, local, allowed), daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()
    return s.getsockname()[1]
`;

export const SCREENSHOT_PY = PINNING_PROXY_PY + String.raw`
import os, sys
from playwright.sync_api import sync_playwright
url, out, width, height, local = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == '1'
timeout_ms, max_bytes = int(sys.argv[6]), int(sys.argv[7])
u = urlsplit(url)
page_port = u.port or (443 if u.scheme == 'https' else 80)
allowed = page_port if local else None
if not u.hostname or pinned(u.hostname, page_port, local, allowed) is None:
    sys.exit('the page is not on localhost' if local else 'the page is not on a public address (only a localhost page may load localhost)')
port = serve(local, allowed)
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True, proxy={'server': 'http://127.0.0.1:%d' % port}, args=['--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'])
    page = browser.new_page(viewport={'width': width, 'height': height})
    page.goto(url, wait_until='load', timeout=timeout_ms)
    page.wait_for_timeout(500)
    page.screenshot(path=out)
    browser.close()
if os.path.getsize(out) > max_bytes:
    os.remove(out)
    sys.exit('the screenshot is over %d bytes' % max_bytes)
`;

const fileName = (now: Date): string => `screenshot-${now.toISOString().slice(0, 19).replaceAll(/[-:]/g, '').replace('T', '-')}-${randomBytes(3).toString('hex')}.png`;

const lastLine = (s: string): string => s.trim().split('\n').pop() ?? '';

/** The script's arguments, with this hire's live timeout and size limit. */
const scriptArgs = (req: ScreenshotRequest, out: string, hireId: string): string[] => [
  req.url,
  out,
  String(req.width),
  String(req.height),
  req.local ? '1' : '0',
  String(liveSettings.get('screenshot.timeoutMs', hireId)),
  String(liveSettings.get('screenshot.maxBytes', hireId)),
];

export interface MacScreenshotDeps {
  userData: string;
  runtime(): Promise<RuntimePaths>;
  pins: RuntimePins;
  exec: RuntimeExec;
  now?(): Date;
}

/** A Mac run's screenshots, taken by this process as the signed-in user, into `<cwd>/screenshots/`. */
export function macScreenshotter(deps: MacScreenshotDeps): Screenshotter {
  return async (job, req) => {
    let rt: RuntimePaths;
    try {
      rt = await deps.runtime();
    } catch (err) {
      return { ok: false, reason: `Screenshots are not set up on this machine: ${(err as Error).message}` };
    }
    if (!fs.existsSync(chromiumDir(rt, deps.pins.chromium))) return { ok: false, reason: 'Chromium is not installed on this machine.' };
    const dir = path.join(cwdFor(hirePaths(deps.userData, job.hireId), job.scope), SCREENSHOT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, fileName(deps.now?.() ?? new Date()));
    const r = await deps.exec(rt.python, ['-I', '-c', SCREENSHOT_PY, ...scriptArgs(req, out, job.hireId)], { PLAYWRIGHT_BROWSERS_PATH: rt.browsers });
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, reason: `The screenshot failed: ${lastLine(r.stderr || r.stdout) || 'no image was written'}` };
    return { ok: true, path: out };
  };
}

export const shQuote = (s: string): string => "'" + s.replaceAll("'", String.raw`'\''`) + "'";

/** The same inside BodhiCrew, run as the crew user with the image's runtime. */
export function wslScreenshotScript(rt: RuntimePaths, hireId: string, scope: RunScope, req: ScreenshotRequest, now: Date): { script: string; path: string } {
  const dir = posix.join(cwdFor(wslHirePaths(hireId), scope), SCREENSHOT_DIR);
  const out = posix.join(dir, fileName(now));
  const args = scriptArgs(req, out, hireId).map(shQuote).join(' ');
  return { script: `mkdir -p ${shQuote(dir)} && PLAYWRIGHT_BROWSERS_PATH=${shQuote(rt.browsers)} ${shQuote(rt.python)} -I -c ${shQuote(SCREENSHOT_PY)} ${args} && test -s ${shQuote(out)}`, path: out };
}

/** A Windows run's screenshots, taken inside BodhiCrew as the crew user. */
export function wslScreenshotter(exec: WslExec, now: () => Date = () => new Date()): Screenshotter {
  const rt = runtimePaths(WSL_RUNTIME_DIR, posix.join);
  return async (job, req) => {
    const { script, path: out } = wslScreenshotScript(rt, job.hireId, job.scope, req, now());
    const r = await exec(asCrew('sh', '-c', script));
    if (r.code !== 0) return { ok: false, reason: `The screenshot failed: ${lastLine(r.stderr || r.stdout) || 'no image was written'}` };
    return { ok: true, path: out };
  };
}
