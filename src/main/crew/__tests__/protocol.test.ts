import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BOARD_ITEM_TYPES,
  BOARD_OPS,
  ERROR_REASONS,
  HUB_FRAME_TYPES,
  LINK_ERRORS,
  MACHINE_CARD_KINDS,
  MACHINE_FRAME_TYPES,
  MAX_FRAME_BYTES,
  MAX_TEXT,
  CREW_TOOL_NAMES,
  HUB_FEATURES,
  NEEDS_YOU_CHOICES,
  PERMISSION_CHOICES,
  PROTOCOL_VERSION,
  ROLE_GITHUB_ACCESS,
  GITHUB_ACCESS,
  REFUSED_REASONS,
  CHAT_FROM,
  CHAT_VIA,
  authMessage,
  linkMessage,
  type MachineFrame,
} from '../protocol';
import { assertSendable, cutText, isUuidV4, parseHubFrame, roleLevel } from '../protocol-parse';
import { HIRE, MACHINE, PERSON, uuid } from './crew-db';

describe('the copied protocol', () => {
  test('pins the auth message the Hub verifies', () => {
    expect(authMessage('crew.gobodhi.com', MACHINE, 'n0nce')).toBe(
      `bodhi-crew-hub-auth-v1:crew.gobodhi.com:${MACHINE}:n0nce`,
    );
  });

  test('pins the link message, newline separated, issuedAt as an integer', () => {
    expect(linkMessage('crew.gobodhi.com', 'ED', 'X', 1700000000000, 'Mac mini')).toBe(
      'bodhi-crew-link-v1\ncrew.gobodhi.com\nED\nX\n1700000000000\nMac mini',
    );
  });

  test('a file carries tainted on chunk 0 only', () => {
    const head = { type: 'file', id: uuid(1), hireId: uuid(2), epoch: 1, index: 0, final: false, data: '', name: 'a.txt', size: 1, sha256: 'a'.repeat(64), inboundId: uuid(3) };
    expect(() => assertSendable({ ...head, tainted: false } as MachineFrame)).not.toThrow();
    expect(() => assertSendable(head as MachineFrame)).toThrow(/malformed/);
    const later = { type: 'file', id: uuid(1), hireId: uuid(2), epoch: 1, index: 1, final: true, data: '' };
    expect(() => assertSendable(later as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...later, tainted: true } as MachineFrame)).toThrow(/malformed/);
  });

  test('a send names exactly one target; outbound is no longer a machine card kind', () => {
    const send = { type: 'send', id: uuid(1), hireId: uuid(2), epoch: 1, text: 'hi', tainted: false };
    expect(() => assertSendable({ ...send, inboundId: uuid(3) } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...send, recipient: 'a@b.c' } as MachineFrame)).not.toThrow();
    expect(() => assertSendable(send as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...send, inboundId: uuid(3), recipient: 'a@b.c' } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...send, text: '', inboundId: uuid(3) } as MachineFrame)).toThrow(/malformed/);
    expect(MACHINE_CARD_KINDS).not.toContain('outbound');
  });

  test('the value sets match the published contract exactly', () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(MAX_TEXT).toBe(28_000);
    expect(MAX_FRAME_BYTES).toBe(262_144);
    expect([...MACHINE_FRAME_TYPES]).toEqual([
      'auth', 'ack', 'heartbeat', 'reply', 'typing', 'lease_revoked', 'file', 'send', 'card_raise', 'usage_record',
      'usage_read', 'sync_pull', 'edit', 'note_write', 'routine_fired', 'token_request', 'audit', 'unlink',
      'artifact_request', 'chat_read', 'chat_send', 'card_answer', 'repos_read', 'knowledge_read', 'people_read', 'person_write', 'board_request', 'setting_edit',
    ]);
    expect([...HUB_FRAME_TYPES]).toEqual([
      'challenge', 'welcome', 'deliver', 'ack', 'renew', 'refused', 'lease_revoke', 'error', 'change',
      'sync_page', 'edit_result', 'card_decision', 'usage', 'token', 'artifact', 'chat_page', 'chat_message', 'chat_card', 'repos_page', 'knowledge_page', 'people_page', 'board_page', 'github_auth', 'github_trust', 'settings',
    ]);
    expect([...BOARD_OPS]).toEqual(['view', 'field-list', 'item-list', 'item-add', 'item-edit', 'issue-field-set']);
    expect([...BOARD_ITEM_TYPES]).toEqual(['Issue', 'PullRequest']);
    expect([...REFUSED_REASONS]).toEqual(['stale-epoch', 'not-home', 'unknown', 'wrong-hire', 'closed', 'scope', 'paused', 'malformed', 'rate-limited', 'denied', 'github-unlinked']);
    expect([...ERROR_REASONS]).toEqual(['protocol-version', 'bad-auth', 'pending', 'unlinked', 'auth-timeout', 'replaced']);
    expect([...LINK_ERRORS]).toEqual(['bad-request', 'bad-signature', 'clock-skew', 'replayed', 'already-linked']);
  });

  test('the people, grant, needs-you, build and check-log additions match the contract', () => {
    expect([...HUB_FEATURES]).toEqual(['hire-send', 'token-taint', 'products', 'repo-grant', 'people', 'needs-you', 'build', 'check-logs', 'deploy', 'chat', 'repo-list', 'job-description', 'tainted-upkeep', 'knowledge', 'boards', 'directory', 'permission-choices', 'owner-token', 'live-settings']);
    expect([...PERMISSION_CHOICES]).toEqual(['once', 'chat', 'always', 'reply']);
    expect([...CHAT_FROM]).toEqual(['owner', 'hire']);
    expect([...CHAT_VIA]).toEqual(['teams', 'bodhilander']);
    expect([...MACHINE_CARD_KINDS]).toEqual(['permission', 'skill_change', 'note_patch', 'move', 'grant', 'needs_you', 'build', 'deploy']);
    expect([...NEEDS_YOU_CHOICES]).toEqual(['done', 'cant', 'reply']);
    expect(CREW_TOOL_NAMES).toContain('raise_needs_you');
    expect(CREW_TOOL_NAMES.at(-2)).toBe('request_deploy');
    expect(CREW_TOOL_NAMES.at(-1)).toBe('note_list');
    expect(CREW_TOOL_NAMES).toHaveLength(16);
  });

  test('the deploy and role-level additions match amendment 1', () => {
    expect([...ROLE_GITHUB_ACCESS]).toEqual(['read', 'issues', 'write']);
    expect([...GITHUB_ACCESS]).toEqual(['read', 'write']);
    expect(['read', 'issues', 'write', 'admin', undefined, 3].map(roleLevel)).toEqual(['read', 'issues', 'write', 'read', 'read', 'read']);
  });

  test('a deploy card names one workflow file and one bare branch', () => {
    const card = { type: 'card_raise', id: uuid(1), hireId: HIRE, epoch: 1, tainted: false, kind: 'deploy' };
    const ok = { repo: 'o/r', workflow: 'deploy.yml', ref: 'development', why: 'w' };
    expect(() => assertSendable({ ...card, payload: ok } as MachineFrame)).not.toThrow();
    for (const good of [{ workflow: 'release-prod.yaml' }, { ref: 'production' }, { ref: 'release/2.1' }, { ref: 'main' }]) {
      expect(() => assertSendable({ ...card, payload: { ...ok, ...good } } as MachineFrame)).not.toThrow();
    }
    for (const bad of [
      { workflow: 'deploy' }, { workflow: '.yml' }, { workflow: 'a/deploy.yml' }, { workflow: '123' }, { workflow: 'x'.repeat(101) + '.yml' }, { workflow: 3 },
      { ref: 'refs/heads/main' }, { ref: 'crew/ann/1' }, { ref: '' }, { ref: '-f' }, { ref: '/x' }, { ref: '.x' }, { ref: 'a b' },
      { ref: 'x'.repeat(201) }, { why: 'x'.repeat(4001) }, { inputs: {} }, { repo: 'o' },
    ]) {
      expect(() => assertSendable({ ...card, payload: { ...ok, ...bad } } as MachineFrame)).toThrow(/malformed/);
    }
    expect(() => assertSendable({ ...card, payload: { ...ok, ref: 'x'.repeat(200) } } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...card, payload: { ...ok, workflow: 'x'.repeat(100) + '.yml' } } as MachineFrame)).not.toThrow();
  });

  test('a token request never carries a deploy: the Hub dispatches an approved deploy itself', () => {
    const token = { type: 'token_request', id: uuid(1), hireId: HIRE, epoch: 1, requestedBy: PERSON, repos: ['o/r'], tainted: true, access: 'write' };
    expect(() => assertSendable(token as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...token, deployId: uuid(5) } as MachineFrame)).toThrow(/malformed/);
  });

  test('an ask names a recipient; a logs token is one repo and never a build write', () => {
    const send = { type: 'send', id: uuid(1), hireId: uuid(2), epoch: 1, text: 'hi', tainted: false, ask: true };
    expect(() => assertSendable({ ...send, recipient: 'Ann Lee' } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...send, inboundId: uuid(3) } as MachineFrame)).toThrow(/malformed/);
    const token = { type: 'token_request', id: uuid(1), hireId: HIRE, epoch: 1, requestedBy: PERSON, repos: ['o/r'] };
    expect(() => assertSendable({ ...token, logs: true } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...token, logs: true, repos: ['o/r', 'o/s'] } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...token, logs: true, access: 'read' } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...token, logs: true, access: 'write' } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...token, access: 'write', tainted: false, buildId: uuid(5) } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...token, buildId: uuid(5) } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...token, logs: true, buildId: uuid(5) } as MachineFrame)).toThrow(/malformed/);
  });

  test('grant, needs_you and build cards are checked by payload', () => {
    const card = { type: 'card_raise', id: uuid(1), hireId: HIRE, epoch: 1, tainted: false };
    expect(() => assertSendable({ ...card, kind: 'grant', payload: { repos: ['o/a'], why: 'w' } } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...card, kind: 'grant', payload: { repos: [], why: 'w' } } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...card, kind: 'grant', payload: { repos: Array.from({ length: 11 }, (_, i) => `o/r${i}`), why: 'w' } } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...card, kind: 'needs_you', payload: { title: 'Sign the form', detail: '' } } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...card, kind: 'needs_you', payload: { title: '', detail: '' } } as MachineFrame)).toThrow(/malformed/);
    expect(() => assertSendable({ ...card, kind: 'build', payload: { repo: 'o/r', issue: 4, why: 'w' } } as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...card, kind: 'build', payload: { repo: 'o/r', issue: 0, why: 'w' } } as MachineFrame)).toThrow(/malformed/);
  });

  test('a deliver may carry askId and a decision its choice and text', () => {
    const deliver = { type: 'deliver', id: uuid(1), hireId: HIRE, epoch: 1, scope: 'owner', requestedBy: PERSON, text: 'yes', from: 'Ann' };
    expect(parseHubFrame(JSON.stringify({ ...deliver, askId: uuid(2) })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...deliver, askId: 'x' })).ok).toBe(false);
    const decision = { type: 'card_decision', id: uuid(1), hireId: HIRE, epoch: 2, raiseId: uuid(2), decision: 'approved', decidedBy: 'p' };
    expect(parseHubFrame(JSON.stringify({ ...decision, choice: 'reply', text: 'done it' })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...decision, choice: 'maybe' })).ok).toBe(false);
  });

  test('the machine has no execute and no decide frame', () => {
    const types = MACHINE_FRAME_TYPES as readonly string[];
    expect(types).not.toContain('execute');
    expect(types).not.toContain('card_decision');
    expect(() => assertSendable({ type: 'execute' } as unknown as MachineFrame)).toThrow();
    expect(() => assertSendable({ type: 'card_decision', id: uuid(1) } as unknown as MachineFrame)).toThrow();
  });

  test('a frame over MAX_FRAME_BYTES is never sent', () => {
    const frame = { type: 'reply', id: uuid(1), hireId: HIRE, epoch: 1, text: '中'.repeat(90_000) } as MachineFrame;
    expect(() => assertSendable(frame)).toThrow(/MAX_FRAME_BYTES/);
  });

  test('a frame the Hub could not store is never sent', () => {
    const nul = { type: 'reply', id: uuid(1), hireId: HIRE, epoch: 1, text: 'a\0b' } as MachineFrame;
    const lone = { type: 'reply', id: uuid(2), hireId: HIRE, epoch: 1, text: 'a\uD800b' } as MachineFrame;
    expect(() => assertSendable(nul)).toThrow(/malformed/);
    expect(() => assertSendable(lone)).toThrow(/malformed/);
  });

  test('no crew code clears the relay identity it shares', () => {
    const dir = path.join(import.meta.dir, '..');
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(p);
        } else if (p.endsWith('.ts') && fs.readFileSync(p, 'utf8').includes('clearIdentity')) {
          offenders.push(p);
        }
      }
    };
    walk(dir);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).length).toBeGreaterThan(5);
    expect(offenders).toEqual([]);
  });
});

