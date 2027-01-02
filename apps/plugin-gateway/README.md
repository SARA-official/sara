# Plugin gateway (`@sara/plugin-gateway`)

The transport/asset gateway for plugin UI (PLAT-302, ADR-013, ADR-016). It is a dedicated,
loopback-only Node process that serves **immutable, hash-bound plugin UI assets** and one **UI session
bootstrap endpoint** on a separate origin (`https://plugins-dev.hosted-sara.example` in dev-preview). Caddy
terminates TLS for that origin and forwards to the gateway on `127.0.0.1:3042`.

What it deliberately is not:

- It never imports or executes plugin backend code, Core, or the plugin runner. `test/boundary.test.ts`
  proves this twice: over the static source import graph and over the esbuild metafile of the
  bundle that actually ships.
- It holds no database, plugin-storage, or cache credential. The configuration schema has no key for
  one — its **single credential** is `PLUGIN_GATEWAY_CORE_TOKEN`, a bearer token that reaches only
  Core's internal resolution endpoints (`/internal/plugin-gateway/v1/*`), never storage or the
  database; `test/config.test.ts` pins it as the only credential-shaped key — and the process
  **refuses to start** when any credential-shaped variable (`DATABASE_*`, `PG*`,
  `POSTGRES*`, `SUPABASE*`, `REDIS*`, `S3_*`, `AWS_*`, `MINIO_*`, `*SERVICE_ROLE*`,
  `PLUGIN_STORAGE*`, `SARA_DB*`, and any name with a `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`,
  `PASSPHRASE`, `CREDENTIAL`, `KEY`, `APIKEY`, `DSN` or `COOKIE` segment — all case-insensitive), or
  any value that embeds a `scheme://user:password@` credential, is present in its environment. The
  gateway's own documented keys (and so the Core token) are exempt. This is a backstop; the primary
  control is PM2's filtered environment (see deployment requirements).
- It decides nothing about authority on its own. Every asset and every session is resolved through
  Core over loopback (`CoreAuthorityClient`), and every byte is re-hashed before it is sent.

### Core endpoints the gateway calls

`POST /internal/plugin-gateway/v1/asset-resolutions` and
`POST /internal/plugin-gateway/v1/ui-session-resolutions`, both over literal loopback, both with
`Authorization: Bearer <PLUGIN_GATEWAY_CORE_TOKEN>` and a JSON body (the UI session token travels in
the body, never in a URL). Core must refuse either call without that exact credential.

## Endpoints

Everything not listed is `404`. No response is ever a `3xx` (the send path throws on one), so there
are no redirects, no `304` and no `206`: conditional and range requests are answered with the full,
verified `200`.

| Path                                | Methods           | Who                   |
| ----------------------------------- | ----------------- | --------------------- |
| `/sha256/<64 lowercase hex>/<path>` | `GET`, `HEAD`     | public, via Caddy     |
| `/v1/ui-sessions/bootstrap`         | `POST`, `OPTIONS` | product origins, CORS |
| `/healthz`, `/readyz`, `/metrics`   | `GET`             | direct loopback only  |

### Content-addressed assets

`/sha256/<bundle hash>/<asset path>` is the `asset_url` shape `UiSessionSchema` in
`@sara/plugin-contracts` already requires (tokenless, no query, no fragment). The bundle hash is the
publication's bundle hash; `<asset path>` is a file of that bundle. A request is served only when all
of these hold, otherwise it fails closed:

1. The target is plain printable ASCII with no `%`, `\`, `?`, `#`, `;`, no `.`/`..`/empty segment, no
   leading-dot segment, at most 16 segments and 1024 characters. Nothing is ever decoded, so encoded
   slashes, backslashes, dots, NUL and double encodings cannot turn into anything later (`400`/`414`).
