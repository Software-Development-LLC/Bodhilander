import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { KNOWLEDGE_CHECK_MS, KnowledgeCache, knowledgeAbout, knowledgeEntries, safeKnowledgePath, writeKnowledge, WSL_KNOWLEDGE_UNPACK, type KnowledgeSnapshot } from '../knowledge';
import type { KnowledgeFile, KnowledgePageFrame } from '../protocol';

const HIRE = '00000000-0000-4000-8000-000000000001';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crew-knowledge-'));
const file = (p: string, text = p): KnowledgeFile => ({ path: p, text, truncated: false });

/** A Hub serving one snapshot per product, `perPage` files a page, counting every read. */
function hub(files: Record<string, KnowledgeFile[]>, ref = 'r1', perPage = 2) {
  const state = { ref, files, reads: [] as { product: string; after?: string }[], down: false };
  const read = async (product: string, after?: string): Promise<KnowledgePageFrame | null> => {
    state.reads.push({ product, ...(after === undefined ? {} : { after }) });
    if (state.down) return null;
    const all = state.files[product] ?? [];
    const rest = after === undefined ? all : all.filter((f) => f.path > after);
    return { type: 'knowledge_page', id: HIRE, hireId: HIRE, product, ref: state.ref, files: rest.slice(0, perPage), more: rest.length > perPage };
  };
  return { state, read };
}

describe('KnowledgeCache', () => {
  test('pages a snapshot until the Hub says no more, and keeps it on disk under its ref', async () => {
    const dir = tmp();
    const h = hub({ care: [file('Roadmap/c.md'), file('a.md'), file('b.md')] });
    const snap = await new KnowledgeCache(dir, () => 1).refresh('care', h.read);
    expect(snap?.files.map((f) => f.path)).toEqual(['Roadmap/c.md', 'a.md', 'b.md']);
    expect(h.state.reads).toEqual([{ product: 'care' }, { product: 'care', after: 'a.md' }]);
    expect(new KnowledgeCache(dir).get('care')).toEqual({ product: 'care', ref: 'r1', files: snap!.files, checkedAt: 1 });
  });

  test('inside the check interval the Hub is not asked; after it, an unchanged ref is never re-paged, a new one is', async () => {
    let now = 1_000;
    const h = hub({ care: [file('a.md'), file('b.md'), file('c.md')] });
    const cache = new KnowledgeCache(tmp(), () => now);
    await cache.refresh('care', h.read);
    expect(h.state.reads.length).toBe(2);
    now += KNOWLEDGE_CHECK_MS - 1;
    await cache.refresh('care', h.read);
    expect(h.state.reads.length).toBe(2);
    now += 1;
    expect((await cache.refresh('care', h.read))?.checkedAt).toBe(now);
    expect(h.state.reads.length).toBe(3);
    now += KNOWLEDGE_CHECK_MS;
    h.state.ref = 'r2';
    h.state.files.care = [file('a.md', 'new')];
    const fresh = await cache.refresh('care', h.read);
    expect([fresh?.ref, fresh?.files]).toEqual(['r2', [file('a.md', 'new')]]);
    expect(h.state.reads.length).toBe(4);
  });

  test('a Hub that cannot answer, or whose ref moves mid-paging, leaves the last copy in place', async () => {
    let now = 1_000;
    const h = hub({ care: [file('a.md'), file('b.md'), file('c.md')] });
    const cache = new KnowledgeCache(tmp(), () => now);
    expect(await cache.refresh('care', async () => null)).toBe(null);
    const kept = await cache.refresh('care', h.read);
    now += KNOWLEDGE_CHECK_MS;
    h.state.down = true;
    expect(await cache.refresh('care', h.read)).toBe(kept);
    h.state.down = false;
    h.state.ref = 'r2';
    const moving = async (product: string, after?: string) => {
      const page = await h.read(product, after);
      if (after !== undefined && page) page.ref = 'r3';
      return page;
    };
    expect(await cache.refresh('care', moving)).toBe(kept);
    expect(await cache.refresh('care', async () => Promise.reject(new Error('gone')))).toBe(kept);
  });

  test('two runs refreshing one product share one read; a product id that could leave the folder is never read', async () => {
    const h = hub({ care: [file('a.md')] });
    const cache = new KnowledgeCache(tmp());
    const [a, b] = await Promise.all([cache.refresh('care', h.read), cache.refresh('care', h.read)]);
    expect(a).toBe(b);
    expect(h.state.reads.length).toBe(1);
    expect(await cache.refresh('../care', h.read)).toBe(null);
    expect(h.state.reads.length).toBe(1);
  });

  test('a page for another product is not taken as this one', async () => {
    const cache = new KnowledgeCache(tmp());
    const wrong = async (): Promise<KnowledgePageFrame> => ({ type: 'knowledge_page', id: HIRE, hireId: HIRE, product: 'fresh', ref: 'r', files: [file('a.md')], more: false });
    expect(await cache.refresh('care', wrong)).toBe(null);
  });
});

