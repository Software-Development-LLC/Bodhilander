import pkg from '../package.json';
import type { RelayConfig } from './config';
import type { Logger } from './logger';
import type { HandoffBundle, Machine, MachineGrant, Repositories, ShareInvite, User } from './repositories';
import { fromBase64, randomToken, timingSafeEqualHex, verifyEd25519 } from './crypto';
import {
  buildHandoffDeleteMessage,
  buildHandoffGetMessage,
  buildHandoffMetaMessage,
  buildHandoffPutMessage,
  buildLinkMessage,
  buildShareCreateMessage,
  HANDOFF_DIGEST_HEADER,
  HANDOFF_ID_HEADER,
  HANDOFF_ISSUED_AT_HEADER,
  HANDOFF_SIGNATURE_HEADER,
  LINK_MAX_SKEW_MS,
  MINTABLE_ROLES,
} from './protocol';
import {
  buildAuthorizeUrl,
  exchangeCodeForProfile,
  GithubOAuthError,
  OrgMembershipError,
  type GithubOAuthConfig,
} from './auth/github';
import {
  clearCookie,
  OAUTH_STATE_COOKIE,
  parseCookies,
  SESSION_COOKIE,
  serializeCookie,
} from './auth/cookies';
import { createDevRoutes } from './dev';
import { createWebClient } from './web';
import { clientIp, createRateLimiter, isTrustedPeer, type RateLimiter } from './rate-limit';
import { MAX_JSON_BODY_BYTES } from './server';
import {
  bundlePath,
  commitHandoff,
  discardHandoff,
  handoffSize,
  HandoffTooLarge,
  removeHandoff,
  writeHandoff,
} from './handoff-store';

/**
 * HTTP surface of the relay (M2), as a `fetch`-style handler for `Bun.serve`.
 * WebSocket upgrades are handled separately in `index.ts`.
 *
 * Routes:
 *   GET  /health                      — liveness + build stamp (unauthenticated)
 *   GET  /auth/github/login           — begin GitHub OAuth
 *   GET  /auth/github/callback        — finish OAuth, set session cookie
 *   POST /auth/logout                 — destroy session
 *   GET  /api/me                      — current user (session)
 *   GET  /api/machines                — user's linked machines (session)
 *   POST /link                        — agent registers a machine (Ed25519-signed)
 *   POST /link/claim                  — user claims a link code (session)
 *   POST /api/machines/:id/shares     — owner mints an invite (Ed25519-signed)
 *   GET  /api/machines/:id/shares     — owner lists invites + grants (session)
 *   DEL  /api/machines/:id/shares/:id — owner revokes an invite (session)
 *   POST /api/shares/redeem           — guest redeems a code (session)
 *   GET  /api/shares                  — guest lists their grants (session)
 *   DEL  /api/shares/:grantId         — owner OR grantee ends a grant (session)
 *   PUT  /api/machines/:id/handoff    — machine uploads a sealed handoff
 *   GET  /api/machines/:id/handoff    — what handoff is waiting, if any
 *   GET  /api/machines/:id/handoff/bundle — the sealed bytes
 *   DEL  /api/machines/:id/handoff    — destination acknowledges a restore
 */
export interface RelayContext {
  config: RelayConfig;
  logger: Logger;
  repos: Repositories;
  /** Injectable for tests; defaults to global fetch (used for GitHub calls). */
  fetchImpl?: typeof fetch;
  /** Injectable so the caller can sweep it from the reaper; defaults to a fresh one. */
  rateLimiter?: RateLimiter;
  /**
   * Called when a guest redeems an invite, so the gateway can wake the owner's
   * agent. HTTP and WebSocket are separate surfaces; this is the seam between
   * them rather than a shared mutable table.
   */
  onGrantRedeemed?: (grant: MachineGrant) => void;
  /** Called when a grant is revoked over HTTP, so live sockets can be cut. */
  onGrantRevoked?: (grant: MachineGrant) => void;
}

const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

/** Abuse limits on the two routes that mint or consume a secret. */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const LINK_PER_IP = 10;
const LINK_PER_KEY = 5;
/** Tighter: this is where a link code would be guessed at. */
const CLAIM_PER_IP = 20;
/** Minting invites is cheap for an owner and pointless to do in bulk. */
const SHARE_PER_IP = 20;
/** A handoff is a rare, deliberate act, and each one costs the disk a bundle. */
const HANDOFF_UPLOAD_PER_IP = 5;
const HANDOFF_UPLOAD_PER_MACHINE = 5;
/** Reading is cheap, but a restore may be retried after a mistyped phrase. */
const HANDOFF_READ_PER_IP = 30;
/** One acknowledgement ends a restore; the rest of these are retried replies. */
const HANDOFF_DELETE_PER_IP = 10;

