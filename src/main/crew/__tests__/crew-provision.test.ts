import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { macProvision } from '../crew-provision';
import { PluginUnavailable } from '../run/plugin-copy';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('a Mac provision with unreadable pins', () => {
  test('is built without throwing, reports the pins once, and gives no runtime, document skills or screenshots', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pins-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'versions.json'), '{ not json');
    fs.writeFileSync(path.join(dir, 'requirements.txt'), '');
    const failed: string[] = [];
    const p = macProvision({ userData: dir, resourcesDir: dir, configDirs: () => [], git: '/usr/bin/git', ownerToken: async () => null, log: () => {}, setupFailed: (what) => void failed.push(what), platform: 'darwin', arch: 'arm64' });
    expect(p.pinsError).toContain("Crew's pinned versions cannot be read");
    expect(failed).toEqual(['pins']);
    expect(p.runtime()).toBeNull();
    await expect(p.docsPlugin('/acct', path.join(dir, 'docs'))).rejects.toBeInstanceOf(PluginUnavailable);
    expect(await p.screenshot({ hireId: 'h', scope: 'owner' }, { url: 'https://example.com/', width: 1280, height: 800, local: false })).toMatchObject({ ok: false, reason: expect.stringContaining('Screenshots are not set up') });
  });
});
