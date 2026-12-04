import { describe, expect, test } from 'bun:test';
import { absoluteBin } from '../claude-bin';

const only = (...files: string[]) => (f: string) => files.includes(f);

describe('absoluteBin', () => {
  test('a bare name resolves to the first runnable match on PATH', () => {
    expect(absoluteBin('claude', '/usr/bin:/Users/b/.local/bin:/opt/x', '/Users/b', only('/Users/b/.local/bin/claude', '/opt/x/claude'))).toBe('/Users/b/.local/bin/claude');
  });
  test('a PATH that lacks it falls back to where the installers put it', () => {
    expect(absoluteBin('claude', '/usr/bin:/bin', '/Users/b', only('/Users/b/.local/bin/claude'))).toBe('/Users/b/.local/bin/claude');
    expect(absoluteBin('claude', undefined, '/Users/b', only('/opt/homebrew/bin/claude'))).toBe('/opt/homebrew/bin/claude');
  });
  test('relative PATH entries are skipped', () => {
    expect(absoluteBin('claude', '.:bin', '/Users/b', only('bin/claude', '/usr/local/bin/claude'))).toBe('/usr/local/bin/claude');
  });
  test('a configured path is kept, and an unfound name is left for spawn to report', () => {
    expect(absoluteBin('/custom/claude', '/usr/bin', '/Users/b', only())).toBe('/custom/claude');
    expect(absoluteBin('claude', '/usr/bin', '/Users/b', only())).toBe('claude');
  });
});
