import { describe, expect, test } from 'bun:test';
import { CREW_TOOL_NAMES } from '../../protocol';
import { WSL_BIN_DIR, WSL_NODE_DIR, buildWslRunSettings, isUnder, wslHirePaths, type WslSandboxInput } from '../sandbox-settings';

const H = '/home/crew/.bodhilander/crew/hires/h1';
const input = (over: Partial<WslSandboxInput> = {}): WslSandboxInput => ({
  hireId: 'h1',
  scope: 'owner',
  uid: 1000,
  configDir: '/home/crew/.bodhilander/crew/accounts/a1',
  accountDirs: ['/home/crew/.bodhilander/crew/accounts/a2'],
  clones: [`${H}/projects/repo`],
  runDir: '/tmp/cr-1000/abcdefgh',
  tmpDir: '/tmp/crt-1000/0123456789abcdef0123456789abcdef',
  levels: {
    '/home': ['crew', 'ubuntu'],
    '/home/crew': ['.bodhilander', '.bashrc'],
    '/home/crew/.bodhilander': ['crew'],
    '/home/crew/.bodhilander/crew': ['hires', 'accounts', 'node', 'bin'],
    '/home/crew/.bodhilander/crew/hires': ['h1', 'h2'],
  },
  allowedDomains: ['api.anthropic.com'],
  ...over,
});

describe('WSL2 run settings', () => {
  test('a run never starts without its sandbox, and nothing leaves it', () => {
    const s = buildWslRunSettings(input()).sandbox;
    expect(s.allowUnsandboxedCommands).toBe(false);
    expect(s.failIfUnavailable).toBe(true);
    expect(s).not.toHaveProperty('excludedCommands');
  });

  test('reads are denied by default: /home and /mnt whole, plus the WSL and WSLg paths and the socket root', () => {
    const fs = buildWslRunSettings(input()).sandbox.filesystem;
    for (const p of ['/home', '/mnt', '/run/WSL', '/init', '/mnt/wslg', '/tmp/.X11-unix', '/tmp/cr-1000', '/tmp/cc-socks', '/tmp/cc-socks-1000']) expect(fs.denyRead).toContain(p);
    expect(fs.denyRead).toContain('/tmp/crt-1000/0123456789abcdef0123456789abcdef/cc-socks');
  });

  test("Bash can read no process's environ, while the rest of /proc stays readable", () => {
    const fs = buildWslRunSettings(input()).sandbox.filesystem;
    expect(fs.denyRead).toContain('/proc/*/environ');
    expect(fs.denyRead).not.toContain('/proc');
  });

  test('only the run own paths are opened again, the install dirs read-only', () => {
    const s = buildWslRunSettings(input()).sandbox;
    expect(s.filesystem.allowRead).toEqual([`${H}/owner`, `${H}/circle`, `${H}/projects/repo`, `${H}/git-drop`, `${H}/skills`, `${H}/empty-shell`, `${H}/gh-config`, `${H}/git`, `${H}/mirrors`, `${H}/plugin`, `${H}/plugin-docs`, WSL_NODE_DIR, WSL_BIN_DIR, '/home/crew/.bodhilander/crew/runtime', '/tmp/cr-1000/abcdefgh']);
    expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining([`${H}/git`, `${H}/mirrors`, `${H}/plugin`, `${H}/plugin-docs`, WSL_NODE_DIR, WSL_BIN_DIR, '/home/crew/.bodhilander/crew/runtime', '/mnt', '/run/WSL', '/init']));
    expect(s.filesystem.allowRead).not.toContain(`${H}/run`);
    expect(s.filesystem.allowWrite).toContain(`${H}/git-drop`);
    expect(s.network.allowAllUnixSockets).toBe(true);
    expect(s.network).not.toHaveProperty('allowUnixSockets');
  });

  test("each cwd's knowledge/ is read with the cwd and never written", () => {
    for (const scope of ['owner', 'circle'] as const) {
      const s = buildWslRunSettings(input({ scope }));
      const k = `${H}/${scope}/knowledge`;
      expect(s.sandbox.filesystem.allowRead.some((r) => isUnder(k, r))).toBe(true);
      expect(s.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([`${H}/owner/knowledge`, `${H}/circle/knowledge`]));
      expect(s.permissions.deny).toEqual(expect.arrayContaining([`Write(/${k}/**)`, `Edit(/${k}/**)`]));
    }
  });

  test('a circle run reads and writes circle/ only', () => {
    const fs = buildWslRunSettings(input({ scope: 'circle' })).sandbox.filesystem;
    expect(fs.allowWrite).toEqual([`${H}/circle`, '/tmp/crt-1000/0123456789abcdef0123456789abcdef']);
    expect(fs.allowRead).not.toContain(`${H}/owner`);
    expect(fs.denyRead).toContain(`${H}/owner`);
  });

  test("a circle run never reads the mirrors, which hold the owner's repos", () => {
    const s = buildWslRunSettings(input({ scope: 'circle' }));
    expect(s.sandbox.filesystem.allowRead).not.toContain(`${H}/mirrors`);
    expect(s.sandbox.filesystem.denyRead).toContain(`${H}/mirrors`);
    expect(s.permissions.deny).toContain(`Read(/${H}/mirrors/**)`);
  });

  test("a circle run's file tools and Bash never read the owner's clones", () => {
    const s = buildWslRunSettings(input({ scope: 'circle' }));
    expect(s.sandbox.filesystem.denyRead).toContain(`${H}/repos`);
    expect(s.permissions.deny).toContain(`Read(/${H}/repos/**)`);
    expect(buildWslRunSettings(input({ scope: 'owner' })).permissions.deny).not.toContain(`Read(/${H}/repos/**)`);
  });

  test('the TMPDIR is writable and never under a denyRead', () => {
    const fs = buildWslRunSettings(input()).sandbox.filesystem;
    expect(fs.allowWrite).toContain('/tmp/crt-1000/0123456789abcdef0123456789abcdef');
    expect(() => buildWslRunSettings(input({ tmpDir: '/home/crew/tmp/x' }))).toThrow(/TMPDIR/);
    expect(() => buildWslRunSettings(input({ tmpDir: '/tmp/cr-1000/x' }))).toThrow(/TMPDIR/);
  });

  test('every account dir is denied, ours included', () => {
    const s = buildWslRunSettings(input());
    expect(s.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/home/crew/.bodhilander/crew/accounts/a1', '/home/crew/.bodhilander/crew/accounts/a2']));
    expect(s.permissions.deny).toContain('Read(//home/crew/.bodhilander/crew/accounts/a1/**)');
  });

  test('the file tools deny every entry beside the hire path at each level, and /mnt', () => {
    const deny = buildWslRunSettings(input()).permissions.deny;
    for (const p of ['/home/ubuntu', '/home/crew/.bashrc', '/home/crew/.bodhilander/crew/accounts', '/home/crew/.bodhilander/crew/node', '/home/crew/.bodhilander/crew/hires/h2', '/mnt']) expect(deny).toContain(`Read(/${p})`);
    for (const p of ['/home/crew', '/home/crew/.bodhilander/crew/hires/h1']) expect(deny).not.toContain(`Read(/${p})`);
  });

  test('a run dir outside the socket root is refused', () => {
    expect(() => buildWslRunSettings(input({ runDir: '/tmp/elsewhere' }))).toThrow();
  });

  test('paths are posix whatever the host', () => {
    expect(wslHirePaths('h1').owner).toBe(`${H}/owner`);
  });
});

