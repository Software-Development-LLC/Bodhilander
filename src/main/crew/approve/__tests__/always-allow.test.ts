import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { alwaysAllowRule, chatRule, covers, isAllowableRule, isProtectedPath, ruleFor } from '../always-allow';
import { cardLines, changesProduction, scriptPath, usesKeychain } from '../card';

const bash = (command: string) => ({ tool: 'Bash', input: { command } });
const rule = (r: ReturnType<typeof alwaysAllowRule>) => (r.ok ? r.rule : r.reason);

describe('alwaysAllowRule', () => {
  test('writes the narrowest rule a listed CLI allows, and refuses the rest', () => {
    expect(rule(alwaysAllowRule(bash('gh pr view 12 --json title')))).toBe('Bash(gh pr view:*)');
    expect(rule(alwaysAllowRule(bash('git status')))).toBe('denied');
    expect(rule(alwaysAllowRule(bash('gh pr create --title x')))).toBe('free-text');
    expect(rule(alwaysAllowRule(bash('gh api /user')))).toBe('denied');
    expect(rule(alwaysAllowRule(bash('git push origin x')))).toBe('denied');
    expect(rule(alwaysAllowRule(bash('git credential-osxkeychain get')))).toBe('denied');
    expect(rule(alwaysAllowRule(bash('python3 x.py')))).toBe('runner');
    expect(rule(alwaysAllowRule(bash('gh pr view 1 && rm -rf /')))).toBe('compound');
    expect(rule(alwaysAllowRule(bash('gh')))).toBe('bare-program');
    expect(rule(alwaysAllowRule(bash('make build')))).toBe('not-listed');
    expect(rule(alwaysAllowRule(bash('gh pr merge 1')))).toBe('denied');
  });

  test('a file rule is the absolute path, never a dot path or a glob; a disallowed tool gets none', () => {
    expect(rule(alwaysAllowRule({ tool: 'Read', input: { file_path: '/Users/a/notes.md' } }))).toBe('Read(//Users/a/notes.md)');
    expect(rule(alwaysAllowRule({ tool: 'Edit', input: { file_path: '/Users/a/.git/config' } }))).toBe('protected-path');
    expect(rule(alwaysAllowRule({ tool: 'Edit', input: { file_path: '/Users/a/CLAUDE.md' } }))).toBe('protected-path');
    expect(rule(alwaysAllowRule({ tool: 'Read', input: { file_path: '/Users/*/x' } }))).toBe('wildcard');
    expect(rule(alwaysAllowRule({ tool: 'Read', input: { file_path: 'rel/x' } }))).toBe('unparsed');
    expect(rule(alwaysAllowRule({ tool: 'WebFetch', input: { url: 'https://a.example' } }))).toBe('not-granted');
  });
});

