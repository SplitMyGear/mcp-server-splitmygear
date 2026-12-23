/**
 * Stateless dynamic client registration (RFC 7591).
 *
 * A registered client is a `client_id` that IS its own signed record:
 *
 *   smg_c.<base64url(json)>.<base64url(hmac-sha256)>
 *
 * The JSON carries the redirect URIs and display name the client registered
 * with; the HMAC (purpose-bound key) proves this server issued it and that the
 * redirect URIs have not been altered. No database, no cross-instance sync.
 *
 * Only PUBLIC clients are supported (`token_endpoint_auth_method: "none"`,
 * PKCE mandatory) — the MCP clients that connect (Claude, Cursor, Windsurf,
 * custom agents) cannot keep a secret. Redirect URIs must be `https://`, or
 * loopback `http://localhost` / `http://127.0.0.1` / `http://[::1]` for
 * desktop apps that run a local callback listener (RFC 8252 §7.3).
 */
import crypto from 'crypto';
import { allowedRedirectHosts, deriveKey, isAllowListedRedirect, isLoopbackHost } from './config';

export const CLIENT_ID_PREFIX = 'smg_c';
const MAX_REDIRECT_URIS = 10;
const MAX_NAME_LENGTH = 100;

export interface RegisteredClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  /** Unix seconds at registration. */
  client_id_issued_at: number;
}

interface ClientRecord {
  n?: string;
  ru: string[];
  iat: number;
  /** Random nonce so two registrations with identical metadata still get distinct ids. */
  id: string;
}

export type RegistrationError = { error: 'invalid_redirect_uri' | 'invalid_client_metadata'; error_description: string };

/**
 * May this redirect URI be registered, under the CURRENT operator policy?
 *
 * Loopback is always allowed (RFC 8252 §7.3: it never leaves the user's
 * machine). Every other https host must be on the operator's allow-list, and
 * an empty allow-list therefore permits nothing (SPLIT-1420) — the phishing
 * guard has to fail closed, because anyone may call `/oauth/register` and a
 * lookalike "Claude" client pointing at an attacker's redirect turns
 * `/oauth/authorize` on the real MCP origin into a credential-harvesting page.
 */
export function isAllowedRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // No fragment (RFC 6749 §3.1.2) and no user info: a redirect URI has no use
  // for credentials, and `https://claude.ai@evil.example/` is how lookalikes are built.
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:') return false;
  return isAllowListedRedirect(url);
}

/**
 * "splitt" with the look-alike letters and digits a reader would not notice: Cyrillic, Greek, small
 * capitals, Cherokee, Lisu, letters with a stroke, and 1 or | for l. Everything is lower-cased first.
 */
const LOOKALIKE = [
  's5$\u0455\ua731\uabaa\ua4e2\u0282',
  'p\u0440\u03c1\u1d18\uabb2\ua4d1\u01a5\u146d',
  'l1|!i\u0131\u0456\u03b9\u04cf\u029f\u026a\uabae\ua4e1\ua4f2\u0142\u019a\u0269\u01c0\u14aa',
  'i1|!l\u0131\u0456\u03b9\u04cf\u029f\u026a\ua4f2\u0269\u01c0',
  't7+\u0442\u03c4\u1d1b\uab72\ua4d4\u0167\u01ad',
  't7+\u0442\u03c4\u1d1b\uab72\ua4d4\u0167\u01ad',
].map((letters) => `[${letters}]`).join('');
const SPLITT_INSIDE = new RegExp(LOOKALIKE);
const SPLITT_EXACTLY = new RegExp(`^${LOOKALIKE}$`);

/**
 * Accents and punctuation go first, so "Sp-lítt" reads as what it imitates. Inside one word the
 * name counts anywhere ("go-splitt.com"). Spread over several words it counts only when those words
 * spell exactly it ("S p l i t t", "Sp litt"), so "Split Tester" and "Crisp Little App" are names.
 */