const deliver = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'deliver', id: uuid(1), hireId: HIRE, epoch: 3, scope: 'owner', requestedBy: PERSON, text: 'hi', from: 'B', ...over });

describe('parseHubFrame', () => {
  test('reads a well-formed deliver', () => {
    const parsed = parseHubFrame(deliver());
    expect(parsed.ok).toBe(true);
  });

  test('reads a knowledge_page and refuses one whose files or keys are malformed', () => {
    const page = { type: 'knowledge_page', id: uuid(1), hireId: uuid(2), product: 'care', ref: 'abc', files: [{ path: 'README.md', text: '', truncated: false }], more: false };
    expect(parseHubFrame(JSON.stringify(page)).ok).toBe(true);
    for (const over of [
      { id: 'x' }, { hireId: 'x' }, { product: '' }, { ref: '' }, { more: 'no' }, { files: 'x' },
      { files: [{ path: '', text: 't', truncated: false }] }, { files: [{ path: 'a.md', text: 1, truncated: false }] },
      { files: [{ path: 'a.md', text: 't' }] }, { files: [null] },
    ]) {
      expect(parseHubFrame(JSON.stringify({ ...page, ...over }))).toEqual({ ok: false, problem: 'bad-shape', type: 'knowledge_page' });
    }
  });

  test('refuses, never coerces, a deliver with a bad field', () => {
    for (const over of [
      { scope: 'everyone' },
      { scope: undefined },
      { requestedBy: 'not-a-uuid' },
      { id: uuid(1).toUpperCase() },
      { epoch: 1.5 },
      { epoch: '3' },
      { text: 'x'.repeat(MAX_TEXT + 1) },
      { from: undefined },
    ]) {
      const parsed = parseHubFrame(deliver(over));
      expect(parsed).toEqual({ ok: false, problem: 'bad-shape', type: 'deliver' });
    }
  });

  test('drops bad JSON, unknown types and oversize frames', () => {
    expect(parseHubFrame('{nope')).toEqual({ ok: false, problem: 'not-json' });
    expect(parseHubFrame(JSON.stringify({ type: 'execute' }))).toEqual({ ok: false, problem: 'unknown-type', type: 'execute' });
    expect(parseHubFrame(JSON.stringify([1]))).toEqual({ ok: false, problem: 'bad-shape' });
    expect(parseHubFrame('"x"'.padEnd(MAX_FRAME_BYTES + 1, ' '))).toEqual({ ok: false, problem: 'too-large' });
  });

  test('card_decision, token and usage parse only in their shapes', () => {
    const decision = { type: 'card_decision', id: uuid(1), hireId: HIRE, epoch: 2, raiseId: uuid(2), decision: 'approved', decidedBy: 'p' };
    expect(parseHubFrame(JSON.stringify(decision)).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...decision, decision: 'maybe' }))).toEqual({ ok: false, problem: 'bad-shape', type: 'card_decision' });
    for (const choice of ['once', 'chat', 'always', 'reply', 'done', 'cant']) expect(parseHubFrame(JSON.stringify({ ...decision, choice })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...decision, choice: 'forever' })).ok).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'token', id: uuid(1), token: 't', expiresAt: 5, repos: ['o/r'] })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'token', id: uuid(1), token: '', expiresAt: 5, repos: [] })).ok).toBe(false);
    const usage = { type: 'usage', id: uuid(1), hireId: HIRE, since: 1, inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, records: 1 };
    expect(parseHubFrame(JSON.stringify(usage)).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...usage, inputTokens: -1 })).ok).toBe(false);
  });

  test('renew needs integer epoch-ms hubTime and well-formed leases', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'renew', seq: 1, hubTime: 5, leases: [{ hireId: HIRE, epoch: 2 }] })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'renew', seq: 1, leases: [] })).ok).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'renew', seq: 1, hubTime: 5, leases: [{ hireId: 'x', epoch: 2 }] })).ok).toBe(false);
  });

  test('change needs an integer seq', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'change', seq: 7 })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'change', seq: -1 })).ok).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'change' })).ok).toBe(false);
  });

  const obj = (over: Record<string, unknown> = {}) => ({
    kind: 'role', objectId: 'po', rev: 2, seq: 9, hash: 'h', deleted: false, body: { role: 'po' }, ...over,
  });
  const page = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'sync_page', id: uuid(5), changes: [obj()], next: 9, more: false, ...over });

  test('sync_page reads well-formed objects, a header without its body included', () => {
    expect(parseHubFrame(page()).ok).toBe(true);
    expect(parseHubFrame(page({ changes: [obj({ kind: 'note', body: undefined })] })).ok).toBe(true);
  });

  test('sync_page refuses a bad page or any bad object in it', () => {
    for (const over of [
      { id: 'x' },
      { changes: {} },
      { next: 1.5 },
      { more: 'no' },
      { changes: [obj({ kind: 'settings' })] },
      { changes: [obj({ objectId: '' })] },
      { changes: [obj({ rev: '2' })] },
      { changes: [obj({ seq: undefined })] },
      { changes: [obj({ hash: '' })] },
      { changes: [obj({ deleted: 0 })] },
      { changes: [obj({ body: [1] })] },
      { changes: [obj(), 'x'] },
    ]) {
      expect(parseHubFrame(page(over))).toEqual({ ok: false, problem: 'bad-shape', type: 'sync_page' });
    }
  });

  test('edit_result reads each result, and refuses a bad field', () => {
    const result = (over: Record<string, unknown> = {}) => JSON.stringify({ type: 'edit_result', id: uuid(6), result: 'applied', ...over });
    expect(parseHubFrame(result()).ok).toBe(true);
    expect(parseHubFrame(result({ result: 'conflict', objectId: 'po', rev: 3, why: 'stale', current: obj() })).ok).toBe(true);
    for (const over of [{ id: 'x' }, { result: 'ok' }, { objectId: '' }, { rev: -1 }, { why: 3 }, { current: obj({ rev: 'x' }) }]) {
      expect(parseHubFrame(result(over))).toEqual({ ok: false, problem: 'bad-shape', type: 'edit_result' });
    }
  });

  test('challenge needs a nonce and an integer hubTime', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'challenge', version: 2, nonce: 'n', hubTime: 1 })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'challenge', version: 2, nonce: '', hubTime: 1 })).ok).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'challenge', version: 2, nonce: 'n', hubTime: 1.2 })).ok).toBe(false);
  });

  test('an unknown refused reason still parses, so its id can be resolved', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'refused', id: uuid(2), reason: 'brand-new' })).ok).toBe(true);
  });

  test('a refused why is optional text no longer than MAX_TEXT', () => {
    const refused = (why: unknown) => parseHubFrame(JSON.stringify({ type: 'refused', id: uuid(2), reason: 'rate-limited', why })).ok;
    expect(refused('Wait an hour.')).toBe(true);
    expect(refused('x'.repeat(MAX_TEXT))).toBe(true);
    expect(refused('x'.repeat(MAX_TEXT + 1))).toBe(false);
    expect(refused(7)).toBe(false);
  });

  test("the Hub's refusal of a tainted write parses with its why", () => {
    const frame = parseHubFrame(JSON.stringify({ type: 'refused', id: uuid(2), reason: 'denied', why: 'tainted' }));
    expect(frame).toEqual({ ok: true, frame: { type: 'refused', id: uuid(2), reason: 'denied', why: 'tainted' } });
  });

  test('isUuidV4 takes lowercase v4 only', () => {
    expect(isUuidV4(HIRE)).toBe(true);
    expect(isUuidV4(uuid(0xabc))).toBe(true);
    expect(isUuidV4(uuid(0xabc).toUpperCase())).toBe(false);
    expect(isUuidV4('11111111-1111-1111-8111-111111111111')).toBe(false);
  });
});

