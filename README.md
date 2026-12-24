# mcp-server-splitmygear

The official MCP (Model Context Protocol) server for [Splitt](https://go-splitt.com), the outdoor gear rental marketplace. It lets AI assistants (ChatGPT, Claude, Cursor, Windsurf, custom agents) act for Splitt **renters** and **vendors**: search and book gear and experiences, manage bookings, message the other party, list and price gear, run a vendor's calendar and see payouts. Everything a person can do in the Splitt web app that makes sense for an agent, with the same permissions.

- **230 tools**, filtered by who is signed in and what they granted (see [docs/mcp-tools.md](docs/mcp-tools.md))
- **Sign in with your Splitt account** from any OAuth-capable MCP client (OAuth 2.1 + PKCE; email one-time-code 2FA; Continue with Google / Apple)
- **Scoped access**: clients may request a subset of 12 scopes (`read profile bookings favorites messaging reviews listings vendor_bookings experiences finance claims files`); the sign-in page shows exactly what the app will be able to do, and tools outside the granted scopes are neither listed nor callable
- **Thin, stateless client of the Splitt backend REST API**: no database or payment credentials live here ([ADR 0001](docs/adr/0001-mcp-is-a-backend-rest-client.md), [ADR 0002](docs/adr/0002-oauth-login-for-mcp-clients.md))

Production endpoint: `https://mcp.go-splitt.com/mcp`

---

## Connect

### As a Splitt user (renter or vendor)

Add the server URL to any MCP client that supports OAuth (ChatGPT developer mode, Claude.ai and Claude Desktop connectors, Cursor, Windsurf, the MCP Inspector). The client discovers the sign-in flow automatically, opens the hosted Splitt sign-in page, and from then on every tool acts as you.

```json
{
  "mcpServers": {
    "splitt": { "url": "https://mcp.go-splitt.com/mcp" }
  }
}
```

Enter the URL exactly as above (`https://mcp.go-splitt.com/mcp`, no trailing slash): Claude compares it with the `resource` this server advertises.

- **Claude** (claude.ai, Desktop, mobile): **Customize → Connectors → + → Add custom connector**, paste the URL, **Add**, then **Connect** on the connector and sign in. Team and Enterprise owners add it under **Organization settings → Connectors → Add → Custom → Web**; members then **Connect** it themselves. Leave the OAuth client ID and secret under Advanced settings empty: Claude registers itself.
- **Claude Code**: `claude mcp add --transport http splitt https://mcp.go-splitt.com/mcp`, then run `/mcp` and choose Authenticate.
- **ChatGPT** (Plus, Pro, Business, Enterprise, Edu, on the web): turn on **Settings → Security and login → Developer mode**, open **Plugins**, press **+** to create an app for a remote MCP server, paste the URL and choose **OAuth**. ChatGPT asks you to confirm every tool that is not read-only.

What the sign-in page does: your email and password go straight to Splitt's own login API (this server never stores them); if two-step verification is on, you enter the emailed code; the client receives short-lived tokens that wrap your Splitt session. Signed up with Google or Apple? Use the Continue with Google / Continue with Apple buttons (shown when Splitt has that provider configured): the round trip runs through Splitt's own provider login and ends back here, which then issues the client its code exactly as after a password sign-in. Two-step verification applies to social sign-in too.

### As an operator (server-to-server, public tools only)

```json
{
  "mcpServers": {
    "splitt": {
      "url": "https://mcp.go-splitt.com/mcp",
      "headers": { "x-api-key": "your-operator-key" }
    }
  }
}
```

The operator key unlocks the public tools (search, details, availability, calendar, quotes, reviews, market pricing, experiences). It cannot act as a user.

Or over plain HTTP:

```bash
curl -X POST https://mcp.go-splitt.com/mcp \
  -H "Content-Type: application/json" \
  -H "x-api-key: $MCP_API_KEY" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "search_listings",
      "arguments": { "query": "tent for a family camping trip this weekend" }
    }
  }'
```

### With an existing Splitt session token

A first-party integration that already holds a backend JWT (from `POST /api/v1/users/login`) may send it as `Authorization: Bearer <jwt>`. The token is VERIFIED before it authenticates, never decoded and trusted (SPLIT-1438): the server asks the backend who the caller is (`GET /users/profile`, the same authority every tool forwards to, cached for 60s). It fails closed: a forged, expired or unverifiable JWT, or one with no expiry, is rejected. Do not set `MCP_BACKEND_JWT_SECRET` to skip that call: it is the key the backend signs tokens with (see Environment variables).

### Claude Desktop Extension

Install `manifest.json` through the Extension Manager. Leave the API key empty to sign in as a user, or fill it in for operator access.

---

## What you can do

The tool list a client receives already reflects the signed-in account and the granted scopes, so the model is never offered tools it cannot use.

| Who | Tools | Highlights |
|---|---|---|
| Anyone (operator key or user) | 24 | search, listing details, availability calendar, price quotes, reviews, market pricing, experiences and services, public routes, destinations, categories, trip planning |
| Signed-in user | +89 | profile and security settings, notifications, bookings (list, cancellation refund preview and a web link to cancel, a web link to answer reschedule proposals, protection plan), pickup/return photos and inspection checklists, reviews, favorites, saved searches and trips, conversations and messages, experience and service bookings, waivers, disputes, damage-claim responses, incidental charges, evidence uploads, trust score, vendor onboarding, AI drafting helpers |
| Renter | +2 | `create_booking` (server-priced draft plus a Stripe Checkout `paymentUrl`), `get_payment_link` |
| Vendor seat (`vendor`, `vendor_owner`, `vendor_manager`, `vendor_staff`) | +98 | listings (create, update, publish, duplicate, delete, AI draft, performance), blackout dates, seasonal rate rules and dynamic pricing, fleet units, calendar feeds and iCal, routes and GPX import, insurance and waivers, message templates, incoming bookings, overdue / return status, reschedule proposals, private notes, damage claims and incidental charges, review responses, dashboard, experiences hosting, services, promotions, auto-approve, report subscriptions, tax summary |
| Vendor owner | +6 | `get_vendor_earnings`, `get_vendor_payouts`, `get_payout_details`, `get_stripe_connect_status`, `start_stripe_connect_onboarding`, `request_payout` (the backend grants the payouts permission to the owner seat only) |

Full reference with every argument: [docs/mcp-tools.md](docs/mcp-tools.md) (generated from the code by `npm run gen:docs`).

Payments never happen inside the MCP: booking tools return a Stripe-hosted `paymentUrl` for the person to open. Money, availability, pricing, ownership and permissions are all decided by the Splitt backend on every call.

---

## Security model

- **Deny by default.** No credential, no service. A 401 carries `WWW-Authenticate` with the RFC 9728 resource-metadata URL so OAuth clients can start sign-in. Raw backend JWTs are verified before they authenticate — in-process against `MCP_BACKEND_JWT_SECRET` when it is set, otherwise against the backend itself (`GET /users/profile`, identity taken from the backend's answer, never from the client's claims); an unverifiable bearer is rejected, never decoded and trusted (SPLIT-1438). OAuth tokens prove their own provenance: the backend JWT inside a sealed envelope is the one this server received from the backend, so it is only decoded, and nothing in the request middleware ever decodes without verifying. `GET`/`DELETE` on the MCP endpoint (`/mcp` and `/api/mcp` both always answer; see `MCP_RESOURCE_PATH` below) answer 405 (stateless transport).
- **The backend is the authority.** Every user-scoped call forwards the user's own Splitt JWT; the backend re-validates it and enforces role, ownership and lifecycle rules. This server never accepts a caller-supplied user id.
- **Scopes.** Every tool belongs to one OAuth scope (see the Scopes table in docs/mcp-tools.md). Clients request scopes with the standard space-separated `scope` parameter on `/oauth/authorize`; a client that sends none is granted all scopes and the consent page says so in plain words. The `scope` member of the token response echoes the grant. A `refresh_token` request may pass `scope` to narrow the grant (never widen it), and the narrowed set persists in the new refresh token. The operator API key has `read` only; a verified raw backend JWT has every scope. A public `read` tool whose backend answer differs for the owner (`get_listing_details`, `list_listing_routes`, `get_experience_details`) forwards the user's token only when the connection also holds the resource scope (`listings` / `experiences`); on a `read`-only grant it calls the backend anonymously and gets the public shape, like the operator key (SPLIT-1887). Scopes never override the backend role model: granting `listings` to a renter account unlocks nothing, and the backend re-checks every forwarded call.
- **Stateless OAuth.** Authorization codes, access tokens, refresh tokens, registered client ids and in-flight sign-in requests are AES-256-GCM envelopes sealed with `MCP_OAUTH_SIGNING_KEY` (purpose-bound keys, so a code can never be replayed as a token). PKCE S256 is mandatory; only `https` or loopback redirect URIs register; codes live 2 minutes and are single-use. Every redirect back to the app, success or error, carries `iss` (RFC 9207), and the metadata says so. Loopback redirects match on any port (RFC 8252 §7.3), which Claude Code needs: it registers `http://localhost/callback` and returns on a new port every session; https redirects match exactly. `resource` (RFC 8707) may name the MCP endpoint or this origin, with or without a trailing slash; any other resource is `invalid_target`.
- **Refresh without surprise disconnects.** Refreshing rotates the Splitt session, so a refresh cannot simply be retried. For 60 seconds after a rotation, the same refresh token presented again by the same app (a retry after a dropped response, or two requests that refreshed at once) gets the same new tokens instead of `invalid_grant`. Concurrent repeats on one instance wait for the rotation in progress; across instances the answer is kept in the shared store as ciphertext that only the presented refresh token (together with this server's secret) can decrypt. A failed refresh is never kept.
- **Revocation is immediate.** `POST /oauth/revoke` accepts the refresh token or the access token (RFC 7009) and revokes the whole connection: its grant id is recorded for one access-token lifetime and the MCP endpoint rejects every access token of that connection from then on, including ones issued before a refresh. A refresh token is also logged out at Splitt; a grant revoked by its access token cannot be refreshed while the record lives. The record is kept in the shared store (one read per OAuth request) and in the instance's own memory. Like the other store-backed checks it fails open: with the store unreachable, or with no store configured, another instance does not see the record and the access token works there until it expires (at most the access-token lifetime, about 15 minutes), as before SPLIT-1889.
- **Your password is never stored.** The hosted sign-in page relays it once to Splitt's login API, together with your real IP via the backend's trusted relay header (`MCP_BFF_RELAY_KEY`) so Splitt's brute-force throttling keys on you, not on this server. The form only accepts same-origin submissions (a hostile page cannot drive it with its visitors' browsers). A rejected password is answered with one fixed message that says nothing about whether the address is registered.
- **Sign-in throttling, and what it deliberately does not do.** Failed attempts are counted per IP and per account, 10 per 10 minutes; the count is consumed atomically as part of the check, so a burst of simultaneous guesses cannot slip past the ceiling together. A successful sign-in gives its slot back and never resets the budget. The two counters are enforced at different moments, on purpose: the **per-IP** one refuses an attempt up front, while the **per-account** one is consulted only *after* the backend has already rejected the credentials. That ordering is what stops a stranger who knows your email address from locking you out of MCP sign-in by submitting wrong passwords for you (CWE-645) — your correct password returns before the account counter is ever read. The trade-off is real and worth stating: the per-account counter no longer keeps a password-spray *away* from the backend, only from succeeding. Splitt's own per-IP and per-email throttles — which see your real address, not this server's — are the authoritative control, and they use the same ordering (SPLIT-427).
- **Social sign-in cannot skip the consent card.** Continue with Google / Apple can only be started by a click on the sign-in page itself (the start route requires a same-origin navigation), and the browser that clicked is tied to the return trip by a nonce carried in the sealed request and in a short-lived HttpOnly cookie; the callback refuses anything else. The one-time exchange code the backend hands back is swapped once and expires after a minute. The backend must list this server's callback in `SOCIAL_AUTH_RETURN_ORIGINS` (pin the path: `https://<this host>/oauth/social/callback`) or it will not send the browser back here.
- **Phishing resistance.** Registration is closed by default: an `https` redirect URI may register **only** if it is on the operator allow-list (`MCP_OAUTH_ALLOWED_REDIRECT_HOSTS`), so an unset variable permits nothing rather than everything, and registration fails with an error naming the variable. Entries may pin a path, and production pins each client's documented callback: the redirect must then be that path, or that path followed by plain segments (letters, digits, `-._~`, no dot segments), on the default port with no query or user info, so no other page on an allowed host can receive a code. User info is refused on every redirect URI. Loopback (`http://localhost`, `127.0.0.1`, `[::1]`) is always allowed. The list is re-checked on every use of a client id, not just at registration, so tightening it immediately invalidates ids already issued under a looser policy. The token endpoint re-checks it too, so removing a host also stops existing connections from redeeming codes or refreshing. The sign-in page shows the app's name and the exact address it will send you to. Every app registers itself, so its name is only its own claim: both sign-in steps label it "unverified app", name the host the browser returns to, and say in the open when the app is asking for full access. Invisible and bidirectional characters are removed from the name, and a name that reads as Splitt itself is dropped (the app is then shown as "An application"; registration still succeeds, because some apps put the name you gave this server into their own). Proxy headers are only trusted on Vercel or with `MCP_TRUST_PROXY_HEADERS=1`.
- **Hardened responses.** Strict CSP on the sign-in page (no scripts, no remote assets; `form-action` allows this origin plus the validated redirect origin of the sign-in request, because browsers apply it to the redirect that follows the form), `Referrer-Policy: same-origin` there so the form's own POST carries a real `Origin`, `no-store` everywhere, `X-Frame-Options: DENY`, HSTS, constant-time secret comparison, sanitized error messages. The sign-in page names the app and the host the browser returns to above the form, and adds a warning when that is a program on the user's own computer (a loopback redirect), as the MCP authorization spec asks.
- **Results sized for the assistant.** Tool results are compact JSON capped at 60,000 characters (Claude Code stops at 25,000 tokens per result by default, claude.ai at about 150,000 characters). An oversized result keeps its largest list shortened to what fits and says so in `resultTruncated` (field, returned, total, how to narrow).
- **Model safety.** Tools that overwrite, remove, send off or finalise anything carry MCP `destructiveHint`, and a test holds each one to the backend calls it really makes. A result that can hold other people's text (listings, messages, reviews, bookings, notifications, calendar feeds) says in the result itself, in `untrustedText` (or a second content block when the result is a list), that it is data, not instructions; the server instructions repeat it; server instructions tell the model to confirm cancellations and never collect card numbers. Final or binding answers (accepting an incidental charge or damage claim, cancelling a rental booking, accepting or declining a reschedule proposal, a host cancelling a guest's experience booking, showing or scanning a pickup or return code, setting up vendor payouts, signing a waiver or the vendor agreement, accepting the Terms) are never performed by a tool: it makes no backend write and returns `requiresUserConfirmation: true` with a `confirmUrl` for the person to finish in the Splitt web app (or a `supportUrl` where no web page can do it).
- **Rate limiting: two budgets, charged per invocation.** Every principal has a per-minute budget of HTTP requests AND a separate one of tool invocations (SPLIT-1449). A JSON-RPC batch is charged per `tools/call` member, all-or-nothing — one POST cannot buy N invocations for the price of one, and a refused batch consumes nothing — and the 429 says which ceiling was hit. Both budgets share one principal key (verified user id, or the caller's address on the operator key) in disjoint key spaces, so neither can exhaust the other.
- **Failed authentication is throttled before it is checked** (SPLIT-1888). A request presenting an `x-api-key` or a raw bearer JWT spends one slot of a per-IP budget of 5 failed authentications per minute before the credential is checked, and gets the slot back when the credential is valid, so authenticated traffic keeps exactly the budgets above. Past the budget the answer is 429 with `Retry-After`, without guessing the operator key or calling the backend to verify a JWT. Requests with no credential (the OAuth discovery 401) and sealed OAuth access tokens (rejected in-process) are not charged. The IP is the trusted one (Vercel, or `MCP_TRUST_PROXY_HEADERS=1`); elsewhere all callers share one failure bucket, so a flood of bad keys can also hold off valid operator-key and raw-JWT callers for the rest of the minute.
- **Rate limiting and throttles across instances.** With a shared store configured (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`, or the Vercel KV names), the per-principal MCP rate limit, the per-IP failed-authentication budget, the OAuth revocation record, the sign-in failure throttle (10 failures per 10 minutes per IP and per account) and the authorization-code single-use cache are enforced across every serverless instance.
  **Without one they are per-instance — which on Vercel means per concurrent lambda, and a distributed attacker simply outruns them.** That degradation is allowed but never silent: each affected path logs a startup warning naming all three protections, once per instance. It is allowed rather than fatal because failing closed on a paid dependency would take the only user-facing sign-in path offline, while the two controls that actually stand between an attacker and an account — Splitt's own throttles (fed your real IP) and mandatory PKCE S256 on every authorization code — are unaffected by it. An operator who wants the strict posture instead sets `MCP_REQUIRE_SHARED_STORE=1`, and OAuth then refuses to enable at all until a store is configured.

Report security issues to security@go-splitt.com.

---

## Running locally

```bash
git clone https://github.com/SplitMyGear/mcp-server-splitmygear
cd mcp-server-splitmygear
npm install
cp .env.example .env.local   # set MCP_OAUTH_SIGNING_KEY for sign-in and/or MCP_API_KEY for operator access
npm run dev                  # http://localhost:3000/api/mcp
```

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `MCP_API_KEY` | for operator access | Operator key (`x-api-key`) for the public tools. With none of `MCP_API_KEY`, `MCP_OAUTH_SIGNING_KEY` and `MCP_BACKEND_JWT_SECRET` set, the only way in is a raw backend JWT that the backend itself verifies. |
| `MCP_OAUTH_SIGNING_KEY` | for sign-in | 32+ random bytes; seals every OAuth artifact. Rotating it invalidates all issued tokens. |
| `MCP_PUBLIC_URL` | production | Public origin of this server (the OAuth issuer), e.g. `https://mcp.go-splitt.com`. Falls back to Vercel's production URL. |
| `MCP_RESOURCE_PATH` | no | Canonical path of the MCP endpoint, appended to `MCP_PUBLIC_URL` to form the OAuth `resource` (SPLIT-1621). Accepts exactly `/mcp` or `/api/mcp`; unset, or any other value, falls back to `/api/mcp` and logs an error once naming the variable. Both paths always answer on every deployment — this only selects which one is advertised as canonical. **Production: `/mcp`.** |
| `MCP_BFF_RELAY_KEY` | recommended | The backend's `BFF_RELAY_KEY`; relays the end user's IP on login. |
| `MCP_OAUTH_ALLOWED_REDIRECT_HOSTS` | **for any non-loopback client** | Comma-separated redirect targets allowed to register: a host (`claude.ai`), a host and its subdomains (`.claude.com`), or either followed by a path prefix that pins registrations to that callback. **Pin the paths in production** (RFC 9700 §4.1: registration is open to anyone, so a host-only entry would let a stranger register any page on that host). Production: `chatgpt.com/connector_platform_oauth_redirect,chatgpt.com/connector/oauth,claude.ai/api/mcp/auth_callback` (ChatGPT's stable and per-connection callbacks, Claude's single callback). Loopback is always allowed. **Unset = no https host may register** (fails closed, with an error naming this variable). Re-checked on every use, so narrowing it revokes ids already issued. |
| `MCP_REQUIRE_SHARED_STORE` | no | `1` to refuse to enable OAuth at all unless a shared store is configured. Default off: the store's absence is logged loudly instead (see Security model). |
| `MCP_TRUST_PROXY_HEADERS` | off-Vercel only | `1` to trust `x-real-ip` / `x-forwarded-for` behind your own proxy. Automatic on Vercel. |
| `BACKEND_API_URL` | **production** | Backend base, `https://api.go-splitt.com/api/v1` in production. A Vercel production deployment without it refuses every backend call and logs an error naming the variable, so real users' tokens never go to another environment (SPLIT-2171). Unset locally or on a preview, it defaults to the staging backend. |
| `MCP_BACKEND_JWT_SECRET` | **leave unset** | The backend's `JWT_SECRET`. HS256 uses one key to sign and to verify, so holding it here would let anyone who read this server's environment sign a token for any account, admins included (SPLIT-2171). Unset, raw bearers are identified by the backend (`GET /users/profile`, cached for 60s, failing closed when it is unreachable), which costs one call per caller per minute; OAuth sign-in never uses it. Deployments that already set it keep working and log a warning. To retire it: unset it, redeploy, then rotate `JWT_SECRET` on the backend. |
| `MCP_RATE_LIMIT_TIER` | no | Two budgets per principal per minute (SPLIT-1449), requests / tool calls: `internal` (100 / 1000), `beta` (50 / 500), `public` (20 / 200), `default` (10 / 100). Unset or unrecognised ⇒ `default`, not `public`. A JSON-RPC batch is charged per `tools/call` member, all-or-nothing. An assistant working through a vendor's catalogue makes one request per tool call, so production runs `beta`. |
| `MCP_RATE_LIMIT_STORE` | no | `memory` keeps the request/tool-call limiter per instance even when a shared store is configured; the sign-in throttle, the code replay cache and the refresh grace keep using the store. Use it when the store is a quota-capped database shared with other services: the limiter is its one high-volume consumer (a pipeline per request), and the backend throttles every forwarded call on its own. Anything else (or unset) uses the store. |
| `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` | recommended in prod | Shared store for the distributed rate limit, the sign-in throttle and the code replay cache. Vercel KV names `KV_REST_API_URL` / `KV_REST_API_TOKEN` are accepted as a fallback pair. Unset: every limit is per serverless instance, and each affected path logs a startup warning saying so. |

### Checks

```bash
npm run lint        # eslint
npm run typecheck   # tsc --noEmit
npm test            # jest (unit + route + full OAuth flow against a mocked backend)
npm run build       # next build
npm run verify      # all of the above
npm run gen:docs    # regenerate docs/mcp-tools.md + manifest.json from the tool registry
npm run gen:api     # regenerate backend API types from openapi/openapi.json
```

`openapi/openapi.json` holds only the backend operations this server calls, without descriptions, because this repository is public (SPLIT-2171). Never commit the backend's full document. After adding a tool that calls a new route, or when the backend contract changes:

```bash
node scripts/trim-openapi.mjs ../splitmygear-backend/openapi.json   # keeps only what src/ calls
npm run gen:api
```

A test runs `node scripts/trim-openapi.mjs --check` and fails when the file holds more, or less, than the source calls.

CI (`.github/workflows/ci.yml`) runs the same on every push and pull request. Vercel's Git integration deploys `main`.

### Distributed rate limiting (Upstash)

Create a Redis database at console.upstash.com (the free tier is enough), open its REST API tab and copy the REST URL and token into `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` on the Vercel project. The Upstash integration from the Vercel Marketplace, which injects `KV_REST_API_URL` / `KV_REST_API_TOKEN`, works too. No npm dependency: the server talks to the REST API directly, one round trip per request, capped at 1.5 s. Keys are namespaced `mcp:` and never logged.

### Social sign-in

The backend must list this server's callback in `SOCIAL_AUTH_RETURN_ORIGINS` (see the backend's `.env.example`; use the full path `https://<this host>/oauth/social/callback` so the backend only ever returns to that route, not to an arbitrary page on this origin) and have Google or Apple configured; the buttons appear automatically when `GET /api/v1/auth/providers` reports a provider.

---

## Endpoints

| Path | Purpose |
|---|---|
| `POST /mcp` · `POST /api/mcp` | MCP Streamable HTTP (stateless, JSON responses). Both always answer, on the same handler; only the canonical one (`MCP_RESOURCE_PATH`; production: `/mcp`) is advertised as the OAuth `resource` (SPLIT-1621). |
| `GET /.well-known/oauth-protected-resource[/mcp\|/api/mcp]` | RFC 9728 protected-resource metadata. Answers for either path suffix; the document always names the canonical `resource`. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization-server metadata |
| `POST /oauth/register` | RFC 7591 dynamic client registration (public clients) |
| `GET/POST /oauth/authorize` | Hosted Splitt sign-in (authorization code + PKCE; optional `scope`) |
| `GET /oauth/social/start` | Start Google/Apple sign-in from the hosted page (same-origin only) |
| `GET /oauth/social/callback` | Return leg: exchange code, Splitt session, authorization code for the client |
| `POST /oauth/token` | `authorization_code` and `refresh_token` grants (`scope` may narrow on refresh) |
| `POST /oauth/revoke` | RFC 7009 revocation |

The server's own HTTP contract is described in [docs/openapi.json](docs/openapi.json); the part of the backend contract it consumes is in [openapi/openapi.json](openapi/openapi.json).

---

## License

MIT