2. The extension is on the gateway's own content-type allowlist (`html js mjs css json svg png jpg
jpeg webp woff2`); anything else is `404` without consulting Core.
3. No request body, no `Authorization` header (`400`). Inbound cookies are ignored; none is ever set.
4. Core resolves the pair to an **active** publication (`deny` ⇒ `404`, unreachable/malformed ⇒ `503`).
5. URL hash = publication bundle hash = registered release bundle hash, the described asset path is
   the requested one, and the declared size fits the limit (else `502`).
6. The bytes read from the content-addressed store hash to the manifest's file hash and have the
   declared length (else `502`).

A verified response carries `Cache-Control: public, max-age=31536000, immutable`,
`ETag: "sha256-<file hash>"` and `Repr-Digest: sha-256=:<base64>:`. Every other response is
`no-store`.

**Opaque-origin CORS.** The host frames plugin UI with `sandbox="allow-scripts"` and without the
same-origin capability, so the document has an opaque origin and its module script requests arrive
with `Origin: null`. Only content-addressed asset `GET`/`HEAD` answer `Access-Control-Allow-Origin:
null` (with `Vary: Origin`); no real origin is granted CORS on assets, and
`Access-Control-Allow-Credentials` is never sent anywhere.

### UI session bootstrap

`POST /v1/ui-sessions/bootstrap` with `Origin: <product origin>`, `Authorization: Bearer <UI session
token>`, `Content-Type: application/json` and the body `{"bundle_sha256":"<hex>"}` (max
`PLUGIN_GATEWAY_MAX_BODY_BYTES`). The host calls it before mounting the iframe; it lets the gateway
confirm the full ADR-016 chain for the session: Core resolves the token to a `UiSession` (validated
with `UiSessionSchema`) and its publication, and the gateway requires not revoked, `issued_at ≤ now <
expires_at` and `< max_expires_at`, `gateway_origin` = this gateway, `product_origin` = the request's
`Origin`, the session `asset_url` hash = requested hash = publication hash = release hash, and equal
installation, release and release epoch. The response is the non-secret binding
(`session_id, installation_id, publication_id, immutable_release_id, release_epoch, bundle_sha256,
asset_url, expires_at`), `no-store`, CORS for exactly the request's product origin.

Refusals carry no reason: `401` for an absent or malformed bearer credential, `403` for everything
Core denies or the chain refuses (unknown, expired and revoked look identical), `503` when Core is
unavailable. `Origin: null` is never accepted here. The token is never logged.

## Design decisions (the more restrictive option each time)

- **Assets carry no session.** The contract makes asset URLs tokenless, cookies are refused, and an
  opaque-origin module load cannot carry a header — so an asset `GET` is authorized by Core's
  _publication_ authority, and the per-session equality chain is enforced at the bootstrap endpoint
  and the host handshake. Core resolves an asset only for a bundle hash that a live, verified UI
  session has bootstrapped (the entry expires with that session) and re-reads the installation's
  publication against the database on every request. This is the owner-accepted MVP clarification
  of ADR-016 (`decision:PLG:plugin-assets-bindung-an-die-sitzung-im--2c222dbf`, option
  `mvp-clarify`, recorded in `docs/specs/plugin-system-architecture-decisions.md`). Consequence:
  whoever knows a bundle hash that a live session has bootstrapped can fetch that bundle's UI code
  (never data). See residual risks.
- **Operations endpoints** answer only when the TCP peer is loopback **and** no forwarding header
  (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`) is present. Caddy always adds
  `X-Forwarded-For`, so even a misrouted public request is refused (`404`), independently of Caddy.
- **Host check.** Asset and session requests must carry `Host: <public origin host>` (`421`
  otherwise): a DNS-rebinding page cannot reach the loopback port under another name.
- **Rate-limit client key.** Behind Caddy the peer is loopback, and the key is the _rightmost_
  `X-Forwarded-For` entry (the address Caddy observed; a malformed one is `400`). A non-loopback
  peer's forwarding headers are never read. Without the header the key is the loopback peer itself.
  IPv4 is keyed per address, IPv6 per `/64` (one subscriber routinely holds a whole `/64`; per-address
  keys would hand out unlimited fresh buckets), IPv4-mapped IPv6 as the IPv4 address; a zone index
  or any non-literal is `400`. Buckets are in memory, per process, bounded to 10 000 keys.
- **Slow readers.** Every response must be handed to the kernel within 120 s or its connection is
  destroyed, and the asset bytes held by unfinished responses are capped at 256 MiB in total and at
  `max(PLUGIN_GATEWAY_MAX_ASSET_BYTES, 32 MiB)` per rate-limit client key (`503` +
  `Retry-After: 1` beyond). A client that requests a large asset and never reads cannot pin
  memory without bound. `headersTimeout` (10 s) and `requestTimeout` (15 s) are swept every second.
- **CSP.** Assets: `default-src 'none'`, scripts/styles/images/fonts only from the gateway origin (no
  inline, no eval), `connect-src 'none'` (the MessagePort is the only channel), `frame-ancestors`
  exactly the product origins, `sandbox allow-scripts`. Every other response: `default-src 'none';
frame-ancestors 'none'; sandbox`. Plugin UI therefore needs external scripts and styles only.
- **CORP** is `cross-origin` on assets (an opaque document's image/font requests carry origin
  `null`, which `same-site` would block) and `same-origin` everywhere else.
- **Core over literal loopback only** (`127.0.0.1` or `[::1]`, plain http, explicit port) —
  `localhost` goes through the resolver and is refused.
