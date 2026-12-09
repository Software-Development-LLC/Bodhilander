import { describe, expect, test } from 'bun:test';
import { CREW_TOOL_NAMES } from '../../protocol';
import { BUILD_NETWORK_ALLOWLIST, BUILD_TOOLS, FORCE_PUSH_RULES, buildRunSettings, isUnder, namedDenyCovers, projectsEntry, sendFileAccess } from '../sandbox-settings';
import * as path from 'path';
import { hirePaths } from '../scope';

// Runs inside WSL2 on Windows, never natively, so native Windows CI skips it.
const posixOnly = test.skipIf(process.platform === 'win32');

const paths = hirePaths('/ud', 'h1');
const input = (scope: 'owner' | 'circle') => ({
  paths, scope, configDir: '/acct/a1', accountDirs: ['/acct/a1', '/acct/a2'], userData: '/ud',
  userDataEntries: ['crew', 'bodhilander.db', 'claude-accounts'], crewEntries: ['h1', 'h2'], home: '/Users/b',
  sockets: ['/tmp/cr-501/h1.sock'], socketRoot: '/tmp/cr-501', allowedDomains: ['api.anthropic.com'],
});

const DATA = '/System/Volumes/Data';
// /Users is also /System/Volumes/Data/Users, and a matcher may map either spelling onto the other.
const spellings = (p: string) => {
  if (isUnder(p, '/Users')) return [p, `${DATA}${p}`];
  if (isUnder(p, `${DATA}/Users`)) return [p, p.slice(DATA.length)];
  return [p];
};
// A matcher that maps neither spelling onto the other.
const literal = (p: string) => [p];
const toolDenyCovers = (deny: string[], tool: string, p: string, spell = spellings) =>
  deny.some((r) => {
    const m = new RegExp(`^${tool}\\(/(/.*?)(?:/\\*\\*)?\\)$`).exec(r);
    return !!m && spell(p).some((q) => isUnder(q, m[1]));
  });
// Covered only when Read, Glob and Grep all deny it; uncovered only when none does.
const writeDenyCovers = (deny: string[], p: string, spell = spellings) =>
  ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].every((t) => toolDenyCovers(deny, t, p, spell));
const readDenyCovers = (deny: string[], p: string, spell = spellings) => {
  const hits = ['Read', 'Glob', 'Grep'].filter((t) => toolDenyCovers(deny, t, p, spell)).length;
  if (hits !== 0 && hits !== 3) throw new Error(`only ${hits} of Read, Glob and Grep deny ${p}`);
  return hits === 3;
};