function readsAsSplitt(name: string): boolean {
  const words = name
    .normalize('NFKD').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}$|!+]/gu, ''))
    .filter(Boolean);
  return words.some((word, start) => {
    if (SPLITT_INSIDE.test(word)) return true;
    let joined = word;
    for (let next = start + 1; next < words.length && joined.length < 6; next++) {
      joined += words[next];
      if (SPLITT_EXACTLY.test(joined)) return true;
    }
    return false;
  });
}

/**
 * The name a client may be shown under, or undefined when it gave none it may use (SPLIT-2171).
 *
 * Anyone may register, and the name they type is what the sign-in page asks the user to trust.
 * Control, bidirectional and other invisible characters are removed, because they can hide or
 * reorder the rest of the sentence. A name that reads as Splitt itself is not kept at all: this
 * server has no list of first-party clients, so no registration may carry it.
 *
 * The registration itself still succeeds. Some apps put the name the user gave this server into
 * their own ("<app> (splitt)"), and our guide says to add it as "splitt", so refusing would lock
 * those people out.
 * RFC 7591 section 2 lets the server drop metadata it does not accept, and the response shows it.
 */
export function displayableClientName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw
    .normalize('NFKC')
    // U+2800 is a blank that is not a space.
    .replace(/[\p{Z}\s\u2800]+/gu, ' ')
    .replace(/[\p{C}\u034f\u115f\u1160\u3164\ufe00-\ufe0f]/gu, '')
    // A pile of combining marks would print over the text around it.
    .replace(/(\p{M}{4})\p{M}+/gu, '$1')
    .trim();
  const name = Array.from(clean).slice(0, MAX_NAME_LENGTH).join('').trim();
  // Checked on the whole text, so a name cannot hide the word past the cut and nothing is judged by half a word.
  return name && !readsAsSplitt(clean) ? name : undefined;
}

/** Validate RFC 7591 client metadata and mint a signed client id. */
export function registerClient(metadata: unknown): RegisteredClient | RegistrationError {
  if (!metadata || typeof metadata !== 'object') {
    return { error: 'invalid_client_metadata', error_description: 'Client metadata must be a JSON object' };
  }
  const m = metadata as Record<string, unknown>;
  const redirectUris = m.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    return { error: 'invalid_redirect_uri', error_description: `redirect_uris must list 1–${MAX_REDIRECT_URIS} URIs` };
  }
  for (const uri of redirectUris) {
    if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
      return {
        error: 'invalid_redirect_uri',
        // Name the environment variable: an empty allow-list now rejects every
        // https host, and an operator staring at a registration failure needs
        // to know it is policy, not a malformed URI.
        error_description: allowedRedirectHosts().length
          ? 'redirect_uris must be http://localhost loopback URLs or https:// URLs allow-listed (host, optionally with a path) in MCP_OAUTH_ALLOWED_REDIRECT_HOSTS'
          : 'No redirect hosts are allow-listed on this server, so only http://localhost loopback URLs may register. The operator must set MCP_OAUTH_ALLOWED_REDIRECT_HOSTS.',
      };
    }
  }
  if (m.token_endpoint_auth_method !== undefined && m.token_endpoint_auth_method !== 'none') {
    return { error: 'invalid_client_metadata', error_description: 'Only public clients (token_endpoint_auth_method "none") are supported' };
  }
  if (m.grant_types !== undefined) {
    const grants = Array.isArray(m.grant_types) ? m.grant_types : [];
    const unsupported = grants.filter((g) => g !== 'authorization_code' && g !== 'refresh_token');
    if (grants.length === 0 || unsupported.length > 0) {
      return { error: 'invalid_client_metadata', error_description: 'grant_types may only contain authorization_code and refresh_token' };
    }
  }
  if (m.response_types !== undefined) {
    const types = Array.isArray(m.response_types) ? m.response_types : [];
    if (types.length === 0 || types.some((t) => t !== 'code')) {
      return { error: 'invalid_client_metadata', error_description: 'response_types may only contain "code"' };
    }
  }
  const name = displayableClientName(m.client_name);

  const record: ClientRecord = {
    ru: redirectUris as string[],
    iat: Math.floor(Date.now() / 1000),
    id: crypto.randomBytes(9).toString('base64url'),
  };
  if (name) record.n = name;
  const body = Buffer.from(JSON.stringify(record)).toString('base64url');
  const sig = sign(body);
  return {
    client_id: `${CLIENT_ID_PREFIX}.${body}.${sig}`,
    client_name: name,
    redirect_uris: record.ru,
    client_id_issued_at: record.iat,
  };
}