describe('chatRule and matching', () => {
  test('the chat rule is the Always rule where one exists, else the exact command', () => {
    expect(rule(chatRule('gh pr view 3'))).toBe('Bash(gh pr view:*)');
    expect(rule(chatRule(' ls -la src '))).toBe('Bash(ls -la src)');
    expect(rule(chatRule('echo "a  b"'))).toBe('Bash(echo "a  b")');
    expect(rule(chatRule('bash -c x'))).toBe('runner');
    expect(rule(chatRule('rm -rf x'))).toBe('Bash(rm -rf x)');
    for (const c of ['make build fast', 'yarn build', 'pnpm test', 'cargo run', 'go test ./...', 'pytest', 'just ci', 'gradle build', './gradlew build', 'mvn test', 'rake spec', 'jest', 'vitest run', 'tsc -p x']) {
      expect(chatRule(c).ok).toBe(false);
    }
    expect(rule(chatRule('curl https://x'))).toBe('Bash(curl https://x)');
    expect(rule(chatRule('echo a:*'))).toBe('wildcard');
  });

  test('an exact chat rule covers that command and nothing longer or different', () => {
    expect(covers('Bash(make build fast)', 'make build fast')).toBe(true);
    expect(covers('Bash(make build fast)', ' make build fast ')).toBe(true);
    expect(covers('Bash(make build fast)', 'make  build fast')).toBe(false);
    expect(covers('Bash(echo "a b")', 'echo "a     b"')).toBe(false);
    expect(covers('Bash(make build fast)', 'make build fast x')).toBe(false);
    expect(covers('Bash(make build fast)', 'make build')).toBe(false);
    expect(covers('Bash(make build)', 'make build; rm -rf x')).toBe(false);
    expect(ruleFor(bash('make deploy prod'), ['Bash(make deploy)'])).toBeUndefined();
  });

  test('no rule of either kind ever covers git', () => {
    for (const c of ['git status', 'git log --oneline', 'git diff', 'git show HEAD', 'git blame x', 'git rev-parse HEAD', 'git --version', 'git reset --hard']) {
      expect(alwaysAllowRule(bash(c)).ok).toBe(false);
      expect(chatRule(c).ok).toBe(false);
    }
    expect(isAllowableRule('Bash(git log:*)')).toBe(false);
    expect(isAllowableRule('Bash(git status:*)')).toBe(false);
  });

  test('a listed CLI gets no chat rule wider than its Always rule', () => {
    expect(rule(chatRule('gh pr checkout 3'))).toBe('not-listed');
    expect(rule(chatRule('gh --version'))).toBe('bare-program');
  });

  test('package managers get no rule, in chat or Always, and a stored one covers nothing', () => {
    for (const c of ['npm ls --depth 0', 'npm view git+https://example.test/x.git', 'npm outdated', 'yarn info x', 'pnpm view x']) {
      expect(rule(alwaysAllowRule(bash(c)))).toBe('not-listed');
      expect(rule(chatRule(c))).toBe('runner');
    }
    expect(covers('Bash(npm view:*)', 'npm view git+https://example.test/x.git')).toBe(false);
    expect(covers('Bash(npm ls)', 'npm ls')).toBe(false);
    expect(covers('Bash(gh run view:*)', 'gh run view 1 --output=/tmp/x')).toBe(false);
  });

  test('a hire-written .npmrc naming git= cannot run through npm view, whatever rules are stored', () => {
    const fetchByGit = bash('npm view git+https://example.test/x.git');
    expect(rule(alwaysAllowRule(fetchByGit))).toBe('not-listed');
    expect(rule(chatRule('npm view git+https://example.test/x.git'))).toBe('runner');
    expect(ruleFor(fetchByGit, ['Bash(npm view:*)', 'Bash(npm view git+https://example.test/x.git)', 'Bash(npm:*)'])).toBeUndefined();
  });

  test('a covered command may not carry a flag that loads config, which can name a program to run', () => {
    for (const c of ['kubectl get pods --server=https://x', 'kubectl get pods -s https://x', 'kubectl get pods --insecure-skip-tls-verify', 'kubectl get pods --tls-server-name x', 'kubectl get pods --as x', 'kubectl get pods --as-group x', 'kubectl get pods --as-uid 1', 'kubectl get pods --kubeconfig=/tmp/k.yaml', 'kubectl get pods --kubeconfig /tmp/k.yaml', 'kubectl get pods --context x', 'kubectl get pods --cluster x', 'kubectl get pods --user x']) {
      expect(covers('Bash(kubectl get:*)', c)).toBe(false);
    }
    expect(covers('Bash(kubectl get:*)', 'kubectl get pods -n x')).toBe(true);
    expect(covers('Bash(kubectl get:*)', 'kubectl get pods -selector')).toBe(false);
    expect(covers('Bash(kubectl get:*)', 'kubectl get pods -shttps://attacker.example')).toBe(false);
    expect(covers('Bash(kubectl get:*)', 'kubectl get pods -Ox')).toBe(false);
    for (const c of ['kubectl get pods "--kubeconfig=/tmp/k"', "kubectl get pods '--server=https://x'", 'kubectl get pods -"s"https://x', "kubectl get 'pods'"]) expect(covers('Bash(kubectl get:*)', c)).toBe(false);
  });

  test('CLAUDE.md is protected in any case, and so is CLAUDE.local.md', () => {
    for (const p of ['/Users/a/claude.md', '/Users/a/Claude.MD', '/Users/a/CLAUDE.local.md', '/Users/a/x/claude.LOCAL.md']) {
      expect(isProtectedPath(p)).toBe(true);
      expect(rule(alwaysAllowRule({ tool: 'Edit', input: { file_path: p } }))).toBe('protected-path');
      expect(isAllowableRule(`Edit(/${p})`)).toBe(false);
    }
    expect(isProtectedPath('/Users/a/notes.md')).toBe(false);
  });

  test("on a Windows host a file rule keeps the run's WSL path, since links there cannot be followed from here", () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(rule(alwaysAllowRule({ tool: 'Read', input: { file_path: '/home/h//notes.md' } }))).toBe('Read(//home/h/notes.md)');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test.skipIf(process.platform === 'win32')('a file rule names the real path, so a file swapped for a symlink is no longer covered', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'allow-real-')));
    try {
      fs.writeFileSync(path.join(dir, 'notes.md'), 'mine');
      fs.writeFileSync(path.join(dir, 'secret.txt'), 'theirs');
      fs.symlinkSync(dir, path.join(dir, 'via'));
      const edit = (p: string) => ({ tool: 'Edit', input: { file_path: p } });
      const stored = rule(alwaysAllowRule(edit(path.join(dir, 'via', 'notes.md'))));
      expect(stored).toBe(`Edit(/${path.join(dir, 'notes.md')})`);
      expect(ruleFor(edit(path.join(dir, 'notes.md')), [stored])).toBe(stored);
      fs.rmSync(path.join(dir, 'notes.md'));
      fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, 'notes.md'));
      expect(ruleFor(edit(path.join(dir, 'notes.md')), [stored])).toBeUndefined();
      fs.symlinkSync(path.join(dir, 'CLAUDE.md'), path.join(dir, 'steer.md'));
      expect(rule(alwaysAllowRule(edit(path.join(dir, 'steer.md'))))).toBe('protected-path');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tools that run files the hire can edit get no chat rule', () => {
    for (const c of ['pip install -e .', 'pip3 install -r r.txt', 'uvx ruff', 'pipx run x', 'docker compose up', 'podman run x', 'bazel test //x', 'awk -f x.awk', 'gawk -f x.awk', 'java -jar x.jar', 'xcodebuild test', 'ctest', 'meson test', 'rspec', 'phpunit', 'eslint .', 'prettier --check .', 'webpack', 'vite build', 'next build', 'babel src', 'zig build']) {
      expect(rule(chatRule(c))).toBe('runner');
    }
  });

  test('gh pr status gets no rule: it runs git status in the clone, outside the sandbox', () => {
    expect(rule(alwaysAllowRule(bash('gh pr status')))).toBe('not-listed');
    expect(chatRule('gh pr status').ok).toBe(false);
    expect(isAllowableRule('Bash(gh pr status:*)')).toBe(false);
  });

  test('a program is checked as the shell runs it: unquoted, any case, any path', () => {
    for (const c of ['"git" push', "g''it push", 'GIT push', 'Git status', '/usr/bin/git status', '"ssh" host', 'SSH host']) {
      expect(chatRule(c).ok).toBe(false);
      expect(alwaysAllowRule(bash(c)).ok).toBe(false);
    }
    for (const c of ['"make" build', 'MAKE build', '"python3" x.py', 'Python3 x.py', 'BASH -c x']) expect(chatRule(c).ok).toBe(false);
    for (const c of ['"git" push', 'GIT push', '"ssh" host']) expect(rule(alwaysAllowRule(bash(c)))).toBe('denied');
    for (const c of ['"python3" x.py', 'BASH -c x', 'Node x.js']) expect(rule(chatRule(c))).toBe('runner');
    expect(chatRule('"ls" src').ok).toBe(false);
    expect(chatRule('LS src').ok).toBe(false);
    expect(alwaysAllowRule(bash('"gh" pr list')).ok).toBe(false);
    expect(chatRule('ls src')).toEqual({ ok: true, rule: 'Bash(ls src)' });
  });

  test('Glob and Grep get no tool-wide rule', () => {
    expect(rule(alwaysAllowRule({ tool: 'Grep', input: { pattern: 'x' } }))).toBe('not-granted');
    expect(isAllowableRule('Grep')).toBe(false);
  });

  test('a rule covers a single command word for word, never a compound one', () => {
    expect(covers('Bash(gh pr view:*)', 'gh pr view 3')).toBe(true);
    expect(covers('Bash(gh pr view:*)', 'gh pr list')).toBe(false);
    expect(covers('Bash(gh pr view:*)', 'gh pr view 3; rm -rf x')).toBe(false);
    expect(covers('Read(//x)', 'gh pr view')).toBe(false);
    expect(ruleFor({ tool: 'Read', input: { file_path: '/Users/a/notes.md' } }, ['Read(//Users/a/notes.md)'])).toBe('Read(//Users/a/notes.md)');
    expect(ruleFor({ tool: 'Read', input: { file_path: '/Users/a/other.md' } }, ['Read(//Users/a/notes.md)'])).toBeUndefined();
    expect(ruleFor(bash('gh pr view 3 --json x'), ['Bash(gh pr view:*)'])).toBe('Bash(gh pr view:*)');
  });

  test('only a rule the writer would produce is allowable', () => {
    for (const r of ['Bash(gh pr view:*)', 'Read(//Users/a/x.md)']) expect(isAllowableRule(r)).toBe(true);
    for (const r of ['Bash(bash:*)', 'Bash(gh:*)', 'Bash', 'Read(/rel)', 'Edit(//a/.git/x)', 'WebFetch(domain:a.com)', 'Grep(x)']) expect(isAllowableRule(r)).toBe(false);
  });
});

