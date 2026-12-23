# Bodhilander Relay

Multi-tenant cloud relay for Bodhilander remote hosting. Lets a signed-in user
reach their desktop Bodhilander from a browser or phone when they're **off-LAN**,
without standing up their own tunnel.

The service is live and feature-complete for its current scope: GitHub OAuth
sign-in (with an optional org gate), machine linking, the end-to-end-encrypted
relay tunnel, session sharing, rate limiting, and a mobile-first web client.
See [What's implemented](#whats-implemented).

## Runtime

- **[Bun](https://bun.sh) ≥ 1.1.** The relay runs TypeScript directly (no build
  step) and uses Bun's built-in SQLite (`bun:sqlite`) and HTTP/WebSocket server
  (`Bun.serve`). There are **no native modules to compile.**

## Develop

```bash
bun install
cp .env.example .env      # optional; sensible dev defaults apply without it
bun run dev               # watch mode on http://localhost:8080
bun test                  # unit tests
bun run typecheck         # tsc --noEmit
```

Quick check once it's running:

```bash
curl -s localhost:8080/health   # {"ok":true,"version":"...","commit":null,"uptime":...}
```

## Deploy (Docker)

Docker is the supported deployment path. The image is a single-stage `oven/bun`
build — no toolchain, no compile step.

Run from `relay/`, where the compose file lives:

```bash
COMMIT=$(git rev-parse --short HEAD)
if [ -n "$(git status --porcelain .)" ]; then COMMIT="$COMMIT-dirty"; fi
RELAY_COMMIT=$COMMIT docker compose up --build -d
docker compose logs -f relay          # relay on http://localhost:${PORT:-8080}
```

The container runs with `NODE_ENV=production`, so **`SESSION_SECRET` is
required** — the server refuses to start without it. Put it in `.env` next to
`docker-compose.yml`:

```bash
echo "SESSION_SECRET=$(openssl rand -hex 32)" >> .env
```

SQLite lives on the `relay-data` named volume at `/data/relay.db`.

### TLS

TLS is **not** handled by this stack. Terminate TLS at whatever already fronts
the host — a cloud load balancer, an existing nginx, Caddy, Cloudflare, etc. —
and proxy to the container's published port. When behind such a proxy set
`TRUST_PROXY=true` so `X-Forwarded-*` headers are honored — but only once the
published port is unreachable except through that proxy, since `TRUST_PROXY`
makes the rate limiter believe a header any direct caller can set.
If you set `TRUSTED_PROXY_CIDRS`, a proxy that reaches the port from public addresses (Cloudflare, some cloud load balancers) must have those ranges in it, or every caller behind it shares the proxy's rate-limit bucket. IPv6 ranges cannot be listed, so such a proxy has to connect over IPv4.

## Production deployment (reference: Caddy + Docker)

The live relay runs on a VM behind **Caddy** (which handles TLS via Let's
Encrypt, WebSocket upgrades, and `X-Forwarded-*` automatically). Recorded here
so it's reproducible. Substitute your own host/domain.

**1. DNS** — point the subdomain at the VM (`A` record → VM IP).

**2. Env** — `/home/bodhilabs/bodhi-relay/.env` (production; `NODE_ENV=production`
is baked into the image):

```ini
PUBLIC_URL=https://relay.example.com
TRUST_PROXY=true
# Caddy as the container sees it: Docker's bridge gateway. Keep comments off this
# line, `docker run --env-file` would read them as part of the value.
TRUSTED_PROXY_CIDRS=127.0.0.1,172.16.0.0/12
SESSION_SECRET=<openssl rand -hex 32>
GITHUB_CLIENT_ID=<oauth app client id>
GITHUB_CLIENT_SECRET=<oauth app client secret>
ALLOWED_GITHUB_ORG=Your-Org        # optional: gate sign-in to org members
```

The GitHub OAuth app's callback URL must be `${PUBLIC_URL}/auth/github/callback`.

**3. Build & run** — the compose file uses Compose v2 `env_file` syntax; if the
host only has Compose v1, use plain `docker`:

```bash
docker build --build-arg RELAY_COMMIT=<sha> -t bodhi-relay:latest .
docker run -d --name bodhi-relay --restart unless-stopped \
  -p 127.0.0.1:47393:8080 \
  -v bodhi-relay-data:/data \
  --env-file /home/bodhilabs/bodhi-relay/.env \
  bodhi-relay:latest
```

`RELAY_COMMIT` is what `/health` reports back (see [Identifying a
deployment](#identifying-a-deployment)). The host directory is an rsync target
rather than a checkout, so the value has to come from the machine you deploy
from — nothing on the host can derive it.

Bind to `127.0.0.1` rather than a routable address, so only the local Caddy
reaches the plain-HTTP relay. That is what makes `TRUST_PROXY=true` safe: with
it on, the rate limiter buckets callers by the **rightmost** `X-Forwarded-For`
entry, trusting that exactly one proxy — Caddy — sits in front. Publish the port
somewhere callers can reach directly and they write that entry themselves,
minting a fresh bucket per request and evading every limit, including the ones
guarding link codes.

Set `TRUSTED_PROXY_CIDRS` (comma-separated IPs or IPv4 CIDRs of the proxy as the relay sees it, e.g. `127.0.0.1,172.16.0.0/12` for Docker's bridge) as a second line of defence: `X-Forwarded-For` is then honoured only from those socket peers, and a direct caller whose own address reaches the relay is bucketed by that address. It narrows the bypass rather than closing it: other containers and hosts inside the listed ranges, and callers docker-proxy relays (IPv6 ones, for example), still arrive from a listed address and can still write the header. Binding to `127.0.0.1` is the real fix. A wrong list buckets every caller together; the relay then logs `ignoring X-Forwarded-For from a peer not in TRUSTED_PROXY_CIDRS` with the peer's address, once per peer (the first 100, then one line saying further peers will not be reported), so make one rate-limited request through the proxy after setting it, such as a `POST /link/claim`, and check that neither line appears. Each entry must be an IP address or an IPv4 CIDR (`a.b.c.d/n`); anything else, including a trailing `/`, stops startup. IPv6 peers are matched by exact address only, so list a bridge's IPv6 gateway as itself. The list has no effect while `TRUST_PROXY` is off, and the relay warns at startup if you set it that way.

**The live hosts do not currently honour that.** `docker inspect` during the
last deploy reported the publish as `0.0.0.0:47393`. Whether anything off-host
can actually reach it is unconfirmed — a direct probe timed out rather than
being refused, which is what a firewall in front of a wide binding also looks
like. Issue #313 tracks establishing the real binding and moving it; it needs
SSH and is a deliberate host change, not something to fold into a deploy. Read
the paragraph above as the binding this recipe requires, not as a description of
what is running.

**4. Caddy** — add a site block and reload (`systemctl reload caddy`):

```caddyfile
relay.example.com {
	reverse_proxy 127.0.0.1:47393
}
```

**Updating** — `--env-file` and the image are read at `docker run` time, so
after changing code or `.env` you must **rebuild and recreate** (a plain
`docker restart` does NOT pick up `.env` changes).

Run this from the repo root — `$COMMIT` is read from your checkout, and the
double quotes around the `ssh` argument are what expand it locally rather than
on the host. `rsync` ships the working tree rather than the commit, so the
`-dirty` suffix is what keeps the stamp from naming code that is not the code
being deployed:

```bash
COMMIT=$(git rev-parse --short HEAD)
if [ -n "$(git status --porcelain relay)" ]; then COMMIT="$COMMIT-dirty"; fi
rsync -az --delete --exclude node_modules --exclude data --exclude .env \
  relay/ host:/home/bodhilabs/bodhi-relay/
ssh host "cd /home/bodhilabs/bodhi-relay \
  && docker build --build-arg RELAY_COMMIT=$COMMIT -t bodhi-relay:latest . \
  && docker rm -f bodhi-relay \
  && docker run -d --name bodhi-relay --restart unless-stopped \
       -p 127.0.0.1:47393:8080 -v bodhi-relay-data:/data \
       --env-file /home/bodhilabs/bodhi-relay/.env bodhi-relay:latest"
```

The SQLite DB lives on the `bodhi-relay-data` volume, so linked machines survive
rebuilds.

### Identifying a deployment

`/health` reports the build, so confirming what is live is one request:

```bash
curl -s https://relay.example.com/health
# {"ok":true,"version":"0.1.0","commit":"7d5cb5d","uptime":628551.3}
```

`version` is the `package.json` version and moves rarely, so it cannot tell two
builds apart; `commit` is the answer. It is `null` on an image built without
`RELAY_COMMIT`, and **absent entirely** on one built before `/health` carried
it — which is itself a useful thing to see. A `-dirty` suffix means the tree
that was shipped had uncommitted changes, so the sha names the commit that
tree was based on rather than what is running.

The same value is on the `relay listening` line at startup, which is where to
look when the container is restart-looping after startup and there is nothing
to `curl`. A container failing in `loadConfig` never reaches this line — that
case reports itself as a `ConfigError` on the first lines of the log instead.

```bash
docker logs bodhi-relay | grep 'relay listening'
```

A production image built without `RELAY_COMMIT` says so in a startup warning,
rather than waiting to answer `null` on the day someone asks.

## Configuration

All configuration is environment-driven; see [`.env.example`](./.env.example)
for the annotated list. Invalid values fail fast at startup; insecure dev
defaults emit a warning instead.

## What's implemented

**Auth & linking**
- GitHub OAuth sign-in (`/auth/github/login` → `/auth/github/callback`), cookie
  sessions, `POST /auth/logout`. `ALLOWED_GITHUB_ORG` optionally gates sign-in
  to org members.
- Machine linking: the desktop agent registers over `POST /link` with an
  Ed25519 signature and gets a short link code; the signed-in user claims it
  via `POST /link/claim` (or from the web client).

**The tunnel**
- `/ws` (agents) and `/ws/client` (browsers). Agents authenticate by signing a
  server nonce with their machine key; browser clients authenticate with the
  session cookie at upgrade time.
- The relay is a **blind router**: client↔agent frames carry an opaque payload
  the relay forwards without reading. Terminal traffic is end-to-end encrypted
  between the browser and the desktop (X25519 ECDH → HKDF-SHA256 →
  AES-256-GCM, fresh ephemeral keys per channel, an Ed25519 handshake proof
  against MITM, and a fingerprint shown in the web client for verification).

**Session sharing**
- Owners mint single-use invites, signed by the machine key (a stolen relay
  session cannot mint invites). Invites can be addressed to a specific GitHub
  login — enforced at redemption — or left open.
- Grants are session-scoped (the relay never learns session ids) and either
  time-boxed or valid until revoked — restarting the shared session also ends
  the share. The protocol defines `viewer` and
  `operator` roles, but only watch-only (`viewer`) grants are offered today.
  Every join still requires the owner's explicit approval on the desktop.
- Access certificates are Ed25519-signed by the machine and bound to the relay
  origin, so a certificate minted against one relay is useless on another.

**Web client** (`web/`)
- A dependency-light TypeScript SPA ("Bodhilander Remote") served by the relay:
  GitHub sign-in, machine list, session list with live state, a full xterm
  terminal, session/group creation, invite redemption at `/i/:code`, and a
  watch-only mode for guests. Mobile-first: the phone's screen size drives the
  PTY dimensions.

**Operational**
- Fixed-window rate limiting per IP (and per machine key for `/link`),
  `/health`, structured logging, SQLite schema + migrations, and a periodic
  reaper for expired sessions, link codes, invites, and grants.

**Not implemented:** web push from the relay. (Push notifications exist only on
the desktop app's LAN path.)

Design history lives in
[`docs/designs/remote-hosting-relay.md`](../docs/designs/remote-hosting-relay.md)
and [`docs/designs/session-sharing.md`](../docs/designs/session-sharing.md).
