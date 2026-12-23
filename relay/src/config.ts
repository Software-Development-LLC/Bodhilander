/**
 * Environment-driven configuration for the relay.
 *
 * Fail fast (ConfigError) on invalid values; warn — via the returned
 * `warnings` list — on insecure development defaults. `loadConfig` takes the
 * env map explicitly so tests can exercise it without touching `process.env`.
 */

import path from 'node:path';
import { isValidProxyEntry } from './rate-limit';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface RelayConfig {
  port: number;
  publicUrl: string;
  dbPath: string;
  sessionSecret: string;
  logLevel: LogLevel;
  trustProxy: boolean;
  /**
   * Socket peers (IPs or IPv4 CIDRs) allowed to set X-Forwarded-For. Empty =
   * any peer, the old behaviour.
   */
  trustedProxies: string[];
  /** Extra allowed web origins; empty = same-origin only. */
  allowedOrigins: string[];
  linkCodeTtlSeconds: number;
  /** How long a prepared machine handoff stays available to be restored. */
  handoffTtlSeconds: number;
  /** Ceiling on one handoff's sealed bytes. */
  handoffMaxBytes: number;
  /** Where sealed bundles are written. Beside the database, so it is on the volume. */
  handoffDir: string;
  /** Ceiling on the whole store, so one machine's cap is not the disk's. */
  handoffStoreMaxBytes: number;
  /** GitHub OAuth app credentials — consumed in M2, optional for now. */
  githubClientId: string | null;
  githubClientSecret: string | null;
  /** If set, only active members of this GitHub org may sign in (empty = open). */
  allowedGithubOrg: string | null;
  vapidSubject: string;
  nodeEnv: string;
  isProduction: boolean;
  /** Source commit baked into the image at build time; null when unstamped. */
  commit: string | null;
}

export interface LoadedConfig {
  config: RelayConfig;
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const DEV_SESSION_SECRET = 'dev-only-insecure-session-secret';
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function fail(message: string): never {
  throw new ConfigError(message);
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`PORT must be an integer between 1 and 65535, got ${JSON.stringify(raw)}`);
  }
  return port;
}

function parsePositiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    fail(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseBool(name: string, raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(normalized)) return true;
  if (['false', '0', 'no'].includes(normalized)) return false;
  return fail(`${name} must be a boolean (true/false/1/0/yes/no), got ${JSON.stringify(raw)}`);
}

function parseTrustedProxies(raw: string | undefined): string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // A bad entry can widen trust (an empty prefix reads as /0 and trusts every
  // peer), so refuse it outright like every other malformed setting.
  for (const entry of entries) {
    if (!isValidProxyEntry(entry)) {
      fail(
        `TRUSTED_PROXY_CIDRS entries must be an IP address or an IPv4 CIDR like 10.0.0.0/8, got ${JSON.stringify(entry)}`,
      );
    }
  }
  return entries;
}

function proxyWarnings(trustProxy: boolean, trustedProxies: readonly string[]): string[] {
  if (trustProxy && trustedProxies.length === 0) {
    return [
      'TRUST_PROXY is on but TRUSTED_PROXY_CIDRS is not set — X-Forwarded-For is honoured from any peer, ' +
        'so the published port must be reachable only through the proxy.',
    ];
  }
  if (!trustProxy && trustedProxies.length > 0) {
    return ['TRUSTED_PROXY_CIDRS is set but TRUST_PROXY is off — the list has no effect.'];
  }
  return [];
}