/**
 * Ceilings on what an invite may ask for. The desktop offers far shorter
 * defaults; these exist so a malformed or hostile request cannot produce a
 * grant that outlives any reasonable session.
 */
/** Upper bound for a grant that expires at all; 0 means "until revoked". */
const MAX_GRANT_TTL_SECONDS = 24 * 60 * 60;
const MAX_INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;

export function createRouter(ctx: RelayContext) {
  const { config, logger, repos, onGrantRedeemed, onGrantRevoked } = ctx;
  const limiter = ctx.rateLimiter ?? createRateLimiter();
  const version = pkg.version ?? '0.0.0';
  const secure = config.isProduction || config.trustProxy;

  // Web client (sign-in + link-code claim), served at `/`.
  const webRoute = createWebClient(config);
  // Dev-only fake sign-in (/dev/login). Never mounted in production.
  const devRoute = config.isProduction ? null : createDevRoutes(config, repos);

  const githubConfig: GithubOAuthConfig | null =
    config.githubClientId && config.githubClientSecret
      ? {
          clientId: config.githubClientId,
          clientSecret: config.githubClientSecret,
          redirectUri: `${config.publicUrl}/auth/github/callback`,
        }
      : null;

  function currentUser(req: Request): User | null {
    const token = parseCookies(req.headers.get('cookie'))[SESSION_COOKIE];
    return token ? repos.getUserBySessionToken(token) : null;
  }

  /** Peers already reported for an ignored X-Forwarded-For; bounded so a scan cannot grow it. */
  const warnedUntrustedPeers = new Set<string>();
  const MAX_WARNED_PEERS = 100;
  let capNoticeLogged = false;

  /**
   * With an allowlist, an X-Forwarded-For from a peer that is not on it is
   * dropped and the caller is bucketed by the peer's address. When the list is
   * wrong that puts every caller in one bucket, so say so once per peer: it is
   * the only trace on-call has of why limits suddenly trip for everyone.
   */
  function warnIfForwardedHeaderIgnored(req: Request, peerIp: string | null): void {
    if (!config.trustProxy || config.trustedProxies.length === 0 || !peerIp) return;
    if (warnedUntrustedPeers.has(peerIp) || capNoticeLogged) return;
    if (!req.headers.has('x-forwarded-for') || isTrustedPeer(peerIp, config.trustedProxies)) return;
    if (warnedUntrustedPeers.size >= MAX_WARNED_PEERS) {
      // Say once that the list is full, so a missing line is not read as "no such peer".
      capNoticeLogged = true;
      logger.warn('ignoring X-Forwarded-For from peers not in TRUSTED_PROXY_CIDRS; further peers will not be reported', {
        reported: MAX_WARNED_PEERS,
      });
      return;
    }
    warnedUntrustedPeers.add(peerIp);
    logger.warn('ignoring X-Forwarded-For from a peer not in TRUSTED_PROXY_CIDRS', { peer: peerIp });
  }

  /**
   * Charge one hit against `bucket` for this caller. Returns a 429 when the
   * window is exhausted, otherwise null. Fails OPEN when no address can be
   * resolved — bucketing every anonymous caller together would turn one abuser
   * into a global outage.
   */
  function limited(req: Request, peerIp: string | null, bucket: string, limit: number): Response | null {
    warnIfForwardedHeaderIgnored(req, peerIp);
    const ip = clientIp(req, peerIp, config.trustProxy, config.trustedProxies);
    if (!ip) return null;
    const result = limiter.check(`${bucket}:${ip}`, limit, RATE_WINDOW_MS);
    if (result.allowed) return null;
    logger.warn('rate limited', { bucket, path: new URL(req.url).pathname });
    return json({ error: 'rate_limited' }, 429, { 'retry-after': String(result.retryAfter) });
  }

  type RouteHandler = (req: Request, peerIp: string | null) => Response | Promise<Response>;

  /** Routes matched on method and exact path, keyed `METHOD /path`. */
  const exactRoutes = new Map<string, RouteHandler>([
    ['GET /health', () => json({ ok: true, version, commit: config.commit, uptime: process.uptime() })],
    ['GET /auth/github/login', handleLogin],
    ['POST /auth/logout', handleLogout],
    ['GET /api/me', handleMe],
    ['GET /api/machines', handleListMachines],
    ['POST /link', async (req, peerIp) => limited(req, peerIp, 'link', LINK_PER_IP) ?? (await handleLink(req))],
    [
      'POST /link/claim',
      async (req, peerIp) => limited(req, peerIp, 'claim', CLAIM_PER_IP) ?? (await handleClaim(req)),
    ],
    ['GET /api/shares', handleListMyShares],
    // Code-guessing surface, same as /link/claim.
    [
      'POST /api/shares/redeem',
      async (req, peerIp) => limited(req, peerIp, 'redeem', CLAIM_PER_IP) ?? (await handleRedeem(req)),
    ],
  ]);

  return async function route(req: Request, peerIp: string | null = null): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method;

    try {
      const handoff = matchMachineHandoff(pathname);
      const refused = refuseOversizeBody(req, method, handoff);
      if (refused) return refused;

      const webResponse = webRoute(req);
      if (webResponse) return webResponse;

      if (devRoute) {
        const devResponse = await devRoute(req);
        if (devResponse) return devResponse;
      }

      if (pathname === '/auth/github/callback' && method === 'GET') {
        return handleOAuthCallback(url, req);
      }

      const exact = exactRoutes.get(`${method} ${pathname}`);
      if (exact) return await exact(req, peerIp);

      const routed = await routeParameterised(req, method, pathname, handoff, peerIp);
      return routed ?? json({ error: 'not_found' }, 404);
    } catch (err) {
      if (err instanceof PayloadTooLarge) return json({ error: 'payload_too_large' }, 413);
      logger.error('unhandled http error', {
        method,
        path: pathname,
        err: err instanceof Error ? err.message : String(err),
      });
      return json({ error: 'internal_error' }, 500);
    }
  };

  /**
   * A handoff sets Bun's body ceiling for the whole server, so only the route
   * that wants it may exceed the JSON bound. This refuses a declared oversize
   * before a byte is pulled; `readJson` bounds the rest.
   */
  function refuseOversizeBody(req: Request, method: string, handoff: MachineHandoffPath | null): Response | null {
    const isHandoffUpload = method === 'PUT' && !!handoff && !handoff.bundle;
    const declaredLength = Number(req.headers.get('content-length') ?? 0);
    if (!isHandoffUpload && declaredLength > MAX_JSON_BODY_BYTES) {
      return json({ error: 'payload_too_large' }, 413);
    }
    return null;
  }

  /** Routes whose path carries an id. Null when none of them matches. */
  async function routeParameterised(
    req: Request,
    method: string,
    pathname: string,
    handoff: MachineHandoffPath | null,
    peerIp: string | null,
  ): Promise<Response | null> {
    const shares = matchMachineShares(pathname);
    if (shares) {
      const response = await routeMachineShares(req, method, shares, peerIp);
      if (response) return response;
    }

    const grantId = matchShareGrant(pathname);
    if (grantId && method === 'DELETE') return handleRevokeGrant(req, grantId);

    if (handoff) return routeMachineHandoff(req, method, handoff, peerIp);
    return null;
  }

  async function routeMachineShares(
    req: Request,
    method: string,
    shares: { machineId: string; inviteId: string | null },
    peerIp: string | null,
  ): Promise<Response | null> {
    if (method === 'POST' && !shares.inviteId) {
      return limited(req, peerIp, 'share', SHARE_PER_IP) ?? (await handleCreateShare(req, shares.machineId));
    }
    if (method === 'GET' && !shares.inviteId) return handleListShares(req, shares.machineId);
    if (method === 'DELETE' && shares.inviteId) {
      return handleRevokeInvite(req, shares.machineId, shares.inviteId);
    }
    return null;
  }

  async function routeMachineHandoff(
    req: Request,
    method: string,
    handoff: MachineHandoffPath,
    peerIp: string | null,
  ): Promise<Response | null> {
    if (method === 'PUT' && !handoff.bundle) {
      return (
        limited(req, peerIp, 'handoff-put', HANDOFF_UPLOAD_PER_IP) ??
        (await handleHandoffPut(req, handoff.machineId))
      );
    }
    if (method === 'GET') {
      return (
        limited(req, peerIp, 'handoff-read', HANDOFF_READ_PER_IP) ??
        (await handleHandoffRead(req, handoff.machineId, handoff.bundle))
      );
    }
    if (method === 'DELETE' && !handoff.bundle) {
      return (
        limited(req, peerIp, 'handoff-delete', HANDOFF_DELETE_PER_IP) ??
        (await handleHandoffDelete(req, handoff.machineId))
      );
    }
    return null;
  }

  function handleLogin(): Response {
    if (!githubConfig) return json({ error: 'oauth_not_configured' }, 503);
    const state = randomToken(16);
    return new Response(null, {
      status: 302,
      headers: {
        location: buildAuthorizeUrl(githubConfig, state, !!config.allowedGithubOrg),
        'set-cookie': serializeCookie(OAUTH_STATE_COOKIE, state, { secure, maxAgeSeconds: 600 }),
      },
    });
  }

  function handleLogout(req: Request): Response {
    const token = parseCookies(req.headers.get('cookie'))[SESSION_COOKIE];
    if (token) repos.deleteSession(token);
    return new Response(null, {
      status: 204,
      headers: { 'set-cookie': clearCookie(SESSION_COOKIE, secure) },
    });
  }

  function handleMe(req: Request): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    return json({ user: publicUser(user) });
  }

  function handleListMachines(req: Request): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    return json({ machines: machinesFor(user) });
  }

  async function handleOAuthCallback(url: URL, req: Request): Promise<Response> {
    if (!githubConfig) return json({ error: 'oauth_not_configured' }, 503);

    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookieState = parseCookies(req.headers.get('cookie'))[OAUTH_STATE_COOKIE];

    if (!code || !state || !cookieState || state !== cookieState) {
      return json({ error: 'invalid_oauth_state' }, 400);
    }

    let profile;
    try {
      profile = await exchangeCodeForProfile(githubConfig, code, ctx.fetchImpl ?? fetch, config.allowedGithubOrg);
    } catch (err) {
      if (err instanceof OrgMembershipError) {
        // Valid GitHub user, but not in the required org — deny, don't sign in.
        logger.info('sign-in denied: not an org member', { org: config.allowedGithubOrg });
        const headers = new Headers({ location: `${config.publicUrl}/?denied=org` });
        headers.append('set-cookie', clearCookie(OAUTH_STATE_COOKIE, secure));
        return new Response(null, { status: 302, headers });
      }
      if (err instanceof GithubOAuthError) {
        logger.warn('github oauth exchange failed', { err: err.message });
        return json({ error: 'oauth_exchange_failed' }, 502);
      }
      throw err;
    }

    const user = repos.upsertGithubUser(profile);
    const { token, expiresAt } = repos.createSession(user.id, SESSION_TTL_SECONDS);
    logger.info('user signed in', { userId: user.id });

    const headers = new Headers({ location: `${config.publicUrl}/` });
    headers.append(
      'set-cookie',
      serializeCookie(SESSION_COOKIE, token, {
        secure,
        maxAgeSeconds: Math.floor((expiresAt - Date.now()) / 1000),
      }),
    );
    headers.append('set-cookie', clearCookie(OAUTH_STATE_COOKIE, secure));
    return new Response(null, { status: 302, headers });
  }

  async function handleLink(req: Request): Promise<Response> {
    const body = await readJson(req);
    if (!body) return json({ error: 'invalid_json' }, 400);

    const { machineName, ed25519Pub, x25519Pub, issuedAt, signature } = body as Record<string, unknown>;
    if (
      typeof machineName !== 'string' ||
      typeof ed25519Pub !== 'string' ||
      typeof x25519Pub !== 'string' ||
      typeof issuedAt !== 'number' ||
      typeof signature !== 'string' ||
      machineName.length === 0 ||
      machineName.length > 128
    ) {
      return json({ error: 'invalid_request' }, 400);
    }

    if (Math.abs(Date.now() - issuedAt) > LINK_MAX_SKEW_MS) {
      return json({ error: 'stale_request' }, 400);
    }

    const edBytes = fromBase64(ed25519Pub);
    const xBytes = fromBase64(x25519Pub);
    const sigBytes = fromBase64(signature);
    if (!edBytes || !xBytes || !sigBytes || edBytes.length !== 32 || xBytes.length !== 32) {
      return json({ error: 'invalid_keys' }, 400);
    }

    const message = buildLinkMessage({ ed25519PubB64: ed25519Pub, x25519PubB64: x25519Pub, machineName, issuedAt });
    const verified = await verifyEd25519(edBytes, sigBytes, message);
    if (!verified) return json({ error: 'bad_signature' }, 401);

    // Charged only after the signature verifies, so nobody can exhaust someone
    // else's budget by naming their key. Bounds the unclaimed rows one keypair
    // can accumulate, independent of how many addresses it comes from.
    const perKey = limiter.check(`link:key:${ed25519Pub}`, LINK_PER_KEY, RATE_WINDOW_MS);
    if (!perKey.allowed) {
      logger.warn('rate limited', { bucket: 'link:key' });
      return json({ error: 'rate_limited' }, 429, { 'retry-after': String(perKey.retryAfter) });
    }

    const { code, expiresAt } = repos.createLinkCode(machineName, edBytes, xBytes, config.linkCodeTtlSeconds);
    logger.info('link code issued', { machineName });
    return json({ code, expiresAt });
  }

  async function handleClaim(req: Request): Promise<Response> {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);

    const body = await readJson(req);
    const code = body && typeof (body as Record<string, unknown>).code === 'string' ? (body as { code: string }).code : null;
    if (!code) return json({ error: 'invalid_request' }, 400);

    const result = repos.claimLinkCode(code, user.id);
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 409;
      return json({ error: `link_${result.reason}` }, status);
    }
    logger.info('machine linked', { userId: user.id, machineId: result.machine.id });
    return json({ machine: publicMachine(result.machine) });
  }

  // --- sharing (M5.2) ---

  /**
   * Every machine this user can reach, owned and shared-with, in one list.
   *
   * A guest's entry carries the certificate it must present. The relay holds
   * that blob but cannot read it — and cannot mint one, which is the whole
   * point of the agent countersigning.
   */
  function machinesFor(user: User) {
    const owned = repos.listMachines(user.id).map((m) => ({
      ...publicMachine(m),
      relation: 'owner' as const,
      ownerName: null as string | null,
      grantId: null as string | null,
      role: null as string | null,
      certificate: null as string | null,
    }));

    const shared = [];
    for (const grant of repos.listGrantsForUser(user.id)) {
      // Only grants the agent has actually countersigned are usable; a pending
      // one is a request the owner has not answered. The expiry check matters
      // because the reaper runs every ten minutes — without it a lapsed grant
      // would keep being listed, certificate and all, until it happened to be
      // swept.
      if (grant.status !== 'active' || !grant.certificate) continue;
      if (grant.expires_at !== null && grant.expires_at <= Date.now()) continue;
      const machine = repos.getMachine(grant.machine_id);
      if (!machine) continue;
      const owner = repos.getUser(machine.user_id);
      shared.push({
        ...publicMachine(machine),
        relation: 'grantee' as const,
        // Label by person: "machine" is owner vocabulary.
        ownerName: owner?.display_name ?? null,
        grantId: grant.id,
        role: grant.role,
        certificate: grant.certificate,
      });
    }
    return [...owned, ...shared];
  }

  /**
   * Create an invite. Ed25519-signed by the machine, not session-authenticated:
   * only the machine can countersign a grant, so only the machine may offer
   * one — a stolen session cookie cannot mint invites.
   */
  async function handleCreateShare(req: Request, machineId: string): Promise<Response> {
    const body = await readJson(req);
    if (!body) return json({ error: 'invalid_json' }, 400);

    const { expectedGithubLogin, role, grantTtlSeconds, inviteTtlSeconds, issuedAt, signature, label } =
      body as Record<string, unknown>;

    if (
      typeof role !== 'string' ||
      typeof grantTtlSeconds !== 'number' ||
      typeof inviteTtlSeconds !== 'number' ||
      typeof issuedAt !== 'number' ||
      typeof signature !== 'string' ||
      (expectedGithubLogin !== null && typeof expectedGithubLogin !== 'string') ||
      (label !== undefined && label !== null && typeof label !== 'string')
    ) {
      return json({ error: 'invalid_request' }, 400);
    }
    if (!(MINTABLE_ROLES as readonly string[]).includes(role)) return json({ error: 'invalid_role' }, 400);
    // 0 is "until the owner revokes it" — see GRANT_TTL_UNTIL_REVOKED. The
    // relay stores it and nothing more: it is not the authority on how long a
    // grant lives, the machine that signs the certificate is, and that machine
    // ends the grant on revoke or on a restart of the shared session whatever
    // the clock says. Every other value stays capped.
    if (!Number.isInteger(grantTtlSeconds) || grantTtlSeconds < 0) return json({ error: 'invalid_ttl' }, 400);
    if (grantTtlSeconds > MAX_GRANT_TTL_SECONDS) return json({ error: 'invalid_ttl' }, 400);
    if (inviteTtlSeconds <= 0 || inviteTtlSeconds > MAX_INVITE_TTL_SECONDS) return json({ error: 'invalid_ttl' }, 400);
    if (Math.abs(Date.now() - issuedAt) > LINK_MAX_SKEW_MS) return json({ error: 'stale_request' }, 400);

    const machine = repos.getMachine(machineId);
    if (!machine) return json({ error: 'not_found' }, 404);

    const sigBytes = fromBase64(signature);
    if (!sigBytes) return json({ error: 'invalid_request' }, 400);
    const message = buildShareCreateMessage({
      machineId,
      expectedGithubLogin: expectedGithubLogin ?? '',
      role,
      grantTtlSeconds,
      inviteTtlSeconds,
      issuedAt,
    });
    if (!(await verifyEd25519(new Uint8Array(machine.ed25519_pubkey), sigBytes, message))) {
      return json({ error: 'bad_signature' }, 401);
    }

    const { invite, code } = repos.createShareInvite({
      machineId,
      expectedGithubLogin: expectedGithubLogin ?? null,
      role: role as 'viewer' | 'operator',
      label: (label as string | undefined) ?? null,
      grantTtlSeconds,
      inviteTtlSeconds,
    });

    logger.info('share invite created', { machineId, addressed: !!invite.expected_github_login });
    // The CODE only — never a URL. If the relay authored the invite link it
    // could put its own fingerprint in the `#fp=` fragment and serve the
    // matching key, making the guest's three-way check agree perfectly and
    // manufacturing a false "verified". The desktop composes the URL locally.
    return json({ inviteId: invite.id, code, expiresAt: invite.expires_at });
  }

  function handleListShares(req: Request, machineId: string): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const machine = repos.getMachine(machineId);
    if (!machine || machine.user_id !== user.id) return json({ error: 'not_found' }, 404);
    return json({
      invites: repos.listShareInvites(machineId).map(publicInvite),
      grants: repos.listGrantsForMachine(machineId).map((g) => publicGrant(g, repos.getUser(g.grantee_user_id))),
    });
  }

  function handleRevokeInvite(req: Request, machineId: string, inviteId: string): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const machine = repos.getMachine(machineId);
    if (!machine || machine.user_id !== user.id) return json({ error: 'not_found' }, 404);
    if (!repos.revokeShareInvite(machineId, inviteId)) return json({ error: 'not_found' }, 404);
    return new Response(null, { status: 204 });
  }

  function handleListMyShares(req: Request): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const grants = repos.listGrantsForUser(user.id).map((g) => {
      const machine = repos.getMachine(g.machine_id);
      const owner = machine ? repos.getUser(machine.user_id) : null;
      return {
        ...publicGrant(g, user),
        machineId: g.machine_id,
        machineName: machine?.name ?? null,
        ownerName: owner?.display_name ?? null,
      };
    });
    return json({ grants });
  }

  async function handleRedeem(req: Request): Promise<Response> {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);

    const body = await readJson(req);
    const code = body && typeof (body as Record<string, unknown>).code === 'string' ? (body as { code: string }).code : null;
    if (!code) return json({ error: 'invalid_request' }, 400);

    // The desktop generates grant ids so a reused one cannot silently hand one
    // grant's holder another grant's sessions — but redemption happens here,
    // before the desktop is involved. A UUID minted here is still opaque to
    // the guest, and the agent refuses any grantId absent from its own table,
    // so a collision fails closed rather than widening anything.
    const result = repos.redeemShareInvite(code, user, crypto.randomUUID());
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 409;
      // Logged because a refusal is the one outcome the guest cannot explain
      // and the owner cannot see. `login_unknown` in particular looked exactly
      // like a wrong account from the outside.
      logger.info('share invite refused', { reason: result.reason });
      return json({ error: `invite_${result.reason}` }, status);
    }

    logger.info('share invite redeemed', { machineId: result.grant.machine_id, grantId: result.grant.id });
    onGrantRedeemed?.(result.grant);
    // Pending, deliberately: the guest is waiting on the owner, and the client
    // must render that rather than a broken terminal.
    return json({ grant: publicGrant(result.grant, user), status: 'pending' });
  }

  function handleRevokeGrant(req: Request, grantId: string): Response {
    const user = currentUser(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const grant = repos.getGrant(grantId);
    if (!grant) return json({ error: 'not_found' }, 404);

    const machine = repos.getMachine(grant.machine_id);
    const isOwner = !!machine && machine.user_id === user.id;
    const isGrantee = grant.grantee_user_id === user.id;
    // A grantee may hand access back; anyone else gets the same answer as a
    // grant that does not exist.
    if (!isOwner && !isGrantee) return json({ error: 'not_found' }, 404);

    repos.revokeGrant(grantId);
    logger.info('grant revoked', { grantId, by: isOwner ? 'owner' : 'grantee' });
    onGrantRevoked?.(grant);
    return new Response(null, { status: 204 });
  }

  // --- machine handoff ---

  /**
   * Prove the caller is a linked machine. Ed25519 because the desktop holds no
   * cookie, and the slot belongs to the machine's user — which is how a second
   * machine under one identity reaches what the first one left.
   */
  async function machineFromSignature(
    req: Request,
    machineId: string,
    message: (issuedAt: number) => Uint8Array,
  ): Promise<{ machine: Machine } | { response: Response }> {
    const issuedAt = Number(req.headers.get(HANDOFF_ISSUED_AT_HEADER));
    const signature = req.headers.get(HANDOFF_SIGNATURE_HEADER);
    const sigBytes = signature ? fromBase64(signature) : null;
    if (!Number.isSafeInteger(issuedAt) || !sigBytes) return { response: json({ error: 'invalid_request' }, 400) };
    // Skew only, so a captured signature is replayable inside the window. That
    // is a considered trade: transport is TLS, the reads it could repeat return
    // ciphertext, and the delete names a bundle id that stops matching.
    if (Math.abs(Date.now() - issuedAt) > LINK_MAX_SKEW_MS) return { response: json({ error: 'stale_request' }, 400) };

    const machine = repos.getMachine(machineId);
    if (!machine) return { response: json({ error: 'not_found' }, 404) };
    if (!(await verifyEd25519(new Uint8Array(machine.ed25519_pubkey), sigBytes, message(issuedAt)))) {
      return { response: json({ error: 'bad_signature' }, 401) };
    }
    return { machine };
  }

  async function handleHandoffPut(req: Request, machineId: string): Promise<Response> {
    const digest = req.headers.get(HANDOFF_DIGEST_HEADER);
    if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return json({ error: 'invalid_request' }, 400);

    const declared = req.headers.get('content-length');
    if (declared && Number(declared) > config.handoffMaxBytes) {
      return json({ error: 'handoff_too_large', maxBytes: config.handoffMaxBytes }, 413);
    }

    // Authenticated before the body is touched: the signature covers the
    // declared digest, so an unsigned caller cannot make the relay buffer
    // megabytes on its way to being refused.
    const auth = await machineFromSignature(req, machineId, (issuedAt) =>
      buildHandoffPutMessage({ machineId, ciphertextSha256Hex: digest, issuedAt }),
    );
    if ('response' in auth) return auth.response;

    // Charged after the signature verifies, so no one can exhaust another
    // machine's budget by naming its id.
    const perMachine = limiter.check(`handoff:machine:${machineId}`, HANDOFF_UPLOAD_PER_MACHINE, RATE_WINDOW_MS);
    if (!perMachine.allowed) {
      logger.warn('rate limited', { bucket: 'handoff:machine' });
      return json({ error: 'rate_limited' }, 429, { 'retry-after': String(perMachine.retryAfter) });
    }

    const body = req.body;
    if (!body) return json({ error: 'invalid_request' }, 400);

    // One user's cap is not the disk's. Checked against what the caller says
    // it will send, and again below against what it actually sent.
    const held = repos.totalHandoffBytes(auth.machine.user_id);
    const tooFull = (size: number) => held + size > config.handoffStoreMaxBytes;
    if (declared && tooFull(Number(declared))) return json({ error: 'store_full' }, 507);

    const id = crypto.randomUUID();
    let written;
    try {
      written = await writeHandoff(config.handoffDir, id, body, config.handoffMaxBytes);
    } catch (err) {
      if (err instanceof HandoffTooLarge) {
        return json({ error: 'handoff_too_large', maxBytes: config.handoffMaxBytes }, 413);
      }
      throw err;
    }

    // Nothing written is the live bundle until every one of these passes.
    if (written.bytes === 0) {
      await discardHandoff(config.handoffDir, id);
      return json({ error: 'invalid_request' }, 400);
    }
    if (!timingSafeEqualHex(written.sha256, digest)) {
      await discardHandoff(config.handoffDir, id);
      return json({ error: 'digest_mismatch' }, 400);
    }
    if (tooFull(written.bytes)) {
      await discardHandoff(config.handoffDir, id);
      return json({ error: 'store_full' }, 507);
    }

    await commitHandoff(config.handoffDir, id);
    // Counted again at insert time: another account's upload may have landed
    // while this one streamed.
    const put = repos.putHandoffBundle({
      id,
      userId: auth.machine.user_id,
      sourceMachineId: machineId,
      byteSize: written.bytes,
      ttlSeconds: config.handoffTtlSeconds,
      storeMaxBytes: config.handoffStoreMaxBytes,
    });
    if (!put) {
      await removeHandoff(config.handoffDir, id);
      logger.warn('handoff refused at insert: store full', { machineId, bytes: written.bytes });
      return json({ error: 'store_full' }, 507);
    }
    const { row, previousId } = put;
    if (previousId) await removeHandoff(config.handoffDir, previousId);
    logger.info('handoff prepared', { machineId, bytes: row.byte_size });
    return json({ handoff: publicHandoff(row, auth.machine.name) });
  }

  async function handleHandoffRead(req: Request, machineId: string, wantsBundle: boolean): Promise<Response> {
    const auth = await machineFromSignature(req, machineId, (issuedAt) =>
      wantsBundle ? buildHandoffGetMessage({ machineId, issuedAt }) : buildHandoffMetaMessage({ machineId, issuedAt }),
    );
    if ('response' in auth) return auth.response;

    const stored = repos.getHandoffBundle(auth.machine.user_id);
    if (!stored) return wantsBundle ? json({ error: 'not_found' }, 404) : json({ handoff: null });

    if (!wantsBundle) {
      const source = repos.getMachine(stored.source_machine_id);
      return json({ handoff: publicHandoff(stored, source?.name ?? null) });
    }

    // Sent from the file rather than read into a buffer, so serving a bundle
    // costs the relay no more than preparing one did.
    const size = await handoffSize(config.handoffDir, stored.id);
    if (size === null) {
      logger.error('handoff row has no file', { id: stored.id });
      return json({ error: 'not_found' }, 404);
    }
    return new Response(Bun.file(bundlePath(config.handoffDir, stored.id)), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        [HANDOFF_ID_HEADER]: stored.id,
      },
    });
  }

  async function handleHandoffDelete(req: Request, machineId: string): Promise<Response> {
    // Constrained to a UUID before it reaches the signed bytes: a value
    // carrying a newline would shift the later fields and let one signature
    // stand for a different request.
    const handoffId = new URL(req.url).searchParams.get('id') ?? '';
    if (!/^[0-9a-f-]{36}$/.test(handoffId)) return json({ error: 'invalid_request' }, 400);

    const auth = await machineFromSignature(req, machineId, (issuedAt) =>
      buildHandoffDeleteMessage({ machineId, handoffId, issuedAt }),
    );
    if ('response' in auth) return auth.response;

    if (!repos.deleteHandoffBundle(auth.machine.user_id, handoffId)) return json({ error: 'not_found' }, 404);
    await removeHandoff(config.handoffDir, handoffId);
    logger.info('handoff cleared after restore', { machineId });
    return new Response(null, { status: 204 });
  }
}