/**
 * Verify a client id's signature and decode its registration record.
 *
 * WHY THERE IS NO EXPIRY (SPLIT-1420, and `client_id_expires_at: 0` in the
 * registration response per RFC 7591 §3.2.1). A client id here is a public
 * identifier, not a credential: it carries no authority, grants nothing on its
 * own, and every id this server ever issued is invalidated wholesale the
 * moment `MCP_OAUTH_SIGNING_KEY` is rotated. A fixed TTL would buy no security
 * and would silently break long-lived connections whose MCP client does not
 * re-run dynamic registration.
 *
 * What an expiry WOULD have bought — that a client registered under an old,
 * looser policy cannot keep using it forever — is bought directly instead: the
 * redirect URIs are re-checked against the CURRENT allow-list on every
 * resolution, not just at registration. So tightening (or first setting)
 * `MCP_OAUTH_ALLOWED_REDIRECT_HOSTS` takes effect immediately for ids already
 * out in the wild, and an id minted while the list was empty stops working the
 * moment the operator narrows it. That is the revocation lever; time is not.
 */
export function resolveClient(clientId: unknown): RegisteredClient | null {
  if (typeof clientId !== 'string') return null;
  const parts = clientId.split('.');
  if (parts.length !== 3 || parts[0] !== CLIENT_ID_PREFIX) return null;
  const [, body, sig] = parts;
  const expected = Buffer.from(sign(body));
  const actual = Buffer.from(sig);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  let record: ClientRecord;
  try {
    record = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!record || !Array.isArray(record.ru) || record.ru.some((u) => typeof u !== 'string')) return null;
  // Current policy, not the policy at registration time.
  if (!record.ru.every((u) => isAllowedRedirectUri(u))) return null;
  return {
    client_id: clientId,
    // Again here, for ids issued before these rules existed.
    client_name: displayableClientName(record.n),
    redirect_uris: record.ru,
    client_id_issued_at: record.iat,
  };
}

/**
 * Does the client's registration cover this redirect_uri? Exact string match
 * (RFC 6749 §3.1.2.3), with one exception: for a LOOPBACK redirect the port
 * may differ. RFC 8252 §7.3 makes that a MUST for loopback IP redirects,
 * because a native app binds an ephemeral port on every sign-in. Claude Code
 * is the case that matters: it redirects to http://localhost:<port>/callback
 * with a port that changes per session, and its client metadata document
 * declares the portless http://localhost/callback and http://127.0.0.1/callback.
 * Anthropic asks for the same port-agnostic match on `localhost`, which
 * RFC 8252 §8.3 merely discourages. Scheme, host, path and query must still
 * match exactly, so only the port is free.
 */
export function clientAllowsRedirect(client: RegisteredClient, redirectUri: string): boolean {
  if (client.redirect_uris.includes(redirectUri)) return true;
  const requested = loopbackRedirect(redirectUri);
  if (!requested) return false;
  return client.redirect_uris.some((uri) => {
    const registered = loopbackRedirect(uri);
    return (
      registered !== null &&
      registered.hostname === requested.hostname &&
      registered.pathname === requested.pathname &&
      registered.search === requested.search
    );
  });
}

/** An http:// loopback redirect URI (no credentials, no fragment), parsed; null for anything else. */
function loopbackRedirect(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return null;
  if (url.hash || url.username || url.password) return null;
  return url;
}

/** True when a redirect URI goes back to the user's own machine (the consent page warns about it). */
export function isLoopbackRedirectUri(value: string): boolean {
  return loopbackRedirect(value) !== null;
}

function sign(body: string): string {
  return crypto.createHmac('sha256', deriveKey('client')).update(body).digest('base64url');
}
