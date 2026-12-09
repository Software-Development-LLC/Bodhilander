import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PluginUnavailable } from '../plugin-copy';
import { BODHI_PLUGIN, docsPlugin, ensurePlugin, pluginSource, preparePlugin, systemGit, type GitRun } from '../plugin-repair';
import { DOCS_SHA, docsFiles, installPlugin } from './plugin-fixture';

const posixOnly = test.skipIf(process.platform === 'win32');
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-repair-'));
  roots.push(d);
  return d;
};

const DOCS = docsPlugin({ marketplace: 'anthropic-agent-skills', plugin: 'document-skills', repo: 'anthropics/skills', sha: DOCS_SHA, skills: ['xlsx', 'docx', 'pptx', 'pdf'] });
const bodhi = (dir: string, version = '2.27.63') => installPlugin(dir, { marketplace: 'bodhi-marketplace', plugin: 'bodhi', version, files: { 'commands/team-up.md': `v${version}` } });
const docs = (dir: string, sha = DOCS_SHA) => installPlugin(dir, { marketplace: 'anthropic-agent-skills', plugin: 'document-skills', version: sha.slice(0, 12), sha, files: docsFiles });
const never: GitRun = async () => {
  throw new Error('git must not run');
};

/** A git that "fetches" by writing the files a repo holds at a ref, and answers rev-parse with that commit. */
function fakeGit(repos: Record<string, { sha: string; files: Record<string, string> }>, calls: Array<{ args: string[]; token: string | null }>): GitRun {
  const fetched = new Map<string, string>();
  return async (args, token) => {
    calls.push({ args, token });
    if (args[0] === 'init') return { code: 0, stdout: '', stderr: '' };
    const dir = args[1];
    if (args[2] === 'fetch') {
      const repo = repos[(args.at(-2) ?? '').replace('https://github.com/', '').replace(/\.git$/, '')];
      if (!repo) return { code: 128, stdout: '', stderr: 'fatal: repository not found' };
      fetched.set(dir, repo.sha);
      for (const [rel, body] of Object.entries(repo.files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[2] === 'rev-parse') return { code: 0, stdout: `${fetched.get(dir)}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

describe('repairing a hire account that lacks a plugin', () => {
  posixOnly('an account with both is left alone', async () => {
    const hire = tmp();
    bodhi(hire);
    expect(await ensurePlugin(hire, BODHI_PLUGIN, { donors: [], git: never })).toBe('present');
  });

  posixOnly('a missing bodhi plugin is copied from another account on this machine, newest version, and registered', async () => {
    const hire = tmp();
    const donor = tmp();
    bodhi(donor, '2.27.35');
    bodhi(donor, '2.27.63');
    expect(pluginSource(hire, BODHI_PLUGIN)).toBeNull();
    expect(await ensurePlugin(hire, BODHI_PLUGIN, { donors: [hire, tmp(), donor], git: never })).toBe('copied');
    const source = pluginSource(hire, BODHI_PLUGIN) as string;
    expect(source).toBe(path.join(hire, 'plugins', 'cache', 'bodhi-marketplace', 'bodhi', '2.27.63'));
    expect(fs.readFileSync(path.join(source, 'commands', 'team-up.md'), 'utf8')).toBe('v2.27.63');
    const known = JSON.parse(fs.readFileSync(path.join(hire, 'plugins', 'known_marketplaces.json'), 'utf8'));
    expect(known['bodhi-marketplace'].installLocation).toBe(path.join(hire, 'plugins', 'marketplaces', 'bodhi-marketplace'));
    const installed = JSON.parse(fs.readFileSync(path.join(hire, 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(installed.plugins['bodhi@bodhi-marketplace'][0]).toMatchObject({ installPath: source, version: '2.27.63' });
    expect(fs.readdirSync(path.join(hire, 'plugins')).filter((n) => n.startsWith('.crew-repair'))).toEqual([]);
  });

  posixOnly('an account with the plugin cached but no marketplace is repaired too', async () => {
    const hire = tmp();
    const donor = tmp();
    bodhi(hire);
    bodhi(donor);
    fs.rmSync(path.join(hire, 'plugins', 'marketplaces'), { recursive: true });
    expect(await ensurePlugin(hire, BODHI_PLUGIN, { donors: [donor], git: never })).toBe('copied');
    expect(fs.existsSync(path.join(hire, 'plugins', 'marketplaces', 'bodhi-marketplace', '.claude-plugin', 'marketplace.json'))).toBe(true);
  });

  posixOnly('with no donor the bodhi plugin is fetched with the owner token, from the repo its marketplace names', async () => {
    const hire = tmp();
    const calls: Array<{ args: string[]; token: string | null }> = [];
    const git = fakeGit({
      'Software-Development-LLC/bodhi-claude-marketplace': { sha: 'a'.repeat(40), files: { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'bodhi-marketplace', plugins: [{ name: 'bodhi', source: { source: 'github', repo: 'Software-Development-LLC/claude-team-workflow', ref: 'main' }, version: '2.27.55' }] }) } },
      'Software-Development-LLC/claude-team-workflow': { sha: 'b'.repeat(40), files: { '.claude-plugin/plugin.json': '{"name":"bodhi","version":"2.27.70"}', 'commands/team-up.md': 'fetched' } },
    }, calls);
    let asked = 0;
    expect(await ensurePlugin(hire, BODHI_PLUGIN, { donors: [tmp()], git, token: async () => (asked++, 'ghu_owner') })).toBe('cloned');
    expect(asked).toBe(1);
    expect(calls.filter((c) => c.args[2] === 'fetch').map((c) => [...c.args.slice(6), c.token])).toEqual([
      ['--end-of-options', 'https://github.com/Software-Development-LLC/bodhi-claude-marketplace.git', 'HEAD', 'ghu_owner'],
      ['--end-of-options', 'https://github.com/Software-Development-LLC/claude-team-workflow.git', 'main', 'ghu_owner'],
    ]);
    expect(calls.every((c) => !c.args.join(' ').includes('ghu_owner'))).toBe(true);
    const source = pluginSource(hire, BODHI_PLUGIN) as string;
    expect(path.basename(source)).toBe('2.27.70');
    expect(fs.readFileSync(path.join(source, 'commands', 'team-up.md'), 'utf8')).toBe('fetched');
  });

  posixOnly('a hold comes only when the repair fails: no donor and no owner token, or a fetch that fails', async () => {
    const hire = tmp();
    const noToken = ensurePlugin(hire, BODHI_PLUGIN, { donors: [], git: never, token: async () => null });
    await expect(noToken).rejects.toBeInstanceOf(PluginUnavailable);
    await expect(noToken).rejects.toThrow("owner's GitHub token");
    const failing = ensurePlugin(hire, BODHI_PLUGIN, { donors: [], git: fakeGit({}, []), token: async () => 't' });
    await expect(failing).rejects.toThrow('repository not found');
    await expect(ensurePlugin(hire, DOCS, { donors: [] })).rejects.toMatchObject({ plugin: 'docs' });
  });
});

describe('the document skills', () => {
  test('the pin must be a full commit', () => {
    expect(() => docsPlugin({ marketplace: 'm', plugin: 'p', repo: 'a/b', sha: 'main', skills: ['xlsx'] })).toThrow('not a commit');
  });

  posixOnly('are copied only from an account on the pinned commit, else fetched public at the pin with no token', async () => {
    const hire = tmp();
    const stale = tmp();
    docs(stale, 'e'.repeat(40));
    const calls: Array<{ args: string[]; token: string | null }> = [];
    const git = fakeGit({ 'anthropics/skills': { sha: DOCS_SHA, files: { ...docsFiles, '.claude-plugin/marketplace.json': JSON.stringify({ name: 'anthropic-agent-skills', plugins: [{ name: 'document-skills', source: './' }] }) } } }, calls);
    expect(await ensurePlugin(hire, DOCS, { donors: [stale], git, token: async () => 'never-asked' })).toBe('cloned');
    expect(calls.find((c) => c.args[2] === 'fetch')).toMatchObject({ args: expect.arrayContaining([DOCS_SHA]), token: null });
    const installed = JSON.parse(fs.readFileSync(path.join(hire, 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(installed.plugins['document-skills@anthropic-agent-skills'][0].gitCommitSha).toBe(DOCS_SHA);

    const other = tmp();
    expect(await ensurePlugin(other, DOCS, { donors: [stale, hire], git: never })).toBe('copied');
  });

  posixOnly("a run's copy holds the four document skills under a manifest, and no other skill", async () => {
    const hire = tmp();
    docs(hire);
    const dest = path.join(tmp(), 'plugin-docs');
    expect((await preparePlugin(DOCS, hire, dest, { donors: [] })).outcome).toBe('present');
    expect(JSON.parse(fs.readFileSync(path.join(dest, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual({ name: 'document-skills' });
    expect(fs.readdirSync(path.join(dest, 'skills')).sort()).toEqual(['docx', 'pdf', 'pptx', 'xlsx']);
  });
});

describe('the git a repair runs', () => {
  test('is named by absolute path; a bare name that PATH would resolve is refused', () => {
    expect(() => systemGit('git')).toThrow('git must be an absolute path');
    expect(typeof systemGit(path.resolve('/usr/bin/git'))).toBe('function');
  });
});