/** `/api/machines/:machineId/shares[/:inviteId]` */
function matchMachineShares(pathname: string): { machineId: string; inviteId: string | null } | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length < 4 || parts[0] !== 'api' || parts[1] !== 'machines' || parts[3] !== 'shares') return null;
  if (parts.length > 5) return null;
  return { machineId: parts[2]!, inviteId: parts[4] ?? null };
}

interface MachineHandoffPath {
  machineId: string;
  bundle: boolean;
}

/** `/api/machines/:machineId/handoff[/bundle]` */
function matchMachineHandoff(pathname: string): MachineHandoffPath | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length < 4 || parts[0] !== 'api' || parts[1] !== 'machines' || parts[3] !== 'handoff') return null;
  if (parts.length > 5) return null;
  if (parts.length === 5 && parts[4] !== 'bundle') return null;
  return { machineId: parts[2]!, bundle: parts.length === 5 };
}

/** `/api/shares/:grantId`, excluding the fixed sub-routes. */
function matchShareGrant(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length !== 3 || parts[0] !== 'api' || parts[1] !== 'shares') return null;
  const id = parts[2]!;
  return id === 'redeem' ? null : id;
}

function publicInvite(i: ShareInvite) {
  return {
    id: i.id,
    expectedGithubLogin: i.expected_github_login,
    role: i.role,
    label: i.label,
    status: i.status,
    attemptCount: i.attempt_count,
    createdAt: i.created_at,
    expiresAt: i.expires_at,
    grantTtlSeconds: i.grant_ttl_seconds,
    // No code, and no hash: neither is useful to a client and the hash is a
    // guessing target.
  };
}

