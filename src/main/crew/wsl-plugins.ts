/**
 * A Windows run's plugins: prepared on the Windows side exactly as a Mac
 * run's are, then unpacked into the hire's folder inside BodhiCrew. A tree
 * already there with the same hash is left alone.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { posix } from 'path';
import { asCrew, type WslExec } from './wsl';

export const TREE_MARKER = '.crew-tree';

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** Every file under `dir` as [posix path, base64 bytes, mode], in a stable order. */
export function treeEntries(dir: string): Array<[string, string, number]> {
  const out: Array<[string, string, number]> = [];
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort(byCodeUnit)) {
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) out.push([r, fs.readFileSync(path.join(dir, r)).toString('base64'), st.mode & 0o111 ? 0o555 : 0o444]);
    }
  };
  walk('');
  return out;
}

export const treeHash = (entries: ReadonlyArray<[string, string, number]>): string => createHash('sha256').update(JSON.stringify(entries)).digest('hex');

/** Replaces `dest` with the entries on stdin, read-only, with the tree's hash beside them. */
export const WSL_TREE_UNPACK = [
  "const fs = require('fs'), p = require('path'); const [dest, hash] = process.argv.slice(2); let buf = '';",
  "process.stdin.setEncoding('utf8').on('data', (c) => (buf += c)).on('end', () => {",
  "  const fresh = dest + '.new'; fs.rmSync(fresh, { recursive: true, force: true });",
  '  for (const [rel, b64, mode] of JSON.parse(buf)) {',
  "    if (rel.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new Error('bad path ' + rel);",
  "    const f = p.join(fresh, ...rel.split('/')); fs.mkdirSync(p.dirname(f), { recursive: true, mode: 0o755 }); fs.writeFileSync(f, Buffer.from(b64, 'base64'), { mode });",
  '  }',
  `  fs.mkdirSync(fresh, { recursive: true, mode: 0o755 }); fs.writeFileSync(p.join(fresh, '${TREE_MARKER}'), hash, { mode: 0o444 });`,
  "  fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(fresh, dest);",
  '});',
].join('\n');

const q = (s: string): string => "'" + s.replaceAll("'", String.raw`'\''`) + "'";

/** Copies the staged tree into the distro unless the same tree is already there. */
export async function pushTree(exec: WslExec, node: string, script: string, staged: string, dest: string): Promise<'same' | 'pushed'> {
  if (!posix.isAbsolute(dest)) throw new Error(`not a distro path: ${dest}`);
  const entries = treeEntries(staged);
  const hash = treeHash(entries);
  const there = await exec(asCrew('cat', posix.join(dest, TREE_MARKER)));
  if (there.code === 0 && there.stdout.trim() === hash) return 'same';
  const r = await exec(asCrew('sh', '-c', `${node} ${q(script)} ${q(dest)} ${q(hash)}`), { input: JSON.stringify(entries) });
  if (r.code !== 0) throw new Error(`could not unpack ${dest} in BodhiCrew: ${r.stderr.trim().split('\n')[0] ?? ''}`);
  return 'pushed';
}
