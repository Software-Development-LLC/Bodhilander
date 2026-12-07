import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { insideWriteRoots, resolveWriteRoots, type WriteRoots } from '../write-roots';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const posixOnly = process.platform === 'win32' ? test.skip : test;

/** A hire folder under the OS temp dir, given unresolved so the root and its realpath differ where /tmp is a link. */
function hire() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-'));
  dirs.push(base);
  const owner = path.join(base, 'owner');
  const steering = path.join(owner, '.claude');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(owner, 'triage'), { recursive: true });
  fs.mkdirSync(outside);
  const roots: WriteRoots = { allow: [owner], deny: [steering, path.join(owner, 'CLAUDE.md')] };
  return { base, owner, outside, roots };
}

const write = (file: string, roots: WriteRoots | null, tool = 'Write') => insideWriteRoots(tool, tool === 'NotebookEdit' ? { notebook_path: file } : { file_path: file, content: 'x' }, roots && resolveWriteRoots(roots));

describe('insideWriteRoots', () => {
  posixOnly('a deny entry is resolved when the roots are, so retargeting its link later does not lift it', () => {
    const h = hire();
    const secret = path.join(h.owner, 'secret');
    fs.mkdirSync(secret);
    const link = path.join(h.base, 'deny-link');
    fs.symlinkSync(secret, link);
    const roots = resolveWriteRoots({ allow: [h.owner], deny: [link] });
    fs.unlinkSync(link);
    fs.symlinkSync(h.outside, link);
    expect(insideWriteRoots('Write', { file_path: path.join(secret, 'a.md') }, roots)).toBe(false);
    expect(insideWriteRoots('Write', { file_path: path.join(h.owner, 'triage', 'a.md') }, roots)).toBe(true);
  });

  test.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('%s inside a root, new or existing, is inside', (tool) => {
    const h = hire();
    expect(write(path.join(h.owner, 'triage', 'notes.md'), h.roots, tool)).toBe(true);
    expect(write(path.join(h.owner, 'new', 'deeper', 'notes.md'), h.roots, tool)).toBe(true);
    fs.writeFileSync(path.join(h.owner, 'triage', 'a.md'), 'x');
    expect(write(path.join(h.owner, 'triage', 'a.md'), h.roots, tool)).toBe(true);
    expect(write(path.join(fs.realpathSync(h.owner), 'triage', 'b.md'), h.roots, tool)).toBe(true);
  });

  test('another tool, no roots, or a path that is missing, relative, unnormalised or climbs is not', () => {
    const h = hire();
    const file = path.join(h.owner, 'triage', 'notes.md');
    expect(insideWriteRoots('Bash', { file_path: file }, resolveWriteRoots(h.roots))).toBe(false);
    expect(insideWriteRoots('Write', { notebook_path: file }, resolveWriteRoots(h.roots))).toBe(false);
    expect(insideWriteRoots('Write', {}, resolveWriteRoots(h.roots))).toBe(false);
    expect(write(file, null)).toBe(false);
    expect(write('owner/triage/notes.md', h.roots)).toBe(false);
    expect(write(`${h.owner}/triage/../../outside/x`, h.roots)).toBe(false);
    expect(write(`${h.owner}//triage/x`, h.roots)).toBe(false);
    expect(write(`${h.owner}/triage/x\0`, h.roots)).toBe(false);
  });

  test('a path outside every root, or a sibling sharing its prefix, is not', () => {
    const h = hire();
    expect(write(path.join(h.outside, 'x'), h.roots)).toBe(false);
    fs.mkdirSync(`${h.owner}-2`);
    expect(write(`${h.owner}-2/x`, h.roots)).toBe(false);
  });

  test('a path under a write deny is not, in any case spelling', () => {
    const h = hire();
    expect(write(path.join(h.owner, '.claude', 'settings.json'), h.roots)).toBe(false);
    expect(write(path.join(h.owner, '.CLAUDE', 'settings.json'), h.roots)).toBe(false);
    expect(write(path.join(h.owner, 'CLAUDE.md'), h.roots)).toBe(false);
    fs.mkdirSync(path.join(h.owner, '.claude'));
    expect(write(path.join(h.owner, '.Claude', 'settings.json'), h.roots)).toBe(false);
  });

  posixOnly('a symlink anywhere below the root is not, even one pointing back inside', () => {
    const h = hire();
    fs.symlinkSync(h.outside, path.join(h.owner, 'out'));
    expect(write(path.join(h.owner, 'out', 'x'), h.roots)).toBe(false);
    fs.symlinkSync(path.join(h.owner, 'triage'), path.join(h.owner, 'back'));
    expect(write(path.join(h.owner, 'back', 'x'), h.roots)).toBe(false);
    fs.writeFileSync(path.join(h.outside, 'f'), 'x');
    fs.symlinkSync(path.join(h.outside, 'f'), path.join(h.owner, 'triage', 'f'));
    expect(write(path.join(h.owner, 'triage', 'f'), h.roots)).toBe(false);
    fs.writeFileSync(path.join(h.owner, 'triage', 'g'), 'x');
    fs.symlinkSync(path.join(h.owner, 'triage', 'g'), path.join(h.owner, 'triage', 'h'));
    expect(write(path.join(h.owner, 'triage', 'h'), h.roots)).toBe(false);
  });

  posixOnly('a file hard-linked from elsewhere is not', () => {
    const h = hire();
    fs.writeFileSync(path.join(h.outside, 'f'), 'x');
    fs.linkSync(path.join(h.outside, 'f'), path.join(h.owner, 'triage', 'f'));
    expect(write(path.join(h.owner, 'triage', 'f'), h.roots)).toBe(false);
  });

  test('a file where a folder is expected, or a root that is gone, is not', () => {
    const h = hire();
    fs.writeFileSync(path.join(h.owner, 'file'), 'x');
    expect(write(path.join(h.owner, 'file', 'x'), h.roots)).toBe(false);
    expect(write(path.join(h.owner, 'x'), { allow: [path.join(h.base, 'gone')], deny: [] })).toBe(false);
  });
});
