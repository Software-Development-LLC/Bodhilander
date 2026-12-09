import * as fs from 'fs';
import * as path from 'path';

const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

/** A Claude config dir with `plugin@marketplace` installed the way `/plugin install` leaves it. */
export function installPlugin(configDir: string, o: { marketplace: string; plugin: string; version: string; sha?: string; files: Record<string, string> }): string {
  const plugins = path.join(configDir, 'plugins');
  const mk = path.join(plugins, 'marketplaces', o.marketplace);
  write(path.join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: o.marketplace, plugins: [{ name: o.plugin }] }));
  const installPath = path.join(plugins, 'cache', o.marketplace, o.plugin, o.version);
  for (const [rel, body] of Object.entries(o.files)) write(path.join(installPath, rel), body);
  const knownFile = path.join(plugins, 'known_marketplaces.json');
  const known = fs.existsSync(knownFile) ? JSON.parse(fs.readFileSync(knownFile, 'utf8')) : {};
  write(knownFile, JSON.stringify({ ...known, [o.marketplace]: { source: { source: 'github', repo: `x/${o.marketplace}` }, installLocation: mk } }));
  const installedFile = path.join(plugins, 'installed_plugins.json');
  const installed = fs.existsSync(installedFile) ? JSON.parse(fs.readFileSync(installedFile, 'utf8')) : { version: 2, plugins: {} };
  installed.plugins[`${o.plugin}@${o.marketplace}`] = [{ scope: 'user', installPath, version: o.version, gitCommitSha: o.sha ?? 'f'.repeat(40) }];
  write(installedFile, JSON.stringify(installed));
  return installPath;
}

export const DOCS_SHA = 'c82f95bc9d46711013adb11f692bcd915f559ce0';

export const docsFiles = {
  'skills/xlsx/SKILL.md': 'xlsx', 'skills/docx/SKILL.md': 'docx', 'skills/pptx/SKILL.md': 'pptx', 'skills/pdf/SKILL.md': 'pdf',
  'skills/algorithmic-art/SKILL.md': 'art', '.claude-plugin/marketplace.json': '{}',
};
