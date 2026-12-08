/** The rules Allow for this chat and Always allow keep on this machine, and which calls they cover. */
import * as fs from 'fs';
import { basename, dirname, join, posix, resolve } from 'path';

/** Commands no allow rule may reach; git always goes through the relay and the sandbox. */
export const DENIED_COMMAND_PREFIXES: readonly string[] = ['gh auth', 'gh pr merge', 'security', '/usr/bin/security', 'ssh', 'scp', 'git'];

/** Shells, interpreters and runners: an allow rule for any of them lets every later command skip approval. */
export const RUNNERS: readonly string[] = [
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh',
  'python', 'python2', 'python3', 'node', 'deno', 'bun', 'bunx', 'npx', 'ruby', 'perl', 'php', 'lua', 'osascript',
  'env', 'xargs', 'sudo', 'doas', 'su', 'nohup', 'nice', 'timeout', 'watch', 'time', 'exec', 'eval', 'command', 'builtin', 'source', '.',
];

/** The tools a hire's run may be granted a rule for; WebFetch and WebSearch are disallowed in every run. */
export const RULE_TOOLS: readonly string[] = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
export const MAX_ALLOW_RULES = 50;
/** Read verbs of these once had Always rules; their config can name a program, so a stored one covers nothing. */
const PACKAGE_MANAGERS: readonly string[] = ['npm', 'yarn', 'pnpm'];
/** Build tools, test runners and package managers run files or config the hire can edit, so no chat rule may cover them. */
export const TASK_RUNNERS: readonly string[] = [
  'make', 'gmake', 'just', 'task', 'npm', 'yarn', 'pnpm', 'cargo', 'go', 'pytest', 'tox', 'nox', 'poetry', 'pipenv', 'uv', 'gradle', 'mvn', 'ant', 'sbt',
  'rake', 'bundle', 'rails', 'mix', 'composer', 'dotnet', 'swift', 'cmake', 'ninja', 'jest', 'vitest', 'mocha', 'tsc', 'turbo', 'nx', 'lerna',
  'pip', 'pip3', 'pipx', 'uvx', 'docker', 'podman', 'bazel', 'bazelisk', 'awk', 'gawk', 'java', 'kotlin', 'scala', 'groovy', 'xcodebuild', 'ctest',
  'meson', 'rspec', 'phpunit', 'eslint', 'prettier', 'webpack', 'vite', 'next', 'babel', 'zig',
];