describe('the run copy', () => {
  test('paths that climb out, hide, or steer a run are refused', () => {
    for (const p of ['README.md', 'Roadmap/R1/index.md']) expect(safeKnowledgePath(p)).toBe(true);
    for (const p of ['', '../x.md', 'a/../../x.md', '/etc/passwd', '.hidden.md', 'Roadmap/.x.md', 'CLAUDE.md', 'Roadmap/claude.local.md', 'a\\b.md', 'a//b.md', 'x'.repeat(301)]) {
      expect(safeKnowledgePath(p)).toBe(false);
    }
  });

  test('every product sits in its own folder, its files read-only, and the last copy is replaced', () => {
    const dest = path.join(tmp(), 'knowledge');
    const snaps: KnowledgeSnapshot[] = [
      { product: 'care', ref: 'r', checkedAt: 0, files: [file('README.md', '# Care'), file('Roadmap/x.md', 'x'), file('CLAUDE.md', 'steer')] },
      { product: 'pulse', ref: 'r', checkedAt: 0, files: [file('README.md', '# Pulse')] },
    ];
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'stale.md'), 'old');
    writeKnowledge(dest, snaps);
    expect(fs.readFileSync(path.join(dest, 'care', 'Roadmap', 'x.md'), 'utf8')).toBe('x');
    expect(fs.readFileSync(path.join(dest, 'pulse', 'README.md'), 'utf8')).toBe('# Pulse');
    expect(fs.existsSync(path.join(dest, 'care', 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'stale.md'))).toBe(false);
    expect(fs.statSync(path.join(dest, 'care', 'README.md')).mode & 0o777).toBe(0o444);
    writeKnowledge(dest, [snaps[1]]);
    expect(fs.existsSync(path.join(dest, 'care'))).toBe(false);
    writeKnowledge(dest, []);
    expect(fs.existsSync(dest)).toBe(false);
  });

  test('the BodhiCrew unpacker lays the files out exactly as the host writer does', () => {
    const root = tmp();
    const snaps: KnowledgeSnapshot[] = [{ product: 'care', ref: 'r', checkedAt: 0, files: [file('README.md', '# Care'), file('Roadmap/x.md', 'x')] }];
    const script = path.join(root, 'unpack.js');
    fs.writeFileSync(script, WSL_KNOWLEDGE_UNPACK);
    const dest = path.join(root, 'knowledge');
    fs.mkdirSync(path.join(dest, 'old'), { recursive: true });
    execFileSync(process.execPath.endsWith('bun') ? 'node' : process.execPath, [script, dest], { input: JSON.stringify(knowledgeEntries(snaps)) });
    expect(fs.readFileSync(path.join(dest, 'care', 'Roadmap', 'x.md'), 'utf8')).toBe('x');
    expect(fs.statSync(path.join(dest, 'care', 'README.md')).mode & 0o777).toBe(0o444);
    expect(fs.existsSync(path.join(dest, 'old'))).toBe(false);
  });

  test('a file is described by its frontmatter description, else its first heading, else its first line, on one short line', () => {
    expect(knowledgeAbout('---\nname: x\ndescription: What Care is\n---\n# Heading')).toBe('What Care is');
    expect(knowledgeAbout('intro\n## The roadmap\nbody')).toBe('The roadmap');
    expect(knowledgeAbout('\n\nfirst line `here`\nsecond')).toBe('first line here');
    const long = knowledgeAbout(`# ${'x'.repeat(200)}`);
    expect(long.length).toBe(120);
    expect(long.endsWith('…')).toBe(true);
  });
});
