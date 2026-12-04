import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const calls: Array<[string, unknown[]]> = [];
const record = (level: string) => (...args: unknown[]) => void calls.push([level, args]);
mock.module('electron-log', () => ({ default: { debug: record('debug'), warn: record('warn'), info: record('info'), error: record('error') } }));
const { listDir } = await import('../list-dir');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-dir-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('listDir', () => {
  test('lists a directory', () => {
    fs.writeFileSync(path.join(dir, 'a'), '');
    expect(listDir(dir)).toEqual(['a']);
  });

  test('a missing directory is none, logged at debug only', () => {
    calls.length = 0;
    expect(listDir(path.join(dir, 'gone'))).toEqual([]);
    expect(calls.map(([level]) => level)).toEqual(['debug']);
  });

  test('any other failure is none, warned with its code', () => {
    calls.length = 0;
    expect(listDir(path.join(dir, 'a'))).toEqual([]);
    expect(calls.map(([level]) => level)).toEqual(['warn']);
    expect(calls[0][1]).toContain('ENOTDIR');
  });
});