export function loadConfig(env: Record<string, string | undefined> = process.env): LoadedConfig {
  const warnings: string[] = [];

  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';

  const port = env.PORT ? parsePort(env.PORT) : 8080;

  const publicUrl = env.PUBLIC_URL ?? `http://localhost:${port}`;
  try {
    // Validation only — the value itself is stored verbatim.
    new URL(publicUrl);
  } catch {
    fail(`PUBLIC_URL must be a valid absolute URL, got ${JSON.stringify(publicUrl)}`);
  }

  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) {
    if (isProduction) {
      fail('SESSION_SECRET is required when NODE_ENV=production');
    }
    sessionSecret = DEV_SESSION_SECRET;
    warnings.push(
      'SESSION_SECRET is not set — using an insecure built-in development default. ' +
        'Set SESSION_SECRET before exposing this service to a network.',
    );
  }

  const logLevelRaw = env.LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.includes(logLevelRaw as LogLevel)) {
    fail(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got ${JSON.stringify(logLevelRaw)}`);
  }
  const logLevel = logLevelRaw as LogLevel;

  const trustProxy = env.TRUST_PROXY ? parseBool('TRUST_PROXY', env.TRUST_PROXY) : false;

  const trustedProxies = parseTrustedProxies(env.TRUSTED_PROXY_CIDRS);
  warnings.push(...proxyWarnings(trustProxy, trustedProxies));

  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  const linkCodeTtlSeconds = env.LINK_CODE_TTL_SECONDS
    ? parsePositiveInt('LINK_CODE_TTL_SECONDS', env.LINK_CODE_TTL_SECONDS)
    : 600;

  const handoffTtlSeconds = env.HANDOFF_TTL_SECONDS
    ? parsePositiveInt('HANDOFF_TTL_SECONDS', env.HANDOFF_TTL_SECONDS)
    : 7 * 24 * 60 * 60;

  const handoffMaxBytes = env.HANDOFF_MAX_BYTES
    ? parsePositiveInt('HANDOFF_MAX_BYTES', env.HANDOFF_MAX_BYTES)
    : 256 * 1024 * 1024;

  const handoffStoreMaxBytes = env.HANDOFF_STORE_MAX_BYTES
    ? parsePositiveInt('HANDOFF_STORE_MAX_BYTES', env.HANDOFF_STORE_MAX_BYTES)
    : 8 * 1024 * 1024 * 1024;

  // Nothing else enforces the ARG/ENV pair in the Dockerfile, and an unstamped
  // image fails by answering `null` forever — on the day someone needs to know
  // what is deployed, which is too late to learn it was never wired.
  // An unset --build-arg arrives as "", so empty and absent mean the same here.
  const stamp = env.RELAY_BUILD_COMMIT?.trim() ?? '';
  const commit = stamp === '' ? null : stamp;
  if (isProduction && !commit) {
    warnings.push(
      'RELAY_BUILD_COMMIT is not set — /health cannot identify this deployment. ' +
        'Build the image with --build-arg RELAY_COMMIT=<sha>.',
    );
  }

  const dbPath = env.DB_PATH ?? './data/relay.db';
  // Beside the database, which is what the deployment puts on a volume. An
  // in-memory database has no directory to sit beside, so the caller must say
  // where — a fixed name under the system temp directory would be a
  // world-writable path holding other people's sealed bundles, and one nobody
  // chose. Every caller here already passes HANDOFF_DIR alongside `:memory:`.
  const handoffDir =
    env.HANDOFF_DIR ??
    (dbPath === ':memory:'
      ? fail('HANDOFF_DIR must be set when DB_PATH is :memory:, since there is no database directory to sit beside')
      : path.join(path.dirname(path.resolve(dbPath)), 'handoffs'));

  return {
    config: {
      port,
      publicUrl,
      dbPath,
      sessionSecret,
      logLevel,
      trustProxy,
      trustedProxies,
      allowedOrigins,
      linkCodeTtlSeconds,
      handoffTtlSeconds,
      handoffMaxBytes,
      handoffDir,
      handoffStoreMaxBytes,
      githubClientId: env.GITHUB_CLIENT_ID || null,
      githubClientSecret: env.GITHUB_CLIENT_SECRET || null,
      allowedGithubOrg: env.ALLOWED_GITHUB_ORG?.trim() || null,
      vapidSubject: env.VAPID_SUBJECT ?? 'mailto:admin@localhost',
      nodeEnv,
      isProduction,
      commit,
    },
    warnings,
  };
}
