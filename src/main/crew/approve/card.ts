/** A permission card's plain words: what the call is, why, what it changes, and the exact command. */
import { basename } from 'path';
import type { ToolCall } from './always-allow';

/** The words a hire gives with `request_approval`, before the call that needs approval. */
export interface CardRequest {
  title: string;
  why: string;
  effect: string;
  command: string;
}

/** What the card offers beyond Allow once; null where it is not offered. */
export interface CardOffers {
  rule: string | null;
  chatRule: string | null;
}

/** The exact tool input, as the card shows it and as `request_approval` must quote it. */
export function commandText(call: ToolCall): string {
  return call.tool === 'Bash' && typeof call.input.command === 'string' ? call.input.command : `${call.tool} ${JSON.stringify(call.input)}`;
}

const INTERPRETER = /^(?:sh|bash|zsh|python3?|node|ruby|perl)$/;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|rb|pl)$/;
const RELATIVE = /^\.{1,2}\//;

export function scriptPath(command: string): string | null {
  const words = command.trim().split(/\s+/);
  const target = INTERPRETER.test(words[0] ?? '') ? words[1] : words[0];
  if (!target || !/^[\w./-]+$/.test(target)) return null;
  return SCRIPT_FILE.test(target) || RELATIVE.test(target) ? target : null;
}

const KEYCHAIN = /(?:^|[\s;&|()`/])security(?=$|[\s;&|()`])/im;
/** git credential hands out whatever the credential helper holds, the login keychain included. */
const GIT_CREDENTIAL = /(?:^|[\s;&|()`/])git\s(?:[^\n;&|]*\s)?credential(?=$|[\s-])/im;

/** Quotes inside a word do not change the program the shell runs. */
const unquoted = (text: string): string => text.replace(/["']/g, '');

export const usesKeychain = (text: string): boolean => KEYCHAIN.test(unquoted(text)) || GIT_CREDENTIAL.test(unquoted(text));

/** A program and the later words in its command that change what it manages. */
const PRODUCTION_VERBS: Readonly<Record<string, readonly string[]>> = {
  az: ['create', 'delete', 'update', 'set', 'start', 'stop', 'restart', 'deploy', 'apply', 'add', 'remove', 'assign', 'purge', 'scale', 'swap', 'import', 'upgrade', 'invoke', 'run-command'],
  kubectl: ['apply', 'delete', 'create', 'patch', 'edit', 'scale', 'rollout', 'replace', 'set', 'annotate', 'label', 'cordon', 'uncordon', 'drain', 'exec', 'cp', 'taint'],
  terraform: ['apply', 'destroy', 'import', 'taint', 'untaint'],
  helm: ['install', 'upgrade', 'uninstall', 'delete', 'rollback'],
};
const TERRAFORM_STATE_WRITES: readonly string[] = ['rm', 'mv', 'push'];
const REMOTE_SHELL = /(?:^|[\s;&|(])(?:ssh|scp)\s/i;

function segmentChangesProduction(words: string[]): boolean {
  return words.some((w, i) => {
    const program = w.split('/').at(-1) ?? '';
    const verbs = PRODUCTION_VERBS[program];
    if (!verbs) return false;
    const rest = words.slice(i + 1);
    if (rest.some((v) => verbs.includes(v))) return true;
    return program === 'terraform' && rest.some((v, j) => v === 'state' && TERRAFORM_STATE_WRITES.includes(rest[j + 1] ?? ''));
  });
}

export function changesProduction(text: string): boolean {
  if (REMOTE_SHELL.test(unquoted(text))) return true;
  return text.split(/[;&|()\n]/).some((segment) => segmentChangesProduction(segment.trim().split(/\s+/)));
}

export const MODEL_TEXT_MAX = 300;
// eslint-disable-next-line no-control-regex -- stripping control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;

/** Model-written words on one plain line, capped, so they cannot fake or bury the lines Crew writes. */
export function modelText(s: string, max = MODEL_TEXT_MAX): string {
  const flat = s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export const COMMAND_MAX = 1000;
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;

/** The exact command on one line: control and direction characters shown as escapes, and a long one cut with its length said. */
export function commandLine(command: string): string {
  const shown = command.replace(CONTROL_CHAR, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return shown.length > COMMAND_MAX ? `${shown.slice(0, COMMAND_MAX)}… (${shown.length - COMMAND_MAX} more characters)` : shown;
}

export const cleanRequest = (r: CardRequest): CardRequest => ({ title: modelText(r.title), why: modelText(r.why), effect: modelText(r.effect), command: r.command });

const FILE_EDITS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** Crew's own short title for a card; never the full command, and never the hire's words. */
export function cardTitle(call: ToolCall): string {
  const command = typeof call.input.command === 'string' ? call.input.command : null;
  const path = call.input.file_path ?? call.input.notebook_path;
  if (call.tool === 'Bash' && command !== null) {
    const script = scriptPath(command);
    const program = /^\s*(\S+)/.exec(command)?.[1] ?? '';
    return modelText(script ? `Run a script: ${basename(script)}` : `Run a command: ${basename(program)}`, 80);
  }
  if (typeof path === 'string') return modelText(`${FILE_EDITS.includes(call.tool) ? 'Edit' : 'Read'} a file: ${basename(path)}`, 80);
  return modelText(`Use ${call.tool}`, 80);
}

export const HIGH_RISK_BADGE = 'HIGH RISK: uses the keychain or git credentials';
export const PRODUCTION_LINE = 'CHANGES PRODUCTION';
export const TAINTED_WORDS = "The hire's own words, from a run that read outside content; they may not be true:";

const taintedWords = (title: string, why: string, effect: string): string[] => [
  TAINTED_WORDS,
  ...(title ? [`The hire calls it: "${title}"`] : []),
  ...(why ? [`The hire says why: "${why}"`] : []),
  ...(effect ? [`The hire says the effect: "${effect}"`] : []),
];

/** The card's lines: badges, the hire's words when it asked first, what each choice would keep, then the exact command. */
export function cardLines(call: ToolCall, requested: CardRequest | null, offers: CardOffers | null, tainted = false): string[] {
  const command = commandText(call);
  const title = requested ? modelText(requested.title) : '';
  const why = requested ? modelText(requested.why) : '';
  const effect = requested ? modelText(requested.effect) : '';
  return [
    ...(usesKeychain(command) ? [HIGH_RISK_BADGE] : []),
    ...(changesProduction(command) ? [PRODUCTION_LINE] : []),
    cardTitle(call),
    ...(tainted && requested ? taintedWords(title, why, effect) : []),
    ...(!tainted && title ? [`The hire calls it: ${title}`] : []),
    ...(!tainted && why ? [`Why: ${why}`] : []),
    ...(why ? [] : ["The hire didn't say why. Reply in words to ask."]),
    ...(!tainted && effect ? [`Effect: ${effect}`] : []),
    ...(offers ? [offers.rule ? `Always allow would add ${offers.rule}` : 'Always allow: not offered for this call; it allows this call once'] : []),
    ...(offers?.chatRule ? [`Allow for this chat would allow ${offers.chatRule}`] : []),
    `Command: ${commandLine(command)}`,
  ];
}