describe('run settings', () => {
  posixOnly('an owner run writes its hire folder only, and reads no account, keychain, other hire or userData', () => {
    const s = buildRunSettings(input('owner'));
    expect(s.autoMemoryEnabled).toBe(false);
    expect(s.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(s.sandbox.failIfUnavailable).toBe(true);
    expect(s.sandbox).not.toHaveProperty('excludedCommands');
    expect(s.sandbox.filesystem.allowWrite).toEqual(['/ud/crew/h1/owner', '/ud/crew/h1/circle', '/ud/crew/h1/git-drop']);
    expect(s.sandbox.filesystem.allowRead).not.toContain('/ud/crew/h1/git-drop');
    expect(s.permissions.deny).toContain('Read(//ud/crew/h1/git-drop/**)');
    expect(s.sandbox.filesystem.denyRead).toContain('/ud/crew/h1/git-drop');
    expect(s.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/acct/a1', '/acct/a2', '/Users/b/Library/Keychains', '/ud/crew/h2', '/ud/bodhilander.db', '/ud/claude-accounts']));
    expect(s.sandbox.filesystem.denyRead).not.toContain('/ud/crew/h1');
    expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(['/ud/crew/h1/.claude', '/ud/crew/h1/CLAUDE.md', paths.skills, '/tmp/cr-501']));
    expect(s.permissions.deny).toEqual(expect.arrayContaining(['Read(//acct/a1/**)', 'Read(//proc/**)', 'Grep(//dev/fd/**)', 'Write(//ud/crew/h1/CLAUDE.md)', 'Edit(//ud/crew/h1/.claude/**)']));
    expect(s.sandbox.network).toEqual({ allowedDomains: ['api.anthropic.com'], allowUnixSockets: ['/tmp/cr-501/h1.sock'] });
  });

  posixOnly("each cwd's knowledge/ is read with the cwd and never written, by Bash or the file tools", () => {
    for (const scope of ['owner', 'circle'] as const) {
      const s = buildRunSettings(input(scope));
      const k = `${scope === 'owner' ? paths.owner : paths.circle}/knowledge`;
      expect(s.sandbox.filesystem.allowRead.some((r) => isUnder(k, r))).toBe(true);
      expect(s.sandbox.filesystem.denyRead.some((d) => isUnder(k, d))).toBe(false);
      expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([`${paths.owner}/knowledge`, `${paths.circle}/knowledge`]));
      expect(s.permissions.deny).toEqual(expect.arrayContaining([`Write(/${k}/**)`, `Edit(/${k}/**)`]));
    }
  });

  posixOnly('a build writes its own folder and the drop only, keeps off workflows and force-push, and alone reaches the registries', () => {
    const dir = '/ud/crew/h1/builds/b1';
    const s = buildRunSettings({ ...input('owner'), build: { dir } });
    expect(s.sandbox.filesystem.allowWrite).toEqual([dir, '/ud/crew/h1/git-drop']);
    expect(s.sandbox.filesystem.allowRead).toContain(dir);
    expect(s.sandbox.filesystem.allowRead).not.toContain('/ud/crew/h1/owner');
    expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([`${dir}/.claude`, `${dir}/CLAUDE.md`]));
    expect(s.permissions.allow).toEqual(expect.arrayContaining([`Edit(/${dir}/**)`, `Write(/${dir}/**)`, ...BUILD_TOOLS]));
    expect(s.permissions.deny).toEqual(expect.arrayContaining([...FORCE_PUSH_RULES, `Edit(/${dir}/**/.github/workflows/**)`, `Write(/${dir}/**/.github/workflows/**)`]));
    expect(s.sandbox.network).toEqual({ allowedDomains: [...BUILD_NETWORK_ALLOWLIST], allowUnixSockets: ['/tmp/cr-501/h1.sock'], allowLocalBinding: true });
    const chat = buildRunSettings(input('owner'));
    expect(chat.sandbox.network.allowedDomains.some((d) => BUILD_NETWORK_ALLOWLIST.includes(d))).toBe(false);
    expect(BUILD_NETWORK_ALLOWLIST.filter((d) => /github/.test(d))).toEqual([]);
    expect(chat.permissions.allow.some((r) => BUILD_TOOLS.includes(r))).toBe(false);
    expect(() => buildRunSettings({ ...input('owner'), build: { dir: '/ud/crew/h1/owner' } })).toThrow('builds folder');
  });

  posixOnly('a team-up build reads the copied plugin, never writes it, and keeps CLAUDE.md fixed at every level down to its cwd', () => {
    const dir = '/ud/crew/h1/builds/b1';
    const cwd = `${dir}/repos/software-development-llc/bodhi-code`;
    const s = buildRunSettings({ ...input('owner'), build: { dir, cwd } });
    expect(BUILD_TOOLS).toEqual(expect.arrayContaining(['Skill', 'Workflow', 'Agent']));
    expect(s.sandbox.filesystem.allowRead).toContain('/ud/crew/h1/plugin');
    expect(s.sandbox.filesystem.allowWrite.some((w) => isUnder('/ud/crew/h1/plugin', w))).toBe(false);
    expect(s.sandbox.filesystem.denyWrite).toContain('/ud/crew/h1/plugin');
    expect(writeDenyCovers(s.permissions.deny, '/ud/crew/h1/plugin/hooks/hooks.json')).toBe(true);
    expect(readDenyCovers(s.permissions.deny, '/ud/crew/h1/plugin/commands/team-up.md')).toBe(false);
    for (const level of [dir, `${dir}/repos`, `${dir}/repos/software-development-llc`, cwd]) {
      expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([`${level}/CLAUDE.md`, `${level}/.claude`]));
      expect(writeDenyCovers(s.permissions.deny, `${level}/CLAUDE.md`)).toBe(true);
    }
    expect(writeDenyCovers(s.permissions.deny, `${cwd}/initiatives/1/team.yaml`)).toBe(false);
    expect(buildRunSettings(input('owner')).sandbox.filesystem.allowRead).toContain('/ud/crew/h1/plugin');
    expect(() => buildRunSettings({ ...input('owner'), build: { dir, cwd: '/ud/crew/h1/owner' } })).toThrow('inside its folder');
  });

  posixOnly('send_file resolves a build\'s relative paths from its cwd', () => {
    const dir = '/ud/crew/h1/builds/b1';
    const cwd = `${dir}/repos/software-development-llc/bodhi-code`;
    expect(sendFileAccess({ ...input('owner'), build: { dir, cwd } }).cwd).toBe(cwd);
    expect(sendFileAccess({ ...input('owner'), build: { dir } }).cwd).toBe(dir);
  });

  posixOnly('no run can read the owner\'s credential stores under home', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const s = buildRunSettings(input(scope));
      for (const p of ['.ssh', '.aws', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube', '.npmrc', '.git-credentials', 'Library/Application Support/Google/Chrome']) {
        expect(s.sandbox.filesystem.denyRead).toContain(`/Users/b/${p}`);
        expect(s.permissions.deny).toContain(`Read(//Users/b/${p}/**)`);
      }
    }
  });

  posixOnly('a circle run cannot read or write the owner folder or its transcripts', () => {
    const s = buildRunSettings(input('circle'));
    expect(s.sandbox.filesystem.allowWrite).toEqual([paths.circle]);
    const proj = projectsEntry('/acct/a1', paths.owner);
    expect(proj).toBe('/acct/a1/projects/-ud-crew-h1-owner');
    expect(s.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([paths.owner, proj]));
    expect(s.permissions.deny).toEqual(expect.arrayContaining([`Read(/${paths.owner}/**)`, `Write(/${paths.owner}/**)`]));
    expect(buildRunSettings(input('owner')).sandbox.filesystem.denyRead).not.toContain(paths.owner);
  });

  test('a relative path is refused', () => {
    expect(() => buildRunSettings({ ...input('owner'), configDir: 'acct' })).toThrow('must be absolute');
  });
});