const FILE_TOOLS: readonly string[] = ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
export const COMPOUND = /[;&|<>`$(){}\\\n\r]/;
const GLOB = /[*?[\]{}]/;
/** A quoted word can hide a flag from the checks below, so a prefix rule never covers a command with quotes. */
const QUOTE = /["']/;
const SUBCOMMAND = /^[a-z][a-z0-9_-]*$/;

interface Cli {
  /** How many subcommand words a rule keeps after the program. */
  depth: number;
  /** When set, the last kept word must be one of these read verbs. */
  verbs?: readonly string[];
}

/** The only programs Always allow can write a rule for; everything else is Allow once. */
export const MULTI_LEVEL_CLIS: Readonly<Record<string, Cli>> = {
  gh: { depth: 2, verbs: ['list', 'view', 'diff', 'checks'] },
  az: { depth: 2, verbs: ['list', 'show'] },
  kubectl: { depth: 1, verbs: ['get', 'describe', 'logs', 'top', 'explain', 'version', 'api-resources'] },
};

/** A trailing * in a prefix matches any word with that start. */
const NEVER_ALLOWED: readonly string[] = ['gh api', 'gh alias', 'gh extension'];
/** Post words the model chose under the hire's name; each needs its own look. */
const FREE_TEXT_WRITES: readonly string[] = ['gh issue comment', 'gh issue create', 'gh issue edit', 'gh pr comment', 'gh pr create', 'gh pr edit', 'gh pr review'];
/** Flags that make a read verb write a file, run a program, load config that can name one, or send credentials elsewhere; no stored rule covers a command carrying one. */
const WRITE_FLAGS: readonly RegExp[] = [
  /^--(?:output|upload-pack|receive-pack|exec|ext-diff|textconv|open-files-in-pager)/,
  /^--(?:kubeconfig|context|cluster|user|cwd|userconfig|globalconfig|config)/,
  /^--(?:server|insecure-skip-tls-verify|tls-server-name)/,
  /^--as(?:[-=]|$)/,
  /^-[Os]/,
];
const VERSIONED_INTERPRETER = /^(python|ruby|perl|php|lua|node)[0-9.]+$/;
/** Only a program written this way may get a rule: anything else is matched against the lists as the shell would run it. */
const PLAIN_PROGRAM = /^[a-z0-9][a-z0-9._+-]*$/;

/** The program the shell runs: quotes removed, case folded as APFS folds it, directory dropped. */
const programName = (word: string): string => word.replace(/["']/g, '').toLowerCase().split('/').pop() ?? '';

export type RefusalReason = 'not-granted' | 'bare-program' | 'runner' | 'wildcard' | 'compound' | 'denied' | 'unparsed' | 'not-listed' | 'free-text' | 'protected-path';
export type AllowRuleResult = { ok: true; rule: string } | { ok: false; reason: RefusalReason };

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
}

const refuse = (reason: RefusalReason): AllowRuleResult => ({ ok: false, reason });

function isRunner(program: string): boolean {
  return RUNNERS.includes(program) || VERSIONED_INTERPRETER.test(program) || program.includes('=') || program.includes('/');
}

const startsWith = (words: string[], prefixes: readonly string[]) =>
  prefixes.some((p) => p.split(' ').every((w, i) => (w.endsWith('*') ? (words[i] ?? '').startsWith(w.slice(0, -1)) : words[i] === w)));

function bashRule(command: string): AllowRuleResult {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const written = tokens[0];
  if (!written) return refuse('unparsed');
  if (COMPOUND.test(command)) return refuse('compound');
  if (GLOB.test(written)) return refuse('wildcard');
  const program = programName(written);
  if (isRunner(written) || isRunner(program)) return refuse('runner');
  const words = [program];
  for (const t of tokens.slice(1)) {
    if (!SUBCOMMAND.test(t)) break;
    words.push(t);
  }
  if (startsWith(words, DENIED_COMMAND_PREFIXES)) return refuse('denied');
  if (!PLAIN_PROGRAM.test(written)) return refuse('unparsed');
  const cli = MULTI_LEVEL_CLIS[program];
  if (!cli) return refuse('not-listed');
  if (startsWith(words, NEVER_ALLOWED)) return refuse('denied');
  if (startsWith(words, FREE_TEXT_WRITES)) return refuse('free-text');
  if (words.length < cli.depth + 1) return refuse('bare-program');
  const kept = words.slice(0, cli.depth + 1);
  if (cli.verbs && !cli.verbs.includes(kept.at(-1) ?? '')) return refuse('not-listed');
  return { ok: true, rule: `Bash(${kept.join(' ')}:*)` };
}

const words = (command: string): string[] => command.trim().split(/\s+/).filter(Boolean);

/** What Allow for this chat holds: the Always rule where one exists, else the exact command. */
export function chatRule(command: string): AllowRuleResult {
  const written = bashRule(command);
  const program = words(command)[0] ?? '';
  if (written.ok || MULTI_LEVEL_CLIS[program] || written.reason !== 'not-listed') return written;
  if (TASK_RUNNERS.includes(program)) return refuse('runner');
  const exact = command.trim();
  return exact.endsWith(':*') ? refuse('wildcard') : { ok: true, rule: `Bash(${exact})` };
}

/** Dotfiles and dot-folders such as `.git/` and `.claude/`, and any `CLAUDE.md` or `CLAUDE.local.md` in any case, steer later runs. */
const STEERING_FILES: readonly string[] = ['claude.md', 'claude.local.md'];
export function isProtectedPath(path: string): boolean {
  return path.split('/').some((seg) => seg.startsWith('.') || STEERING_FILES.includes(seg.toLowerCase()));
}

/** The path with every symlink resolved, a dangling one included; a part that does not exist yet is kept under its resolved parent. */
function realPath(path: string, hops = 0): string {
  // A Windows run's paths are inside WSL, where this process cannot follow its links.
  if (process.platform === 'win32') return posix.normalize(path);
  try {
    return fs.realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const here = join(realPath(parent, hops), basename(path));
    const target = hops < 40 ? linkTarget(here) : null;
    return target === null ? here : realPath(resolve(dirname(here), target), hops + 1);
  }
}

function linkTarget(path: string): string | null {
  try {
    return fs.readlinkSync(path);
  } catch {
    return null;
  }
}

/** `//` marks an absolute path in a permission rule; a single `/` would be relative to the settings file. */
export const absoluteRulePath = (path: string): string => `/${path}`;

/** The narrowest rule that would have allowed this call, or why none may be written. */
export function alwaysAllowRule(call: ToolCall, grantedTools: readonly string[] = RULE_TOOLS): AllowRuleResult {
  if (!grantedTools.includes(call.tool)) return refuse('not-granted');
  if (call.tool === 'Bash') {
    return typeof call.input.command === 'string' ? bashRule(call.input.command) : refuse('unparsed');
  }
  if (FILE_TOOLS.includes(call.tool)) {
    const path = call.input.file_path ?? call.input.notebook_path;
    if (typeof path !== 'string' || !path.startsWith('/')) return refuse('unparsed');
    if (GLOB.test(path)) return refuse('wildcard');
    const real = realPath(path);
    if (isProtectedPath(path) || isProtectedPath(real)) return refuse('protected-path');
    return { ok: true, rule: `${call.tool}(${absoluteRulePath(real)})` };
  }
  if (call.tool === 'WebFetch') {
    try {
      return { ok: true, rule: `WebFetch(domain:${new URL(String(call.input.url)).hostname})` };
    } catch {
      return refuse('unparsed');
    }
  }
  return { ok: true, rule: call.tool };
}

const RULE = /^(\w+)(?:\((.*)\))?$/s;

/** True only for a rule the writer itself would produce; anything else in storage is never matched. */
export function isAllowableRule(rule: string, grantedTools: readonly string[] = RULE_TOOLS): boolean {
  const m = RULE.exec(rule);
  const tool = m?.[1];
  const spec = m?.[2];
  if (!tool || !grantedTools.includes(tool)) return false;
  if (tool === 'Bash') {
    if (!spec?.endsWith(':*')) return false;
    const written = bashRule(spec.slice(0, -2));
    return written.ok && written.rule === rule;
  }
  if (FILE_TOOLS.includes(tool)) return spec !== undefined && spec.startsWith('//') && !GLOB.test(spec) && !isProtectedPath(spec);
  if (tool === 'WebFetch') return spec !== undefined && /^domain:[a-z0-9.-]+$/i.test(spec);
  return spec === undefined;
}

/** True when a stored `Bash(<prefix>:*)` rule covers a single command word for word, or a `Bash(<command>)` rule is that command. */
export function covers(rule: string, command: string): boolean {
  if (COMPOUND.test(command)) return false;
  const said = words(command);
  if (PACKAGE_MANAGERS.includes(programName(said[0] ?? ''))) return false;
  const prefix = /^Bash\((.+):\*\)$/.exec(rule)?.[1];
  if (prefix === undefined) return rule === `Bash(${command.trim()})`;
  if (QUOTE.test(command) || said.some((w) => WRITE_FLAGS.some((flag) => flag.test(w)))) return false;
  return prefix.split(' ').every((w, i) => said[i] === w);
}

/** Whether any stored rule allows this call: a Bash prefix that covers the command, or the exact rule the call would write. */
export function ruleFor(call: ToolCall, rules: readonly string[]): string | undefined {
  if (call.tool === 'Bash') {
    const command = call.input.command;
    return typeof command === 'string' ? rules.find((r) => covers(r, command)) : undefined;
  }
  const written = alwaysAllowRule(call);
  return written.ok ? rules.find((r) => r === written.rule) : undefined;
}
