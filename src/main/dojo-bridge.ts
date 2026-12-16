// Bridge release (#514): Bodhi Dojo replaces Bodhilander. Where the "Download Bodhi Dojo" button
// goes is chosen here, from the version files Dojo's own updater reads: stable.json, then
// beta.json while there is no stable one, and Dojo's download page when neither can be read or
// has no file for this system. Only Dojo's release host is read, no redirect is followed, and a
// link a file gives is used only when it points at that host, beside the file itself.

export const DOJO_RELEASES_HOST = 'bodhidojoreleases.blob.core.windows.net';
const FOLDER = '/releases/';
export const DOJO_VERSION_FILES = [
  `https://${DOJO_RELEASES_HOST}${FOLDER}stable.json`,
  `https://${DOJO_RELEASES_HOST}${FOLDER}beta.json`,
];
/** Where the person goes when no installer can be named. */
export const DOJO_DOWNLOAD_PAGE = `https://${DOJO_RELEASES_HOST}${FOLDER}index.html`;

export type DojoSystem = 'windows' | 'mac' | null;

export interface DojoLink {
  url: string;
  /** True when it is the installer itself, false for the download page. */
  installer: boolean;
}

/** The system a Node `process.platform` names, null for one Dojo has no installer for. */
export function dojoSystem(platform: string): DojoSystem {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'mac' : null;
}

/** Whether [address] is a plain https address on Dojo's release host. */
export function onReleaseHost(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return (
    url.protocol === 'https:' &&
    url.hostname === DOJO_RELEASES_HOST &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  );
}

const FILE = /^BodhiDojo-[0-9A-Za-z.-]{1,60}(-setup\.exe|\.dmg)$/;

/**
 * The installer link a version file's text gives for [system], or null when it cannot be read,
 * has no file for the system, or names a download anywhere but beside the version file on
 * Dojo's release host. The fields at the top describe the Windows installer and "mac" the disk
 * image, as Dojo's updater reads them.
 */
export function installerLink(text: string, system: DojoSystem, from: string): string | null {
  if (system === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (typeof decoded !== 'object' || decoded === null) return null;
  const about = system === 'mac' ? (decoded as Record<string, unknown>).mac : decoded;
  if (typeof about !== 'object' || about === null) return null;
  const { file, url } = about as Record<string, unknown>;
  if (typeof file !== 'string' || !FILE.test(file) || file.endsWith('.dmg') !== (system === 'mac')) return null;
  if (typeof url !== 'string' || !onReleaseHost(url)) return null;
  const folder = new URL(from).pathname.replace(/[^/]*$/, '');
  return new URL(url).pathname === `${folder}${file}` ? url : null;
}

/** The first of the version files [texts] (null for one that could not be read) with a link. */
export function chooseDojoLink(texts: (string | null)[], system: DojoSystem): DojoLink {
  for (let i = 0; i < DOJO_VERSION_FILES.length; i++) {
    const text = texts[i];
    const url = text == null ? null : installerLink(text, system, DOJO_VERSION_FILES[i]);
    if (url) return { url, installer: true };
  }
  return { url: DOJO_DOWNLOAD_PAGE, installer: false };
}

const LARGEST = 1 << 20;
const WAIT_MS = 10_000;

/** A version file's text, or null when it cannot be had: a redirect, an error or a huge file. */
async function readVersionFile(address: string, fetcher: typeof fetch): Promise<string | null> {
  if (!onReleaseHost(address)) return null;
  try {
    const response = await fetcher(address, { redirect: 'error', signal: AbortSignal.timeout(WAIT_MS), cache: 'no-store' });
    if (!response.ok || response.redirected) return null;
    const text = await response.text();
    return text.length > LARGEST ? null : text;
  } catch {
    return null;
  }
}

/** Reads the version files and chooses the link for [platform]. Never throws. */
export async function dojoLink(platform: string, fetcher: typeof fetch = fetch): Promise<DojoLink> {
  const system = dojoSystem(platform);
  if (system === null) return chooseDojoLink([], system);
  const texts: (string | null)[] = [];
  for (const address of DOJO_VERSION_FILES) {
    const text = await readVersionFile(address, fetcher);
    texts.push(text);
    // The beta file is read only while there is no stable link.
    if (text !== null && installerLink(text, system, address)) break;
  }
  return chooseDojoLink(texts, system);
}