describe('reads denied by default on macOS', () => {
  const UD = '/Users/b/Library/Application Support/bodhilander';
  const homePaths = hirePaths(UD, 'h1');
  const tree: Record<string, string[]> = {
    '/Users': ['b', 'alice', 'Shared'],
    '/Users/b': ['Library', 'Documents', '.ssh'],
    '/Users/b/Library': ['Application Support', 'Keychains'],
    '/Users/b/Library/Application Support': ['bodhilander', 'Google'],
    [UD]: ['crew', 'bodhilander.db'],
    [`${UD}/crew`]: ['h1', 'h2'],
  };
  const homeInput = (scope: 'owner' | 'circle', over: Record<string, unknown> = {}) => ({
    ...input(scope), paths: homePaths, userData: UD, userDataEntries: ['crew', 'bodhilander.db'], listDir: (d: string) => tree[d] ?? [], ...over,
  });

  posixOnly("a run never reads its own run/ folder, where its MCP token sits, nor the owner's ~/.claude.json", () => {
    const withConfig = (d: string) => (d === '/Users/b' ? [...tree[d], '.claude.json'] : tree[d] ?? []);
    for (const scope of ['owner', 'circle'] as const) {
      const s = buildRunSettings(homeInput(scope, { listDir: withConfig, home: '/Users/b' }));
      const { allowRead, denyRead } = s.sandbox.filesystem;
      expect(denyRead).toContain('/Users');
      expect(allowRead.some((a) => homePaths.run === a || homePaths.run.startsWith(`${a}/`))).toBe(false);
      expect(allowRead.some((a) => '/Users/b/.claude.json'.startsWith(`${a}/`) || a === '/Users/b')).toBe(false);
      expect(s.permissions.deny).toEqual(expect.arrayContaining([`Read(/${homePaths.run}/**)`, 'Read(//Users/b/.claude.json)', 'Grep(//Users/b/.claude.json)']));
    }
  });

  posixOnly('Bash reads nothing under /Users or /Volumes but what is re-opened, and the named denies stay', () => {
    const s = buildRunSettings(input('owner'));
    expect(s.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/Users', '/Volumes', '/System/Volumes/Data/Users', '/acct/a1', '/Users/b/.ssh', '/ud/crew/h2']));
  });

  test('an owner run re-opens its scope roots, clones and its own run inputs, never run/; it writes owner, circle and clones', () => {
    const s = buildRunSettings({ ...input('owner'), clones: ['/ud/crew/h1/owner/repos/app'] });
    expect(s.sandbox.filesystem.allowRead).toEqual([paths.owner, paths.circle, '/ud/crew/h1/owner/repos/app', paths.skills, paths.shell, paths.ghConfig, paths.git, paths.mirrors, path.join('/ud/crew/h1', 'plugin'), path.join('/ud/crew/h1', 'plugin-docs')]);
    expect(s.sandbox.filesystem.allowRead).not.toContain(paths.run);
    expect(s.sandbox.filesystem.allowWrite).toEqual([paths.owner, paths.circle, '/ud/crew/h1/owner/repos/app', paths.drop]);
    expect(s.sandbox.filesystem.denyWrite).toContain(paths.git);
    expect(s.sandbox.filesystem.denyWrite).toContain(paths.mirrors);
  });

  test('the Crew runtime is read by every run and written by none, and its userData entry is not denied', () => {
    const runtime = '/ud/crew-runtime';
    const base = { ...input('owner'), userDataEntries: ['crew', 'crew-runtime', 'bodhilander.db'], runtime };
    const s = buildRunSettings(base);
    expect(s.sandbox.filesystem.allowRead).toContain(runtime);
    expect(s.sandbox.filesystem.denyWrite).toContain(runtime);
    expect(s.sandbox.filesystem.denyRead).not.toContain(runtime);
    expect(s.sandbox.filesystem.denyRead).toContain(path.join('/ud', 'bodhilander.db'));
    expect(buildRunSettings({ ...base, runtime: undefined }).sandbox.filesystem.denyRead).toContain(path.join('/ud', 'crew-runtime'));
  });

  test('the file tools deny both spellings of /Users whole when the crew folder is outside it', () => {
    const deny = buildRunSettings(input('owner')).permissions.deny;
    for (const p of ['/Users', '/System/Volumes/Data/Users']) expect(deny).toContain(`Read(/${p}/**)`);
  });

  test('Bash cannot read run/ even where userData is outside every default deny', () => {
    const linux = hirePaths('/home/b/.config/Bodhilander', 'h1');
    const s = buildRunSettings({ ...input('owner'), paths: linux, userData: '/home/b/.config/Bodhilander', home: '/home/b' });
    expect(s.sandbox.filesystem.denyRead).toContain(linux.run);
  });

  test('a circle run re-opens circle and clones, never owner, and writes circle only', () => {
    const s = buildRunSettings({ ...input('circle'), clones: ['/ud/crew/h1/clones/app'] });
    expect(s.sandbox.filesystem.allowRead).toEqual([paths.circle, '/ud/crew/h1/clones/app', paths.skills, paths.shell, paths.ghConfig, paths.git, path.join('/ud/crew/h1', 'plugin'), path.join('/ud/crew/h1', 'plugin-docs')]);
    expect(s.sandbox.filesystem.allowWrite).toEqual([paths.circle]);
    expect(s.sandbox.filesystem.denyRead).toContain(paths.mirrors);
    expect(s.permissions.deny).toContain(`Read(/${paths.mirrors}/**)`);
    expect(buildRunSettings(input('owner')).sandbox.filesystem.denyRead).not.toContain(paths.mirrors);
  });

  test("a circle run's file tools and Bash never read the owner's clones", () => {
    const s = buildRunSettings(input('circle'));
    expect(s.sandbox.filesystem.denyRead).toContain(paths.repos);
    expect(s.permissions.deny).toContain(`Read(/${paths.repos}/**)`);
    expect(buildRunSettings(input('owner')).permissions.deny).not.toContain(`Read(/${paths.repos}/**)`);
  });

  test('the app bundle and claude are re-opened only where a default deny covers them', () => {
    const s = buildRunSettings({ ...input('owner'), reopen: ['/Applications/Bodhilander.app', '/Users/b/.local/share/claude/versions', '/Volumes/Dev/Bodhilander/resources/crew/gh-shim'] });
    expect(s.sandbox.filesystem.allowRead).toEqual(expect.arrayContaining(['/Users/b/.local/share/claude/versions', '/Volumes/Dev/Bodhilander/resources/crew/gh-shim']));
    expect(s.sandbox.filesystem.allowRead).not.toContain('/Applications/Bodhilander.app');
  });

  test('a named deny under a re-opened path is refused rather than written', () => {
    expect(() => buildRunSettings({ ...input('owner'), clones: ['/acct'] })).toThrow('named deny');
  });

  posixOnly('the file tools are denied every entry at each level from /Users to the crew folder but the step toward the hire', () => {
    const deny = buildRunSettings(homeInput('owner')).permissions.deny;
    for (const p of ['/Users/alice', '/Users/Shared', '/Users/b/Documents', '/Users/b/.ssh', '/Users/b/Library/Keychains', '/Users/b/Library/Application Support/Google', `${UD}/bodhilander.db`, `${UD}/crew/h2`, '/Volumes', homePaths.run]) {
      expect(deny).toContain(`Read(/${p}/**)`);
      expect(deny).toContain(`Grep(/${p}/**)`);
    }
    for (const p of ['/Users', '/Users/b', '/Users/b/Library', '/Users/b/Library/Application Support', UD, `${UD}/crew`, homePaths.root, homePaths.owner]) {
      expect(deny).not.toContain(`Read(/${p}/**)`);
    }
  });

  posixOnly('the file tools deny neither spelling of /Users itself, while Bash denies both', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const s = buildRunSettings(homeInput(scope));
      for (const p of ['/Users', '/System/Volumes/Data/Users']) {
        for (const t of ['Read', 'Glob', 'Grep']) {
          expect(s.permissions.deny).not.toContain(`${t}(/${p})`);
          expect(s.permissions.deny).not.toContain(`${t}(/${p}/**)`);
        }
        expect(s.sandbox.filesystem.denyRead).toContain(p);
      }
      expect(s.permissions.deny).toContain('Read(//Volumes/**)');
    }
  });

  posixOnly('no file-tool read deny covers skills/, owner/ or a clone under either spelling of /Users', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const clones = [`${homePaths.root}/clones/app`];
      const s = buildRunSettings(homeInput(scope, { clones }));
      const reachable = scope === 'owner' ? [homePaths.skills, homePaths.owner, ...clones] : [homePaths.skills, ...clones];
      for (const p of reachable) for (const q of [p, `${DATA}${p}`]) expect(readDenyCovers(s.permissions.deny, q)).toBe(false);
      const denied = [homePaths.run, homePaths.drop, '/Users/b/.ssh', '/Users/b/Library/Keychains', `${UD}/crew/h2`, `${UD}/bodhilander.db`, '/Users/alice/x'];
      const circleOnly = scope === 'circle' ? [homePaths.owner, homePaths.mirrors, homePaths.repos] : [];
      for (const p of [...denied, ...circleOnly]) {
        expect(readDenyCovers(s.permissions.deny, p, literal)).toBe(true);
        expect(readDenyCovers(s.permissions.deny, `${DATA}${p}`, literal)).toBe(true);
      }
    }
  });

  posixOnly('every file-tool read deny under /Users is also written under /System/Volumes/Data', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const { deny } = buildRunSettings(homeInput(scope)).permissions;
      const users = deny.filter((r) => /^(Read|Glob|Grep)\(\/\/Users\//.test(r));
      expect(users.length).toBeGreaterThan(0);
      for (const r of users) expect(deny).toContain(r.replace('(//Users/', `(/${DATA}/Users/`));
    }
  });

  posixOnly('a level entry differing from the path only in case is the step toward the hire where case folds', () => {
    const AS = '/Users/b/Library/Application Support';
    const cased = (d: string) => (d === AS ? ['Bodhilander', 'Google'] : tree[d] ?? []);
    for (const scope of ['owner', 'circle'] as const) {
      const { deny } = buildRunSettings(homeInput(scope, { listDir: cased, foldCase: true })).permissions;
      expect(deny).toContain(`Read(/${AS}/Google/**)`);
      expect(deny).toContain(`Read(/${DATA}${AS}/Google/**)`);
      const folded = deny.map((r) => r.replace(/\(.*\)$/, (m) => m.toLowerCase()));
      for (const p of [`${AS}/Bodhilander`, homePaths.skills, `${DATA}${homePaths.skills}`]) expect(readDenyCovers(folded, p.toLowerCase())).toBe(false);
      expect(readDenyCovers(deny, homePaths.run, literal)).toBe(true);
    }
    expect(() => buildRunSettings(homeInput('owner', { listDir: cased, foldCase: false }))).toThrow(AS);
    const both = (d: string) => (d === AS ? ['Bodhilander', 'bodhilander', 'Google'] : tree[d] ?? []);
    const exact = buildRunSettings(homeInput('owner', { listDir: both, foldCase: true })).permissions.deny;
    expect(exact).toContain(`Read(/${AS}/Bodhilander/**)`);
    expect(readDenyCovers(exact, homePaths.skills)).toBe(false);
    const byDefault = () => buildRunSettings(homeInput('owner', { listDir: cased }));
    if (process.platform === 'darwin') expect(byDefault).not.toThrow();
    else expect(byDefault).toThrow(AS);
  });

  posixOnly('below a level matched by folding case, every deny holds under the userData and the on-disk spelling', () => {
    const AS = '/Users/b/Library/Application Support';
    const twice = (d: string) => {
      if (d === AS) return ['Bodhilander', 'Google'];
      if (d === UD) return ['Crew', 'bodhilander.db'];
      return tree[d] ?? [];
    };
    const onDisk = (p: string) => p.replace(`${AS}/bodhilander/crew`, `${AS}/Bodhilander/Crew`).replace(`${AS}/bodhilander`, `${AS}/Bodhilander`);
    for (const scope of ['owner', 'circle'] as const) {
      const clones = [`${homePaths.root}/clones/app`];
      const { deny } = buildRunSettings(homeInput(scope, { listDir: twice, foldCase: true, clones })).permissions;
      const circleOnly = scope === 'circle' ? [homePaths.owner, homePaths.mirrors, homePaths.repos] : [];
      for (const p of [homePaths.run, homePaths.drop, `${UD}/crew/h2`, `${UD}/bodhilander.db`, ...circleOnly]) {
        for (const q of [p, onDisk(p)]) for (const r of [q, `${DATA}${q}`]) expect(readDenyCovers(deny, r, literal)).toBe(true);
      }
      expect(onDisk(`${UD}/crew/h2`)).toBe(`${AS}/Bodhilander/Crew/h2`);
      expect(deny).toContain(`Read(/${AS}/Bodhilander/bodhilander.db/**)`);
      const reachable = scope === 'owner' ? [homePaths.skills, homePaths.owner, ...clones] : [homePaths.skills, ...clones];
      const folded = deny.map((r) => r.replace(/\(.*\)$/, (m) => m.toLowerCase()));
      for (const p of reachable) {
        for (const q of [p, onDisk(p)]) for (const r of [q, `${DATA}${q}`]) {
          expect(readDenyCovers(deny, r)).toBe(false);
          expect(readDenyCovers(folded, r.toLowerCase())).toBe(false);
        }
      }
    }
  });

  posixOnly('every write deny holds under the userData, on-disk and Data spellings', () => {
    const AS = '/Users/b/Library/Application Support';
    const twice = (d: string) => {
      if (d === AS) return ['Bodhilander', 'Google'];
      if (d === UD) return ['Crew', 'bodhilander.db'];
      return tree[d] ?? [];
    };
    const onDisk = (p: string) => p.replace(`${AS}/bodhilander/crew`, `${AS}/Bodhilander/Crew`).replace(`${AS}/bodhilander`, `${AS}/Bodhilander`);
    const accts = { configDir: `${UD}/claude-accounts/a1`, accountDirs: [`${UD}/claude-accounts/a1`, `${UD}/claude-accounts/a2`] };
    for (const scope of ['owner', 'circle'] as const) {
      const { deny } = buildRunSettings(homeInput(scope, { listDir: twice, foldCase: true, ...accts })).permissions;
      const steering = [homePaths.root, homePaths.owner, homePaths.circle].flatMap((d) => [`${d}/.claude`, `${d}/CLAUDE.md`]).concat(`${homePaths.owner}/knowledge`, `${homePaths.circle}/knowledge`);
      const scoped = scope === 'circle' ? [homePaths.owner, projectsEntry(accts.configDir, homePaths.owner)] : [];
      const written = [...accts.accountDirs, `${UD}/crew/h2`, ...steering, homePaths.skills, homePaths.run, homePaths.shell, homePaths.ghConfig, homePaths.git, homePaths.mirrors, ...scoped];
      for (const p of written) {
        for (const q of [p, onDisk(p)]) for (const r of [q, `${DATA}${q}`]) expect(writeDenyCovers(deny, r, literal)).toBe(true);
      }
      const users = deny.filter((r) => /^(Write|Edit|MultiEdit|NotebookEdit)\(\/\/Users\//.test(r));
      expect(users.length).toBeGreaterThan(0);
      for (const r of users) expect(deny).toContain(r.replace('(//Users/', `(/${DATA}/Users/`));
    }
  });

  posixOnly('/Volumes is denied to the file tools under its Data-volume firmlink too', () => {
    const { deny } = buildRunSettings(homeInput('owner')).permissions;
    for (const t of ['Read', 'Glob', 'Grep']) expect(deny).toContain(`${t}(/${DATA}/Volumes/**)`);
    expect(readDenyCovers(deny, `${DATA}/Volumes/Ext/x`, literal)).toBe(true);
    const ext = '/Volumes/Ext/ud';
    const s = buildRunSettings({ ...input('owner'), paths: hirePaths(ext, 'h1'), userData: ext });
    for (const p of [`${ext}/crew/h2`, `${ext}/bodhilander.db`]) expect(readDenyCovers(s.permissions.deny, `${DATA}${p}`, literal)).toBe(true);
    expect(writeDenyCovers(s.permissions.deny, `${DATA}${ext}/crew/h2`, literal)).toBe(true);
  });

  posixOnly('a hire folder under /Users with no listing is refused, so the levels are never skipped', () => {
    expect(() => buildRunSettings(homeInput('owner', { listDir: undefined }))).toThrow('listing');
  });

  posixOnly('a level whose listing fails or lacks the next step is refused, not left open', () => {
    for (const level of ['/Users', '/Users/b', '/Users/b/Library', UD, `${UD}/crew`]) {
      const next = path.relative(level, homePaths.root).split('/')[0];
      const names = new RegExp(`listing of ${level} does not hold ${next}\\b`);
      const missing = (d: string) => (d === level ? [] : tree[d] ?? []);
      expect(() => buildRunSettings(homeInput('owner', { listDir: missing }))).toThrow(names);
      const without = (d: string) => (d === level ? tree[d].filter((e) => e !== next) : tree[d] ?? []);
      expect(() => buildRunSettings(homeInput('owner', { listDir: without }))).toThrow(names);
    }
  });

  posixOnly('send_file is checked against the named denies, not the default /Users deny', () => {
    const i = homeInput('circle');
    expect(namedDenyCovers(i, '/Users/b/.ssh/id_ed25519')).toBe(true);
    expect(namedDenyCovers(i, '/acct/a1/.credentials.json')).toBe(true);
    expect(namedDenyCovers(i, `${homePaths.owner}/notes.md`)).toBe(true);
    expect(namedDenyCovers(i, `${UD}/crew/h2/owner/x`)).toBe(true);
    expect(namedDenyCovers(i, `${homePaths.circle}/report.pdf`)).toBe(false);
    expect(namedDenyCovers(i, '/Users/b/Documents/report.pdf')).toBe(false);
  });
});

