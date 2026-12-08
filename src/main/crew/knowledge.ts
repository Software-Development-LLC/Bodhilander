/**
 * Each product's knowledge snapshot, read from the Hub page by page and kept on
 * disk under the ref the Hub names, and the read-only copy a run reads in `knowledge/`.
 */
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';
import type { KnowledgeFile, KnowledgePageFrame } from './protocol';

export const KNOWLEDGE_DIR = 'knowledge';
/** A snapshot checked this recently is used as it is, without asking the Hub. */
export const KNOWLEDGE_CHECK_MS = 15 * 60_000;
/** After a read the Hub could not answer, runs use the last copy this long before asking again. */
export const KNOWLEDGE_RETRY_MS = 5 * 60_000;
export const KNOWLEDGE_MAX_PAGES = 400;
/** The longest a run waits for its snapshots; past it the run starts on what is kept, and the read finishes for the next run. */
export const KNOWLEDGE_WAIT_MS = 20_000;
/** Marks a knowledge/ folder as Bodhilander's to replace; a folder without it is the hire's own. */
export const KNOWLEDGE_MARKER = '.bodhilander-knowledge';
const ABOUT_MAX = 120;
const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STEERING = new Set(['claude.md', 'claude.local.md']);
const CONTROL = /[\\\p{Cc}]/u;
const ABOUT_NOISE = /[\s\p{Cc}`]+/gu;

export interface KnowledgeSnapshot {
  product: string;
  ref: string;
  files: KnowledgeFile[];
  checkedAt: number;
}

export type KnowledgeRead = (product: string, after?: string) => Promise<KnowledgePageFrame | null>;

/** A path that stays inside its product's folder and cannot steer a run. */
export function safeKnowledgePath(p: string): boolean {
  if (p.length === 0 || p.length > 300) return false;
  return p.split('/').every((s) => s !== '' && !s.startsWith('.') && !CONTROL.test(s) && !STEERING.has(s.toLowerCase()));
}

const isSnapshot = (v: unknown, product: string): v is KnowledgeSnapshot => {
  const s = v as KnowledgeSnapshot | null;
  return !!s && s.product === product && typeof s.ref === 'string' && typeof s.checkedAt === 'number' && Array.isArray(s.files)
    && s.files.every((f) => typeof f?.path === 'string' && typeof f.text === 'string' && typeof f.truncated === 'boolean');
};

export class KnowledgeCache {
  private readonly held = new Map<string, KnowledgeSnapshot>();
  private readonly reading = new Map<string, Promise<KnowledgeSnapshot | null>>();
  private readonly failedAt = new Map<string, number>();

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  get(product: string): KnowledgeSnapshot | null {
    if (!PRODUCT_ID.test(product)) return null;
    const have = this.held.get(product);
    if (have) return have;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.file(product), 'utf8'));
      if (!isSnapshot(raw, product)) return null;
      this.held.set(product, raw);
      return raw;
    } catch {
      return null;
    }
  }

  /** The product's snapshot, re-paged only when the Hub's first page names a new ref; the last copy when the Hub cannot answer. */
  refresh(product: string, read: KnowledgeRead): Promise<KnowledgeSnapshot | null> {
    if (!PRODUCT_ID.test(product)) return Promise.resolve(null);
    const have = this.get(product);
    if (have && this.now() - have.checkedAt < KNOWLEDGE_CHECK_MS) return Promise.resolve(have);
    const failed = this.failedAt.get(product);
    if (failed !== undefined && this.now() - failed < KNOWLEDGE_RETRY_MS) return Promise.resolve(have);
    let p = this.reading.get(product);
    if (!p) {
      p = this.fetch(product, have, read).finally(() => this.reading.delete(product));
      this.reading.set(product, p);
    }
    return p;
  }

  /** Each product's snapshot, refreshed if the Hub answers within `waitMs`, else the copy kept now. */
  async current(products: readonly string[], read: KnowledgeRead, waitMs = KNOWLEDGE_WAIT_MS): Promise<KnowledgeSnapshot[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const kept = new Promise<(KnowledgeSnapshot | null)[]>((resolve) => {
      timer = setTimeout(() => resolve(products.map((p) => this.get(p))), waitMs);
    });
    const all = await Promise.race([Promise.all(products.map((p) => this.refresh(p, read))), kept]).finally(() => clearTimeout(timer));
    return all.filter((s): s is KnowledgeSnapshot => s !== null);
  }

  private async fetch(product: string, have: KnowledgeSnapshot | null, read: KnowledgeRead): Promise<KnowledgeSnapshot | null> {
    const got = await this.pages(product, have, read);
    if (typeof got === 'string') {
      this.failedAt.set(product, this.now());
      log.warn(`[Crew] knowledge for ${product}: ${got}; ${have ? 'using the last copy' : 'none yet'}`);
      return have;
    }
    this.failedAt.delete(product);
    return this.put(got);
  }

  /** The whole snapshot, or why it could not be read. */
  private async pages(product: string, have: KnowledgeSnapshot | null, read: KnowledgeRead): Promise<KnowledgeSnapshot | string> {
    const first = await read(product).catch(() => null);
    if (!first || first.product !== product) return 'the Hub did not answer';
    if (have && first.ref === have.ref) return { ...have, checkedAt: this.now() };
    const files = [...first.files];
    let page = first;
    let pages = 1;
    while (page.more) {
      const last = page.files.at(-1);
      if (pages >= KNOWLEDGE_MAX_PAGES || !last) return 'the snapshot has too many pages';
      const next = await read(product, last.path).catch(() => null);
      if (next?.product !== product) return 'the Hub did not answer a later page';
      if (next.ref !== first.ref) return 'the snapshot changed while it was read';
      files.push(...next.files);
      page = next;
      pages++;
    }
    return { product, ref: first.ref, files: files.filter((f) => safeKnowledgePath(f.path)), checkedAt: this.now() };
  }

  private put(s: KnowledgeSnapshot): KnowledgeSnapshot {
    this.held.set(s.product, s);
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file(s.product)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(tmp, this.file(s.product));
    } catch (e) {
      log.warn(`[Crew] could not keep the knowledge for ${s.product} on disk; the copy in memory serves this session: ${e instanceof Error ? e.message : String(e)}`);
    }
    return s;
  }

  private file(product: string): string {
    return path.join(this.dir, `${product}.json`);
  }
}

/** Every file of the snapshots, as a path under `knowledge/` and its text. */
export function knowledgeEntries(snaps: readonly KnowledgeSnapshot[]): [string, string][] {
  const all = snaps.filter((s) => PRODUCT_ID.test(s.product)).flatMap((s) => s.files.filter((f) => safeKnowledgePath(f.path)).map((f): [string, string] => [`${s.product}/${f.path}`, f.text]));
  return withoutCaseClashes(all);
}

/** On a case-insensitive disk two names differing only in case are one; the first wins, as a file or as a folder. */
function withoutCaseClashes(entries: [string, string][]): [string, string][] {
  const files = new Set<string>();
  const dirs = new Set<string>();
  return entries.filter(([rel]) => {
    const key = rel.toLowerCase();
    const parts = key.split('/');
    const parents = parts.slice(1, -1).map((_, i) => parts.slice(0, i + 2).join('/'));
    if (files.has(key) || dirs.has(key) || parents.some((d) => files.has(d))) return false;
    files.add(key);
    for (const d of parents) dirs.add(d);
    return true;
  });
}

/**
 * Replaces a `dest` Bodhilander wrote with the snapshots' files, each read-only. A `dest` the
 * hire made is never deleted: it is moved aside to `<dest>.kept-<time>` when the name is needed.
 */
export function writeKnowledge(dest: string, snaps: readonly KnowledgeSnapshot[], now = Date.now()): void {
  const entries = knowledgeEntries(snaps);
  if (fs.existsSync(dest)) {
    if (fs.existsSync(path.join(dest, KNOWLEDGE_MARKER))) fs.rmSync(dest, { recursive: true, force: true });
    else if (entries.length > 0) fs.renameSync(dest, `${dest}.kept-${now}`);
  }
  if (entries.length === 0) return;
  fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(dest, KNOWLEDGE_MARKER), '', { mode: 0o444 });
  for (const [rel, text] of entries) {
    const file = path.join(dest, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, text, { mode: 0o444 });
  }
}

/** Run inside BodhiCrew as `node <this file> <dest>` with knowledgeEntries as JSON on stdin; the same layout as writeKnowledge. */
export const WSL_KNOWLEDGE_UNPACK = [
  "const fs = require('fs'), p = require('path'); const dest = process.argv[2]; let buf = '';",
  "process.stdin.setEncoding('utf8').on('data', (c) => (buf += c)).on('end', () => {",
  '  const entries = JSON.parse(buf);',
  `  if (fs.existsSync(dest)) { if (fs.existsSync(p.join(dest, '${KNOWLEDGE_MARKER}'))) fs.rmSync(dest, { recursive: true, force: true }); else if (entries.length > 0) fs.renameSync(dest, dest + '.kept-' + Date.now()); }`,
  '  if (entries.length === 0) return;',
  `  fs.mkdirSync(dest, { recursive: true, mode: 0o755 }); fs.writeFileSync(p.join(dest, '${KNOWLEDGE_MARKER}'), '', { mode: 0o444 });`,
  '  for (const [rel, text] of entries) { const f = p.join(dest, ...rel.split("/")); fs.mkdirSync(p.dirname(f), { recursive: true, mode: 0o755 }); fs.writeFileSync(f, text, { mode: 0o444 }); }',
  '});',
].join('\n');

/** `text` as one Markdown code span, fenced by more backticks than any run inside it. */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The frontmatter description, else the first heading, else the first line, on one short line. */
export function knowledgeAbout(text: string): string {
  const lines = text.split('\n').map((l) => l.trim());
  const close = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const description = lines.slice(1, Math.max(close, 1)).find((l) => /^description:\s*\S/.test(l))?.slice('description:'.length);
  const body = lines.slice(close + 1);
  const heading = body.find((l) => /^#{1,3} /.test(l))?.replace(/^#+/, '');
  const first = body.find((l) => l !== '' && l !== '---');
  const line = (description ?? heading ?? first ?? '').replace(ABOUT_NOISE, ' ').trim();
  return line.length > ABOUT_MAX ? `${line.slice(0, ABOUT_MAX - 1)}…` : line;
}