- **No 3xx, no 304, no 206, no CONNECT, no Upgrade.** An unsupported `Expect` is answered `417` by
  the gateway (with its security headers), not by Node.

## Environment contract

Unknown `PLUGIN_GATEWAY_*` keys and every invalid value refuse startup with exit code `78`; the
message names keys, never values.

| Key                                    | Required | Default | Rule                                                         |
| -------------------------------------- | -------- | ------- | ------------------------------------------------------------ |
| `PLUGIN_GATEWAY_LISTEN_HOST`           | yes      |         | literally `127.0.0.1` or `::1`                               |
| `PLUGIN_GATEWAY_LISTEN_PORT`           | yes      |         | `0`–`65535` (`3042` in dev-preview; `0` = ephemeral, tests)  |
| `PLUGIN_GATEWAY_PUBLIC_ORIGIN`         | yes      |         | exact `https://` origin, no path/credentials                 |
| `PLUGIN_GATEWAY_PRODUCT_ORIGINS`       | yes      |         | 1–8 comma-separated `https://` origins, never the gateway's  |
| `PLUGIN_GATEWAY_CORE_BASE_URL`         | yes      |         | `http://127.0.0.1:<port>` or `http://[::1]:<port>`           |
| `PLUGIN_GATEWAY_CORE_TOKEN`            | yes      |         | ≥ 43 base64url characters (≥ 32 bytes); secret, never logged |
| `PLUGIN_GATEWAY_ASSET_ROOT`            | yes      |         | absolute path of the read-only content-addressed store       |
| `PLUGIN_GATEWAY_CORE_TIMEOUT_MS`       | no       | `2000`  | 100–10000                                                    |
| `PLUGIN_GATEWAY_MAX_ASSET_BYTES`       | no       | 8 MiB   | 1–64 MiB                                                     |
| `PLUGIN_GATEWAY_MAX_BODY_BYTES`        | no       | `1024`  | 128–16384 (session bootstrap body)                           |
| `PLUGIN_GATEWAY_MAX_HEADER_BYTES`      | no       | `8192`  | 1024–16384 (`431` beyond)                                    |
| `PLUGIN_GATEWAY_MAX_HEADER_COUNT`      | no       | `48`    | 8–100 (`431` beyond)                                         |
| `PLUGIN_GATEWAY_RATE_LIMIT_BURST`      | no       | `120`   | 1–10000 tokens per client key                                |
| `PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND` | no       | `30`    | 1–10000 refill per second (`429` + `Retry-After`)            |
| `PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS`      | no       | `10000` | 100–10000                                                    |

**Rotating `PLUGIN_GATEWAY_CORE_TOKEN`.** Generate a new value of at least 32 random bytes encoded as
base64url, set it in both the gateway's and Core's environment, then restart both. Between the two
restarts the tokens disagree: Core answers the gateway's calls `404`, so the gateway refuses (assets
`404`, bootstraps `403`); expect that short window. It fails closed and exposes nothing. The value never appears in logs, metrics, refusal messages or responses.

Asset store layout: `<ASSET_ROOT>/<first two hex>/<64-hex file sha256>`, one blob per file content
hash, written by the publisher (not by the gateway, which only reads, with `O_NOFOLLOW`). The
publisher side is not part of this slice.

## Build, run, test

```bash
pnpm --filter @sara/plugin-gateway build      # esbuild bundle -> dist/main.cjs (+ dist/meta.json)
pnpm --filter @sara/plugin-gateway start      # node dist/main.cjs, config from the environment
pnpm --filter @sara/plugin-gateway test       # vitest run
pnpm --filter @sara/plugin-gateway typecheck
```

The bundle is self-contained CommonJS for plain Node 22: `@sara/plugin-contracts` is TypeScript
source and is therefore bundled (with `zod`/`ajv`), never resolved at runtime.

## Health, drain, rollback

- `/healthz` — liveness, `200 {"status":"ok"}` while the process runs.
- `/readyz` — `200` when not draining and the asset root is a readable directory, else `503`.
- `/metrics` — Prometheus text: requests by route/status, authority denials/unavailability, hash
  invariant violations by stage, rate limiting, in-flight byte budget exhaustion, response deadline
  expiries, in-flight requests, draining.
- `SIGTERM`/`SIGINT` — stop accepting (listener closed, idle keep-alive connections closed, in-flight
  responses get `Connection: close`), wait for in-flight requests up to
  `PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS` (≤ 10 s), then exit `0`; if the deadline forces connections
  closed, exit `1`. PM2 `kill_timeout` must be `15000`.
- Rollback: the gateway is stateless. Roll back by pointing the PM2 service at the previous release
  directory's `dist/main.cjs` and restarting; asset content is immutable and publication rollback is
  a Core pointer switch, which the gateway observes on the next request.

