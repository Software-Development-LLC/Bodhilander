/**
 * Playwright's headless Chromium from the Crew runtime, run as the run's user,
 * writing a PNG into the run's folder. A public page may load only public
 * addresses; a localhost page may also load loopback ones.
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

export const SCREENSHOT_PY = String.raw`
import ipaddress, socket, sys
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
url, out, width, height, local = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == '1'
seen = {}
def allowed(u):
    p = urlsplit(u)
    if p.scheme in ('data', 'blob', 'about'):
        return True
    if p.scheme not in ('http', 'https', 'ws', 'wss') or not p.hostname:
        return False
    if p.hostname not in seen:
        try:
            addrs = {ipaddress.ip_address(i[4][0].split('%')[0]) for i in socket.getaddrinfo(p.hostname, None)}
        except (OSError, ValueError):
            addrs = set()
        seen[p.hostname] = bool(addrs) and all(a.is_global or (local and a.is_loopback) for a in addrs)
    return seen[p.hostname]
if not allowed(url):
    sys.exit('the page is not on a public address' + ('' if local else ' (only a localhost page may load localhost)'))
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': width, 'height': height})
    page.route('**/*', lambda route: route.continue_() if allowed(route.request.url) else route.abort())
    page.goto(url, wait_until='load', timeout=30000)
    page.wait_for_timeout(500)
    page.screenshot(path=out)
    browser.close()
`;

const fileName = (now: Date): string => `screenshot-${now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')}-${randomBytes(3).toString('hex')}.png`;

const lastLine = (s: string): string => s.trim().split('\n').pop() ?? '';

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
    const r = await deps.exec(rt.python, ['-I', '-c', SCREENSHOT_PY, req.url, out, String(req.width), String(req.height), req.local ? '1' : '0'], { PLAYWRIGHT_BROWSERS_PATH: rt.browsers });
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, reason: `The screenshot failed: ${lastLine(r.stderr || r.stdout) || 'no image was written'}` };
    return { ok: true, path: out };
  };
}

export const shQuote = (s: string): string => "'" + s.replaceAll("'", String.raw`'\''`) + "'";

/** The same inside BodhiCrew, run as the crew user with the image's runtime. */
export function wslScreenshotScript(rt: RuntimePaths, hireId: string, scope: RunScope, req: ScreenshotRequest, now: Date): { script: string; path: string } {
  const dir = posix.join(cwdFor(wslHirePaths(hireId), scope), SCREENSHOT_DIR);
  const out = posix.join(dir, fileName(now));
  const args = [req.url, out, String(req.width), String(req.height), req.local ? '1' : '0'].map(shQuote).join(' ');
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
