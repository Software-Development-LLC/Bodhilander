import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { GithubTrust } from '../github-trust';
import { LiveSettings, MACHINE_SETTING_DEFAULTS } from '../live-settings';
import { parseHubFrame, assertSendable } from '../protocol-parse';

const entry = (scope: string, key: string, value: unknown) => ({ scope, key, value, defaultValue: 0, updatedBy: 'p', updatedAt: 1 });

describe('live settings', () => {
  test('a hire value beats the org value, which beats the default; a wrong type is ignored', () => {
    const s = new LiveSettings();
    expect(s.get('gateway.timeoutMs')).toBe(MACHINE_SETTING_DEFAULTS['gateway.timeoutMs']);
    s.apply({ at: 2, entries: [entry('org', 'gateway.timeoutMs', 1000), entry('h1', 'gateway.timeoutMs', 2000), entry('org', 'screenshot.maxBytes', 'big')] as never });
    expect(s.get('gateway.timeoutMs')).toBe(1000);
    expect(s.get('gateway.timeoutMs', 'h1')).toBe(2000);
    expect(s.get('screenshot.maxBytes')).toBe(MACHINE_SETTING_DEFAULTS['screenshot.maxBytes']);
  });

  test('an older frame never replaces a newer one', () => {
    const s = new LiveSettings();
    s.apply({ at: 5, entries: [entry('org', 'gateway.timeoutMs', 1000)] as never });
    s.apply({ at: 4, entries: [entry('org', 'gateway.timeoutMs', 9)] as never });
    expect(s.get('gateway.timeoutMs')).toBe(1000);
  });

  test('admin is true only when the frame says true; missing or anything else is not admin', () => {
    const s = new LiveSettings();
    expect(s.isAdmin()).toBe(false);
    s.apply({ at: 1, entries: [], admin: true });
    expect(s.isAdmin()).toBe(true);
    s.apply({ at: 2, entries: [] });
    expect(s.isAdmin()).toBe(false);
    s.apply({ at: 3, entries: [], admin: 'yes' as never });
    expect(s.isAdmin()).toBe(false);
    s.apply({ at: 4, entries: [], admin: true });
    s.clear();
    expect(s.isAdmin()).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'settings', at: 1, entries: [], admin: true })).ok).toBe(true);
  });

  test('settings frames parse, and a setting edit is sendable with a value or null to reset it', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'settings', at: 1, entries: [entry('org', 'gateway.timeoutMs', 5)] })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'settings', at: 1, entries: [{ scope: 'org' }] })).ok).toBe(false);
    for (const value of [5, 'x', true, ['a'], null]) {
      expect(() => assertSendable({ type: 'setting_edit', id: '11111111-1111-4111-8111-111111111111', scope: 'org', key: 'gateway.timeoutMs', value })).not.toThrow();
    }
    expect(() => assertSendable({ type: 'setting_edit', id: '11111111-1111-4111-8111-111111111111', scope: 'org', key: 'k', value: { a: 1 } as never })).toThrow();
  });
});

describe('the clean repo set', () => {
  test('no repo is clean before the Hub says so; then only org repos it names are', () => {
    const t = new GithubTrust();
    expect(t.isClean('software-development-llc/app')).toBe(false);
    t.applyTrust({ cleanRepos: ['software-development-llc/app', 'other/repo'], at: 1 });
    expect(t.isClean('Software-Development-LLC/App')).toBe(true);
    expect(t.isClean('software-development-llc/site')).toBe(false);
    expect(t.isClean('other/repo')).toBe(false);
  });

  test('github_trust, github_auth and an owner token frame parse; an owner token request carries no repos', () => {
    expect(parseHubFrame(JSON.stringify({ type: 'github_trust', cleanRepos: ['o/r'], at: 1 })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'github_auth', authorizedAt: null, lostAt: null, login: null, authorizeUrl: 'https://crew.example/auth' })).ok).toBe(true);
    expect(parseHubFrame(JSON.stringify({ type: 'github_auth', authorizedAt: null, lostAt: null, login: null, authorizeUrl: 'javascript:alert(1)' })).ok).toBe(false);
    expect(parseHubFrame(JSON.stringify({ type: 'token', id: '11111111-1111-4111-8111-111111111111', token: 't', expiresAt: 1, repos: [], scope: 'owner', login: 'ann' })).ok).toBe(true);
    const base = { type: 'token_request', id: '11111111-1111-4111-8111-111111111111', hireId: '22222222-2222-4222-8222-222222222222', epoch: 1, requestedBy: '33333333-3333-4333-8333-333333333333', tainted: false } as const;
    expect(() => assertSendable({ ...base, scope: 'owner' })).not.toThrow();
    expect(() => assertSendable({ ...base, scope: 'owner', repos: ['o/r'] })).toThrow();
  });
});

describe('the keys the Hub leaves to this machine', () => {
  const HUB_MACHINE_READ = ['gateway.maxOutputBytes', 'gateway.timeoutMs', 'gateway.tokenReuseMs', 'gateway.tokenWaitMs'];
  const PER_HIRE = ['gateway.maxOutputBytes', 'gateway.timeoutMs'];
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name === '__tests__' ? [] : sources(p);
      return d.name.endsWith('.ts') && !d.name.endsWith('.test.ts') ? [fs.readFileSync(p, 'utf8')] : [];
    });
  const code = sources(path.join(import.meta.dir, '..')).join('\n');

  test('each has a default and a reader here, and the per-hire ones are read for the hire', () => {
    for (const key of HUB_MACHINE_READ) {
      expect([key, key in MACHINE_SETTING_DEFAULTS]).toEqual([key, true]);
      expect([key, code.includes(`liveSettings.get('${key}'`)]).toEqual([key, true]);
    }
    for (const key of PER_HIRE) expect([key, new RegExp(`liveSettings\\.get\\('${key.replace('.', '\\.')}', hireId\\)`).test(code)]).toEqual([key, true]);
    for (const key of Object.keys(MACHINE_SETTING_DEFAULTS)) expect([key, code.includes(`liveSettings.get('${key}'`)]).toEqual([key, true]);
  });
});