## Operating values (dev-preview, bound)

Owner decision `decision:PLG:plugin-gateway-betriebswerte-zu-deiner-a-a01c5423`, option
`bind-values` (form: ADR-013, #1195). dev-preview only; App stays reserved and carries none of this.

| Value          | Bound to                                                                          |
| -------------- | --------------------------------------------------------------------------------- |
| Public origin  | `https://plugins-dev.hosted-sara.example` (own subdomain behind Caddy)                    |
| Listen address | `127.0.0.1:3042` (loopback only)                                                  |
| PM2 process    | `sara-plugin-gateway-dev-preview` — `deploy/pm2.dev-preview.config.cjs`           |
| Build          | dev CD builds `dist/main.cjs` into the immutable dev-preview release directory    |
| Core           | `http://127.0.0.1:3041` (dev-preview Core), bearer `PLUGIN_GATEWAY_CORE_TOKEN`    |
| Credentials    | none for the database or storage; the gateway refuses secret-shaped env keys      |
| Caddy          | strips cookies both ways; `/healthz`, `/readyz`, `/metrics` never reachable       |
| Rollback       | previous release, Core publication pointer, or the Caddy emergency switch (`503`) |

The Caddy block is a proposal for the maintainer:
`docs/progress/plugin-system/plugin-gateway-caddy-proposal-2026-09-28.md`.

## Deployment requirements (owned by the maintainer)

**PM2** (`sara-plugin-gateway-dev-preview`, existing PM2 UID): `script` = `<release>/apps/plugin-gateway/dist/main.cjs`,
`kill_timeout: 15000`, the environment above (including `PLUGIN_GATEWAY_CORE_TOKEN`, equal to the
value Core is configured with), and **`filter_env: true`** (or an equivalent explicit
environment) so that no inherited `DATABASE_URL`/`SUPABASE_*`/… reaches the process — the gateway
refuses to start otherwise, by design.

**Caddy** (`plugins-dev.hosted-sara.example`):

- `reverse_proxy 127.0.0.1:3042` for exactly `/sha256/*` and `/v1/ui-sessions/bootstrap`; respond
  `404` for everything else, in particular `/healthz`, `/readyz`, `/metrics`.
- Strip cookies in both directions: `Cookie` from requests, `Set-Cookie` from responses.
- Do not configure `trusted_proxies` for this site, so Caddy overwrites any client-supplied
  `X-Forwarded-For` with the address it observed; pass the original `Host` (Caddy's default).
- Add no redirect, no `encode`/compression that changes bytes without the gateway, no caching layer
  that ignores `Vary: Origin`, and no header that weakens the gateway's CSP/CORS/CORP headers (do not
  add a site-wide CSP or `Access-Control-*` header over them). HSTS may be added by Caddy.
- Keep the request body limit at or below the gateway's.

## Known limitations

- Core's asset authority is per-process until the later `SECURITY DEFINER` lookup migration lands.
  That migration must land before any multi-instance deployment of Core or the gateway.
- Asset-to-bundle membership is taken from Core: the gateway checks each file's bytes against the
  hash and length Core returns, not against the bundle-signed manifest itself. A gateway-local
  membership check (hash the manifest blob, verify the file entry) follows once the publisher's store
  layout is defined (decided 2026-09-25).
- Per-request session binding of asset `GET`s (ADR-016's literal invariant) is not possible with
  tokenless asset URLs. The owner accepted the MVP clarification on 2026-09-28 (option
  `mvp-clarify`): session binding at bootstrap and at the transport endpoints, assets only for
  hashes a live session bootstrapped, re-checked against the database per request. The ADR-016
  acceptance criterion is claimed in that clarified form only.

## Residual risks (for SEC-701)

- Asset `GET`s are authorized per publication, not per session (see design decisions): the UI code
  of any **currently active** publication whose hash a live session has bootstrapped is fetchable by
  anyone who knows that bundle hash. Stale, revoked, unpublished and never-bootstrapped hashes are
  refused. Private plugin UI code would need a different transport.
- The Core endpoints are protected by `PLUGIN_GATEWAY_CORE_TOKEN` (the maintainer decision,
  2026-09-25), not only by being loopback-internal. Core serves public traffic through the same
  loopback proxy, so Caddy must still never route `/internal/plugin-gateway/*`, and Core should keep
  refusing that prefix when a forwarding header is present, as defence in depth.
- Rate limiting is per process and in memory; it resets on restart and does not coordinate across
  instances.
- The per-request `Host` check protects against DNS rebinding only for the asset/session routes;
  operations endpoints rely on the loopback-peer and no-forwarding-header rule.
