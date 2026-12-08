/**
 * Each product's knowledge snapshot, read from the Hub page by page and kept on
 * disk under the ref the Hub names, and the read-only copy a run reads in `knowledge/`.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { KnowledgeFile, KnowledgePageFrame } from './protocol';

export const KNOWLEDGE_DIR = 'knowledge';
/** A snapshot checked this recently is used as it is, without asking the Hub. */
export const KNOWLEDGE_CHECK_MS = 15 * 60_000;
export const KNOWLEDGE_MAX_PAGES = 400;
const ABOUT_MAX = 120;
const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STEERING = new Set(['claude.md', 'claude.local.md']);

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
  return p.split('/').every((s) => s !== '' && !s.startsWith('.') && !/[\\\0-\x1f]/.test(s) && !STEERING.has(s.toLowerCase()));
}

const isSnapshot = (v: unknown, product: string): v is KnowledgeSnapshot => {
  const s = v as KnowledgeSnapshot | null;
  return !!s && s.product === product && typeof s.ref === 'string' && typeof s.checkedAt === 'number' && Array.isArray(s.files)
    && s.files.every((f) => typeof f?.path === 'string' && typeof f.text === 'string' && typeof f.truncated === 'boolean');
};

export class KnowledgeCache {
  private readonly held = new Map<string, KnowledgeSnapshot>();
  private readonly reading = new Map<string, Promise<KnowledgeSnapshot | null>>();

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
    let p = this.reading.get(product);
    if (!p) {
      p = this.fetch(product, have, read).finally(() => this.reading.delete(product));
      this.reading.set(product, p);
    }
    return p;
  }

  private async fetch(product: string, have: KnowledgeSnapshot | null, read: KnowledgeRead): Promise<KnowledgeSnapshot | null> {
    const first = await read(product).catch(() => null);
    if (!first || first.product !== product) return have;
    if (have && first.ref === have.ref) return this.put({ ...have, checkedAt: this.now() });
    const files = [...first.files];
    let page = first;
    for (let n = 1; page.more; n++) {
      const last = page.files.at(-1);
      if (n >= KNOWLEDGE_MAX_PAGES || !last) return have;
      const next = await read(product, last.path).catch(() => null);
      if (!next || next.product !== product || next.ref !== first.ref) return have;
      files.push(...next.files);
      page = next;
    }
    return this.put({ product, ref: first.ref, files: files.filter((f) => safeKnowledgePath(f.path)), checkedAt: this.now() });
  }

  private put(s: KnowledgeSnapshot): KnowledgeSnapshot {
    this.held.set(s.product, s);
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file(s.product)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(tmp, this.file(s.product));
    } catch {
      // The copy in memory still serves this session.
    }
    return s;
  }

  private file(product: string): string {
    return path.join(this.dir, `${product}.json`);
  }
}

/** Every file of the snapshots, as a path under `knowledge/` and its text. */
export function knowledgeEntries(snaps: readonly KnowledgeSnapshot[]): [string, string][] {
  return snaps.filter((s) => PRODUCT_ID.test(s.product)).flatMap((s) => s.files.filter((f) => safeKnowledgePath(f.path)).map((f): [string, string] => [`${s.product}/${f.path}`, f.text]));
}

/** Replaces `dest` with the snapshots' files, each read-only; with none, `dest` is removed. */
export function writeKnowledge(dest: string, snaps: readonly KnowledgeSnapshot[]): void {
  fs.rmSync(dest, { recursive: true, force: true });
  const entries = knowledgeEntries(snaps);
  if (entries.length === 0) return;
  fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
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
  '  fs.rmSync(dest, { recursive: true, force: true }); const entries = JSON.parse(buf);',
  '  for (const [rel, text] of entries) { const f = p.join(dest, ...rel.split("/")); fs.mkdirSync(p.dirname(f), { recursive: true, mode: 0o755 }); fs.writeFileSync(f, text, { mode: 0o444 }); }',
  '});',
].join('\n');

/** The frontmatter description, else the first heading, else the first line, on one short line. */
export function knowledgeAbout(text: string): string {
  const description = /^---\r?\n[\s\S]*?^description:\s*(.+)$[\s\S]*?^---\s*$/m.exec(text)?.[1];
  const heading = /^#{1,3}\s+(.+)$/m.exec(text)?.[1];
  const first = text.split('\n').find((l) => l.trim() !== '' && l.trim() !== '---');
  const line = (description ?? heading ?? first ?? '').replace(/[\s\x00-\x1f`]+/g, ' ').trim();
  return line.length > ABOUT_MAX ? `${line.slice(0, ABOUT_MAX - 1)}…` : line;
}