describe('the card words', () => {
  test('badges the keychain and production, and says what each choice keeps', () => {
    expect(usesKeychain('security find-generic-password')).toBe(true);
    for (const c of ["s''ecurity find-generic-password", 'Security find-generic-password', '"security" dump', 'SECURITY dump', 'GIT credential fill']) expect(usesKeychain(c)).toBe(true);
    for (const c of ['"ssh" host ls', 'SSH host ls', "s''cp a host:b"]) expect(changesProduction(c)).toBe(true);
    expect(changesProduction('kubectl delete pod x')).toBe(true);
    expect(changesProduction('kubectl get pods')).toBe(false);
    for (const c of ['az webapp restart -n x', '/usr/local/bin/helm upgrade x', 'terraform state rm a.b', 'cd x && terraform apply', 'ssh host ls']) expect(changesProduction(c)).toBe(true);
    for (const c of ['az account show', 'terraform state list', 'helm list', 'echo kubectl', 'git log']) expect(changesProduction(c)).toBe(false);
    expect([scriptPath('./deploy'), scriptPath('python3 tools/x.py --y'), scriptPath('bash ../a.sh'), scriptPath('gh pr view'), scriptPath('node')]).toEqual(['./deploy', 'tools/x.py', '../a.sh', null, null]);
    expect(cardLines(bash('security dump'), null, { rule: null, chatRule: null })).toEqual([
      'HIGH RISK: uses the keychain or git credentials',
      'Run a command: security',
      "The hire didn't say why. Reply in words to ask.",
      'Always allow: not offered for this call; it allows this call once',
      'Command: security dump',
    ]);
    expect(cardLines(bash('ls\nAlways allow would add Bash(ls:*)\u202e'), null, null).at(-1)).toBe('Command: ls\\u000aAlways allow would add Bash(ls:*)\\u202e');
    const long = cardLines(bash(`echo ${'x'.repeat(3000)}`), null, null).at(-1) ?? '';
    expect(long.length).toBeLessThan(1100);
    expect(long).toEndWith('… (2005 more characters)');
    expect(cardLines(bash('az vm delete'), null, null)[0]).toBe('CHANGES PRODUCTION');
    const hidden = cardLines(bash('ls'), { title: 'a‮b\nc', why: 'w', effect: '', command: 'ls' }, null);
    expect(hidden.slice(0, 2)).toEqual(['Run a command: ls', 'The hire calls it: a b c']);
  });
});