describe('github_trust frames', () => {
  test('parse only with a list of non-empty repo names and an epoch', () => {
    const frame = (o: Record<string, unknown>) => parseHubFrame(JSON.stringify({ type: 'github_trust', cleanRepos: ['o/r'], at: 1, ...o })).ok;
    expect(frame({})).toBe(true);
    expect(frame({ cleanRepos: [] })).toBe(true);
    for (const bad of [{ cleanRepos: 'all' }, { cleanRepos: [''] }, { cleanRepos: [1] }, { cleanRepos: null }, { cleanRepos: undefined }, { at: 'now' }, { at: -1 }]) {
      expect([bad, frame(bad)]).toEqual([bad, false]);
    }
  });
});

describe('cutText', () => {
  test('drops NUL and replaces a lone surrogate, so the reply stays sendable', () => {
    expect(cutText('a\0b\uD800c\uDC00d\u{1F600}')).toBe('ab\uFFFDc\uFFFDd\u{1F600}');
  });

  test('leaves text at the limit alone', () => {
    const text = 'a'.repeat(MAX_TEXT);
    expect(cutText(text)).toBe(text);
  });

  test('cuts with the notice inside the limit', () => {
    const cut = cutText('a'.repeat(MAX_TEXT + 500));
    expect(cut.length).toBeLessThanOrEqual(MAX_TEXT);
    expect(cut.endsWith('(cut at 28,000 characters)')).toBe(true);
  });

  test('never ends the kept part on a lone high surrogate', () => {
    for (const [pad, emoji] of [[0, '\u{1F600}'], [1, '\u{1F600}'], [0, '\u{10000}'], [1, '\u{10000}'], [0, '\u{10FFFF}'], [1, '\u{10FFFF}']] as const) {
      const cut = cutText('a'.repeat(pad) + emoji.repeat(MAX_TEXT));
      const kept = cut.slice(0, cut.indexOf('\n… (cut'));
      const lastCode = kept.charCodeAt(kept.length - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
      expect(cut.length).toBeLessThanOrEqual(MAX_TEXT);
    }
  });
});

describe('chat frames', () => {
  const message = { id: uuid(10), from: 'owner', text: 'hello', at: 5, via: 'bodhilander' };
  const reply = { id: uuid(11), from: 'hire', text: 'on it', at: 6 };
  const card = {
    cardId: uuid(12), kind: 'needs_you', open: true, lines: ['Ship the fix', 'It needs your call'], status: '', tainted: false,
    buttons: [{ title: 'Done', decision: 'approved', choice: 'done' }, { title: 'Reply', decision: 'approved', choice: 'reply' }], raisedAt: 4,
  };
  const page = { type: 'chat_page', id: uuid(1), hireId: HIRE, messages: [message, reply], cards: [card], more: true };
  const parses = (frame: unknown) => parseHubFrame(JSON.stringify(frame)).ok;

  test('a page, a message and a card the Hub renders all parse', () => {
    expect(parses(page)).toBe(true);
    expect(parses({ type: 'chat_message', hireId: HIRE, message: reply })).toBe(true);
    expect(parses({ type: 'chat_card', hireId: HIRE, card: { ...card, open: false, status: 'Done, by Ann', buttons: [] } })).toBe(true);
    expect(parses({ type: 'chat_card', hireId: HIRE, card: { ...card, kind: 'a-kind-added-later' } })).toBe(true);
  });

  test('a mistyped or out-of-set field drops the whole frame', () => {
    expect(parses({ ...page, messages: [{ ...message, from: 'bot' }] })).toBe(false);
    expect(parses({ ...page, messages: [{ ...message, via: 'email' }] })).toBe(false);
    expect(parses({ ...page, messages: [{ ...reply, via: 'teams' }] })).toBe(false);
    expect(parses({ ...page, messages: [{ ...message, at: '5' }] })).toBe(false);
    expect(parses({ ...page, messages: [{ ...message, id: 'm1' }] })).toBe(false);
    expect(parses({ ...page, more: 'yes' })).toBe(false);
    expect(parses({ ...page, hireId: undefined })).toBe(false);
    expect(parses({ ...page, cards: [{ ...card, buttons: [{ title: 'Go', decision: 'maybe' }] }] })).toBe(false);
    expect(parses({ ...page, cards: [{ ...card, buttons: [{ title: 'Go', decision: 'approved', choice: 'later' }] }] })).toBe(false);
    expect(parses({ ...page, cards: [{ ...card, lines: 'one line' }] })).toBe(false);
    expect(parses({ type: 'chat_message', hireId: HIRE })).toBe(false);
  });

  test('a closed card that still offers buttons is refused, never shown answerable', () => {
    expect(parses({ type: 'chat_card', hireId: HIRE, card: { ...card, open: false } })).toBe(false);
  });

  test('the machine sends chat_read, chat_send and card_answer in their exact shapes', () => {
    const ok = (frame: unknown) => () => assertSendable(frame as MachineFrame);
    expect(ok({ type: 'chat_read', id: uuid(1), hireId: HIRE })).not.toThrow();
    expect(ok({ type: 'chat_read', id: uuid(1), hireId: HIRE, before: uuid(2) })).not.toThrow();
    expect(ok({ type: 'chat_send', id: uuid(1), hireId: HIRE, text: 'hi' })).not.toThrow();
    expect(ok({ type: 'card_answer', id: uuid(1), cardId: uuid(2), decision: 'approved' })).not.toThrow();
    expect(ok({ type: 'card_answer', id: uuid(1), cardId: uuid(2), decision: 'approved', choice: 'reply', text: 'done it' })).not.toThrow();
  });

  test('a chat frame with a forbidden or extra key is never sent', () => {
    const refused = (frame: unknown) => () => assertSendable(frame as MachineFrame);
    expect(refused({ type: 'chat_read', id: uuid(1), hireId: HIRE, conversationKey: 'person:x' })).toThrow(/malformed/);
    expect(refused({ type: 'chat_read', id: uuid(1), hireId: HIRE, before: 'oldest' })).toThrow(/malformed/);
    expect(refused({ type: 'chat_read', id: uuid(1), hireId: HIRE, page: 2 })).toThrow(/malformed/);
    expect(refused({ type: 'chat_send', id: uuid(1), hireId: HIRE, text: '' })).toThrow(/malformed/);
    expect(refused({ type: 'chat_send', id: uuid(1), hireId: HIRE, text: 'hi', epoch: 1 })).toThrow(/malformed/);
    expect(refused({ type: 'chat_send', id: uuid(1), hireId: HIRE, text: 'hi', mirror: false })).toThrow(/malformed/);
    expect(refused({ type: 'card_answer', id: uuid(1), cardId: uuid(2), decision: 'approved', personId: PERSON })).toThrow(/malformed/);
    expect(refused({ type: 'card_answer', id: uuid(1), cardId: uuid(2), decision: 'yes' })).toThrow(/malformed/);
    expect(refused({ type: 'card_answer', id: uuid(1), cardId: uuid(2), decision: 'approved', text: 'x'.repeat(4001) })).toThrow(/malformed/);
  });
});

describe('advertisedFeatures', () => {
  test('echoes the features this machine uses, boards among them, and drops the rest', async () => {
    const { advertisedFeatures } = await import('../hub-client');
    expect(advertisedFeatures(['chat', 'boards', 'unknown'])).toEqual(['chat', 'boards']);
    expect(advertisedFeatures('chat')).toEqual([]);
  });
});

describe('directory frames', () => {
  const person = {
    id: uuid(7), name: 'Ana Lima', upn: null, githubLogin: 'ana', aliases: ['Ana'], title: 'CTO', about: '', responsibilities: '',
    workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }, timezone: 'America/New_York', managerId: null,
  };

  test('a people_page parses with its people, and refuses any bad person', () => {
    const page = { type: 'people_page', id: uuid(1), people: [person], more: false };
    expect(parseHubFrame(JSON.stringify(page)).ok).toBe(true);
    for (const bad of [{ managerId: 'x' }, { upn: '' }, { workingHours: { days: [7], start: '09:00', end: '17:00' } }, { workingHours: { days: [1], start: '9:00', end: '17:00' } }, { name: '' }, { aliases: [''] }]) {
      expect(parseHubFrame(JSON.stringify({ ...page, people: [{ ...person, ...bad }] })).ok).toBe(false);
    }
    expect(parseHubFrame(JSON.stringify({ ...page, more: undefined })).ok).toBe(false);
  });

  test('people_read is org-wide: no hire, no epoch', () => {
    expect(() => assertSendable({ type: 'people_read', id: uuid(1) })).not.toThrow();
    expect(() => assertSendable({ type: 'people_read', id: uuid(1), after: uuid(2) })).not.toThrow();
    expect(() => assertSendable({ type: 'people_read', id: uuid(1), hireId: uuid(2) } as unknown as MachineFrame)).toThrow(/malformed/);
  });

  test('person_write carries one person by id or none, never a hire or an epoch; the Hub checks the fields', () => {
    expect(() => assertSendable({ type: 'person_write', id: uuid(1), fields: { name: 'Ana' } })).not.toThrow();
    expect(() => assertSendable({ type: 'person_write', id: uuid(1), personId: uuid(2), fields: { title: 'CTO', managerId: null, workingHours: null, email: 'ana@bodhi.com' } })).not.toThrow();
    for (const bad of [{ hireId: uuid(3) }, { epoch: 1 }, { personId: 'bob' }, { fields: 'x' }]) {
      expect(() => assertSendable({ type: 'person_write', id: uuid(1), personId: uuid(2), fields: { name: 'Ana' }, ...bad } as unknown as MachineFrame)).toThrow(/malformed/);
    }
  });
});