function publicGrant(g: MachineGrant, grantee: User | null) {
  return {
    id: g.id,
    role: g.role,
    status: g.status,
    label: g.label,
    granteeName: grantee?.display_name ?? null,
    granteeLogin: grantee?.github_login ?? null,
    createdAt: g.created_at,
    boundAt: g.bound_at,
    expiresAt: g.expires_at,
    lastUsedAt: g.last_used_at,
  };
}

/** Everything about a waiting handoff except the one thing the relay cannot read. */
function publicHandoff(h: HandoffBundle, sourceMachineName: string | null) {
  return {
    id: h.id,
    sourceMachineId: h.source_machine_id,
    sourceMachineName,
    byteSize: h.byte_size,
    createdAt: h.created_at,
    expiresAt: h.expires_at,
  };
}

function publicUser(user: User) {
  return {
    id: user.id,
    displayName: user.display_name,
    email: user.primary_email,
    avatarUrl: user.avatar_url,
    // Null is a real, reachable state: a row created before we recorded logins
    // has none until the next sign-in backfills it. The client surfaces that
    // rather than hiding it — it is the whole reason an addressed invite can
    // refuse someone who IS the right person (#170).
    githubLogin: user.github_login,
  };
}

function publicMachine(m: Machine) {
  return {
    id: m.id,
    name: m.name,
    ed25519Pub: Buffer.from(m.ed25519_pubkey).toString('base64'),
    x25519Pub: Buffer.from(m.x25519_pubkey).toString('base64'),
    createdAt: m.created_at,
    lastSeenAt: m.last_seen_at,
  };
}

/** Thrown out of `readJson` and answered with a 413 by the router's catch. */
class PayloadTooLarge extends Error {
  override name = 'PayloadTooLarge';
}

/**
 * Read and parse a JSON body, refusing anything past `limit` AS IT ARRIVES.
 * A declared length is not enough on its own: a chunked request declares none,
 * and the server-wide ceiling is set high enough to admit a handoff.
 */
async function readJson(req: Request, limit = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const declared = req.headers.get('content-length');
  if (declared && Number(declared) > limit) throw new PayloadTooLarge();

  const stream = req.body;
  if (!stream) return null;

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) throw new PayloadTooLarge();
      chunks.push(value);
    }
  } finally {
    // Stops the sender rather than draining what is left of an oversized body.
    void reader.cancel().catch(() => {});
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}
