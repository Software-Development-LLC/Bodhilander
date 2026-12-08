import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BODHI_PLUGIN_CACHE, PluginUnavailable, copyBodhiPlugin, installedPluginsOff, newestVersion } from '../plugin-copy';

const posixOnly = test.skipIf(process.platform === 'win32');

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-plugin-'));
  roots.push(dir);
  return dir;
}

function install(configDir: string, version: string, files: Record<string, string>): string {
  const root = path.join(configDir, ...BODHI_PLUGIN_CACHE, version);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

describe('newestVersion', () => {
  test('compares number by number and ignores anything not x.y.z', () => {
    expect(newestVersion(['2.27.9', '2.27.63', '2.27.35', '3.0.0-beta', 'latest'])).toBe('2.27.63');
    expect(newestVersion(['1.10.0', '1.9.9'])).toBe('1.10.0');
    expect(newestVersion(['2.27.62', '2.27.63', '2.27.61'])).toBe('2.27.63');
    expect(newestVersion(['0.0.1'])).toBe('0.0.1');
    expect(newestVersion(['x', '.DS_Store'])).toBeNull();
    expect(newestVersion([])).toBeNull();
  });
});

describe('copyBodhiPlugin', () => {
  posixOnly('copies the newest installed version as real files and replaces an older copy', () => {
    const config = tmp();
    install(config, '2.27.9', { 'commands/team-up.md': 'old' });
    const newest = install(config, '2.27.63', { 'commands/team-up.md': 'new', 'scripts/verify.sh': '#!/bin/sh\n' });
    fs.chmodSync(path.join(newest, 'scripts/verify.sh'), 0o755);
    fs.writeFileSync(path.join(newest, 'shared.md'), 'linked');
    fs.symlinkSync(path.join(newest, 'shared.md'), path.join(newest, 'commands', 'linked.md'));
    const dest = path.join(tmp(), 'hire', 'plugin');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'stale.md'), 'x');

    expect(copyBodhiPlugin(config, dest)).toBe('2.27.63');
    expect(fs.readFileSync(path.join(dest, 'commands', 'team-up.md'), 'utf8')).toBe('new');
    expect(fs.lstatSync(path.join(dest, 'commands', 'linked.md')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'commands', 'linked.md'), 'utf8')).toBe('linked');
    expect(fs.statSync(path.join(dest, 'scripts', 'verify.sh')).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(path.join(dest, 'stale.md'))).toBe(false);
    expect(fs.existsSync(`${dest}.new`)).toBe(false);
    expect(fs.existsSync(`${dest}.old`)).toBe(false);
  });

  posixOnly('never copies what a link outside the plugin points at, and never follows a linked folder', () => {
    const config = tmp();
    const root = install(config, '1.0.0', { 'commands/team-up.md': 'x' });
    const secret = path.join(config, '.credentials.json');
    fs.writeFileSync(secret, 'token');
    fs.symlinkSync(secret, path.join(root, 'commands', 'creds.json'));
    fs.symlinkSync(root, path.join(root, 'commands', 'loop'));
    const dest = path.join(tmp(), 'plugin');
    copyBodhiPlugin(config, dest);
    expect(fs.existsSync(path.join(dest, 'commands', 'creds.json'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'commands', 'loop'))).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'commands', 'team-up.md'), 'utf8')).toBe('x');
  });

  test('keeps only the PreToolUse guard hooks and drops every MCP server', () => {
    const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"' }] };
    const notify = { hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/hooks/claude-notify.sh"' }] };
    const config = tmp();
    install(config, '1.0.0', {
      'hooks/hooks.json': JSON.stringify({
        description: 'bodhi',
        hooks: { SessionStart: [notify], PostToolUse: [notify], Notification: [notify], PermissionRequest: [notify], PreToolUse: [guard] },
      }),
      '.mcp.json': JSON.stringify({ mcpServers: { x: { command: 'x' } } }),
      '.lsp.json': JSON.stringify({ go: { command: 'gopls' } }),
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'bodhi', hooks: './more-hooks.json', mcpServers: { y: { command: 'y' } }, lspServers: { z: { command: 'z' } } }),
      'commands/team-up.md': 'x',
    });
    const dest = path.join(tmp(), 'plugin');
    copyBodhiPlugin(config, dest);

    const hooks = JSON.parse(fs.readFileSync(path.join(dest, 'hooks', 'hooks.json'), 'utf8'));
    expect(hooks).toEqual({ description: 'bodhi', hooks: { PreToolUse: [guard] } });
    expect(fs.readFileSync(path.join(dest, 'hooks', 'hooks.json'), 'utf8')).not.toContain('claude-notify');
    expect(fs.existsSync(path.join(dest, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(dest, '.lsp.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dest, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual({ name: 'bodhi' });
    expect(fs.readFileSync(path.join(dest, 'commands', 'team-up.md'), 'utf8')).toBe('x');
  });

  test('a hooks file it cannot read is dropped rather than copied as is', () => {
    const config = tmp();
    install(config, '1.0.0', { 'hooks/hooks.json': '{ "hooks": { "SessionStart": [', 'commands/team-up.md': 'x' });
    const dest = path.join(tmp(), 'plugin');
    copyBodhiPlugin(config, dest);
    expect(fs.existsSync(path.join(dest, 'hooks', 'hooks.json'))).toBe(false);
  });

  test('with no plugin installed it throws PluginUnavailable and leaves the old copy alone', () => {
    const config = tmp();
    const dest = path.join(tmp(), 'plugin');
    fs.mkdirSync(dest);
    expect(() => copyBodhiPlugin(config, dest)).toThrow(PluginUnavailable);
    expect(fs.existsSync(dest)).toBe(true);
  });
});

describe('installedPluginsOff', () => {
  test('turns off every plugin the account installed or enabled, and reads a missing or broken file as none', () => {
    const config = tmp();
    expect(installedPluginsOff(config)).toEqual({});
    fs.mkdirSync(path.join(config, 'plugins'));
    fs.writeFileSync(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'bodhi@bodhi-marketplace': [{}], 'superpowers@official': [{}] } }));
    fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'superpowers@official': true, 'local@dev': true } }));
    expect(installedPluginsOff(config)).toEqual({ 'bodhi@bodhi-marketplace': false, 'superpowers@official': false, 'local@dev': false });
    fs.writeFileSync(path.join(config, 'settings.json'), '{not json');
    expect(installedPluginsOff(config)).toEqual({ 'bodhi@bodhi-marketplace': false, 'superpowers@official': false });
  });
});