describe('WSL2 per-level file-tool denies', () => {
  const levels = input().levels;
  test('a level whose listing is empty, missing or lacks the next step is refused, not left open', () => {
    const steps: Array<[string, string]> = [['/home', 'crew'], ['/home/crew', '.bodhilander'], ['/home/crew/.bodhilander', 'crew'], ['/home/crew/.bodhilander/crew', 'hires'], ['/home/crew/.bodhilander/crew/hires', 'h1']];
    for (const [level, next] of steps) {
      const names = new RegExp(`listing of ${level} does not hold ${next}\\b`);
      expect(() => buildWslRunSettings(input({ levels: { ...levels, [level]: [] } }))).toThrow(names);
      expect(() => buildWslRunSettings(input({ levels: { ...levels, [level]: levels[level].filter((e) => e !== next) } }))).toThrow(names);
      const { [level]: _gone, ...rest } = levels;
      expect(() => buildWslRunSettings(input({ levels: rest }))).toThrow(names);
    }
  });

  test('a hire folder outside /home is refused by name', () => {
    expect(() => buildWslRunSettings(input({ hireId: '../../../../../etc' }))).toThrow('the hire folder is not under /home: /etc');
  });

  test('every other entry at each level is denied, and the step toward the hire is not', () => {
    const { deny } = buildWslRunSettings(input()).permissions;
    for (const p of ['/home/ubuntu', '/home/crew/.bashrc', '/home/crew/.bodhilander/crew/accounts', '/home/crew/.bodhilander/crew/hires/h2']) expect(deny).toContain(`Read(/${p}/**)`);
    for (const p of ['/home/crew', '/home/crew/.bodhilander', '/home/crew/.bodhilander/crew/hires', H]) expect(deny).not.toContain(`Read(/${p}/**)`);
  });
});

describe('what a WSL2 run may do without a card', () => {
  const crewTools = [...CREW_TOOL_NAMES.map((t) => `mcp__crew_tools__${t}`), 'mcp__crew_approve__request_approval'];
  const skillReads = ['Read', 'Glob', 'Grep'].flatMap((t) => [`${t}(/${H}/skills)`, `${t}(/${H}/skills/**)`]);
  const readDenyCovers = (deny: string[], p: string) =>
    deny.some((r) => {
      const m = /^(?:Read|Glob|Grep)\(\/(\/.*?)(?:\/\*\*)?\)$/.exec(r);
      return !!m && isUnder(p, m[1]);
    });

  test('the self-checked Crew tools and reads of skills/ are allowed in both scopes', () => {
    for (const scope of ['owner', 'circle'] as const) {
      const { allow, deny } = buildWslRunSettings(input({ scope })).permissions;
      expect(allow).toEqual([...crewTools, ...skillReads]);
      expect(readDenyCovers(deny, `${H}/run`)).toBe(true);
      expect(readDenyCovers(deny, wslHirePaths('h1').skills)).toBe(false);
    }
  });
});