describe('board frames', () => {
  const ORG_REPO = 'software-development-llc/bodhi-care';
  const item = { id: 'PVTI_1', type: 'Issue', repo: ORG_REPO, number: 1, title: 't', state: 'OPEN', url: `https://github.com/${ORG_REPO}/issues/1`, createdAt: '2026-01-01T00:00:00Z', fields: { Status: 'Todo', Estimate: 3, 'Build By': null } };
  const page = { type: 'board_page', id: uuid(1), hireId: HIRE, op: 'item-list', board: 16, items: [item], more: false, withheld: 0, outside: false };
  const request = { type: 'board_request', id: uuid(1), hireId: HIRE, epoch: 2, requestedBy: PERSON, tainted: false };

  test('a board_page reads Issues and pull requests; a DraftIssue, a mismatched answer or a malformed item is refused', () => {
    expect(parseHubFrame(JSON.stringify(page)).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...page, items: [{ ...item, type: 'PullRequest' }], more: true, cursor: 'c1' })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...page, items: [{ ...item, createdAt: '2026-01-01T00:00:00.123+02:00' }] })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ ...page, op: 'item-add', items: undefined, item })).ok).toBe(true);
    for (const over of [
      { items: [{ ...item, type: 'DraftIssue' }] }, { items: [{ ...item, repo: 'other/x y' }] }, { items: [{ ...item, number: 0 }] }, { items: [{ ...item, createdAt: 1767225600000 }] }, { items: [{ ...item, createdAt: 'yesterday' }] }, { items: [{ ...item, createdAt: '2026-13-45T00:00:00Z' }] }, { items: [{ ...item, fields: { a: {} } }] },
      { op: 'view' }, { item }, { op: 'item-add' }, { board: 0 }, { hireId: 'x' }, { withheld: -1 }, { outside: 'no' },
    ]) {
      expect(parseHubFrame(JSON.stringify({ ...page, ...over }))).toEqual({ ok: false, problem: 'bad-shape', type: 'board_page' });
    }
  });

  test('issue-field-set takes repo, issue, issueFieldId and value, and its page carries issueFields and no board', () => {
    const set = { ...request, op: 'issue-field-set', repo: ORG_REPO, issue: 7, issueFieldId: 19848835, value: 'High' };
    expect(() => assertSendable(set as MachineFrame)).not.toThrow();
    expect(() => assertSendable({ ...set, value: 3 } as MachineFrame)).not.toThrow();
    for (const bad of [{ value: undefined }, { issue: 0 }, { issueFieldId: 'Priority' }, { repo: 'x' }, { board: 16 }, { field_id: 1 }, { value: {} }]) {
      expect(() => assertSendable({ ...set, ...bad } as MachineFrame)).toThrow(/malformed/);
    }
    const answer = { type: 'board_page', id: uuid(1), hireId: HIRE, op: 'issue-field-set', issueFields: { Priority: 'High', Estimate: null }, outside: false };
    expect(parseHubFrame(JSON.stringify(answer)).ok).toBe(true);
    for (const over of [{ board: 16 }, { issueFields: undefined, item }, { issueFields: { a: {} } }, { op: 'item-edit' }]) {
      expect(parseHubFrame(JSON.stringify({ ...answer, ...over }))).toEqual({ ok: false, problem: 'bad-shape', type: 'board_page' });
    }
    expect(parseHubFrame(JSON.stringify({ ...page, board: undefined }))).toEqual({ ok: false, problem: 'bad-shape', type: 'board_page' });
  });

  test('a board_request carries exactly the keys its op takes, and no token', () => {
    expect(() => assertSendable({ type: 'board_request', id: uuid(1), hireId: HIRE, epoch: 2, requestedBy: PERSON, op: 'view', board: 16 } as MachineFrame)).not.toThrow();
    const good = [
      { op: 'view', board: 16 }, { op: 'field-list', board: 16 }, { op: 'item-list', board: 16, after: 'c1' },
      { op: 'item-add', board: 16, url: `https://github.com/${ORG_REPO}/issues/1` },
      { op: 'item-edit', projectId: 'PVT_a', itemId: 'PVTI_1', fieldId: 'PVTF_1', text: 'x' }, { op: 'item-edit', projectId: 'PVT_a', itemId: 'PVTI_1', fieldId: 'PVTF_1', clear: true },
    ];
    for (const keys of good) expect(() => assertSendable({ ...request, ...keys } as MachineFrame)).not.toThrow();
    for (const keys of [
      { op: 'item-list' }, { op: 'item-add', board: 16 }, { op: 'view', board: 16, url: 'https://github.com/a/b/issues/1' }, { op: 'list', board: 16 },
      { op: 'item-edit', projectId: 'PVT_a', itemId: 'PVTI_1', fieldId: 'PVTF_1' }, { op: 'item-edit', projectId: 'PVT_a', itemId: 'PVTI_1', fieldId: 'PVTF_1', text: 'x', number: 1 },
      { op: 'view', board: 16, token: 'ghs_x' }, { op: 'view', board: 16, boardsToken: 'ghs_x' },
    ]) {
      expect(() => assertSendable({ ...request, ...keys } as MachineFrame)).toThrow(/malformed/);
    }
  });
});