const CREW_TOOLS = [...CREW_TOOL_NAMES.map((t) => `mcp__crew_tools__${t}`), 'mcp__crew_approve__request_approval'];
const SKILL_READS = (skills: string) => ['Read', 'Glob', 'Grep'].flatMap((t) => [`${t}(/${skills})`, `${t}(/${skills}/**)`]);

describe('what a run may do without a card', () => {
  test('the self-checked Crew tools and reads of skills/ are allowed, and nothing else', () => {
    for (const scope of ['owner', 'circle'] as const) {
      expect(buildRunSettings(input(scope)).permissions.allow).toEqual([...CREW_TOOLS, ...SKILL_READS(paths.skills)]);
    }
  });

  test('start_build is self-checked: it raises its own build card, and no wildcard rule is allowed', () => {
    const { allow } = buildRunSettings(input('owner')).permissions;
    expect(allow).toContain('mcp__crew_tools__start_build');
    expect(allow.some((r) => r.includes('*') && !r.endsWith('/**)'))).toBe(false);
  });

  posixOnly('no file-tool read deny covers skills/, at any level from /Users down', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const ud = '/Users/b/Library/Application Support/bodhilander';
      const hp = hirePaths(ud, 'h1');
      const tree: Record<string, string[]> = {
        '/Users': ['b', 'other'], '/Users/b': ['Library', 'other'], '/Users/b/Library': ['Application Support', 'other'],
        '/Users/b/Library/Application Support': ['bodhilander', 'other'], [ud]: ['crew', 'other'], [`${ud}/crew`]: ['h1', 'h2'],
      };
      const listDir = (d: string) => tree[d];
      const s = buildRunSettings({ ...input(scope), paths: hp, userData: ud, userDataEntries: ['crew', 'bodhilander.db'], listDir });
      expect(readDenyCovers(s.permissions.deny, hp.run)).toBe(true);
      expect(readDenyCovers(s.permissions.deny, hp.skills)).toBe(false);
      expect(s.permissions.allow).toEqual([...CREW_TOOLS, ...SKILL_READS(hp.skills)]);
    }
  });
});
