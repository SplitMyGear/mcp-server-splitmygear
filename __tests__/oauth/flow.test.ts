/**
 * End-to-end OAuth 2.1 flow against a mocked backend: register → authorize
 * (hosted login, incl. the 2FA OTP step) → code → token → use at /api/mcp →
 * refresh → revoke. Exercises the real route handlers.
 */
export {};
import crypto from 'crypto';

const mockBackendRequest = jest.fn();
jest.mock('../../src/lib/backend-client', () => {
  class BackendApiError extends Error {
    status: number;
    constructor(status: number, message: string) { super(message); this.name = 'BackendApiError'; this.status = status; }
  }
  return { BackendApiError, backendRequest: (...args: unknown[]) => mockBackendRequest(...args), backendBaseUrl: () => 'http://backend.test/api/v1' };
});
// Both budgets are stubbed open: this suite is about the OAuth flow, and the
// tool-call budget has its own suite (tool-call-rate-limit.test.ts).
jest.mock('@/middleware/rate-limit', () => ({
  claimAuthAttempt: jest.fn().mockResolvedValue({ success: true, refund: async () => undefined }),
  rateLimiter: jest.fn().mockResolvedValue({ success: true, remaining: 5 }),
  toolCallRateLimiter: jest.fn().mockResolvedValue({ success: true }),
  countToolCalls: jest.fn().mockReturnValue(0),
}));

import { POST as register } from '../../src/app/oauth/register/route';
import { GET as authorizeGet, POST as authorizePost } from '../../src/app/oauth/authorize/route';
import { POST as tokenPost } from '../../src/app/oauth/token/route';
import { POST as revokePost } from '../../src/app/oauth/revoke/route';
import { GET as prmGet } from '../../src/app/.well-known/oauth-protected-resource/[[...path]]/route';
import { GET as asGet } from '../../src/app/.well-known/oauth-authorization-server/[[...path]]/route';
import { POST as mcpPost } from '../../src/app/api/mcp/route';
import { _resetThrottle } from '../../src/lib/oauth/throttle';
import { _resetProvidersCacheForTests } from '../../src/lib/oauth/backend-auth';
import { SCOPE_DESCRIPTIONS, TOOL_SCOPES } from '../../src/lib/oauth/scopes';
import { ALL_TOOLS } from '../../src/tools/defs';

const KEY = 'unit-test-signing-key-with-at-least-32-bytes!!';
const BASE = 'https://mcp.test';
const REDIRECT = 'https://client.example/callback';

function backendJwt(payload: Record<string, unknown>): string {
  const seg = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${seg({ alg: 'HS256', typ: 'JWT' })}.${seg(payload)}.sig`;
}
const FUTURE = Math.floor(Date.now() / 1000) + 900;
const backendAccess = backendJwt({ sub: 'user-1', email: 'r@x.test', role: 'renter', exp: FUTURE });

function form(body: Record<string, string>, url = `${BASE}/oauth/token`, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    // Browsers send Origin + Sec-Fetch-Site on form posts; the sign-in form requires same-origin.
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'sec-fetch-site': 'same-origin', 'x-real-ip': '203.0.113.9', 'user-agent': 'TestClient/1', ...headers },
    body: new URLSearchParams(body).toString(),
  });
}
const NO_PARAMS = { params: Promise.resolve({ path: [] as string[] }) };
const MCP_PARAMS = { params: Promise.resolve({ path: ['api', 'mcp'] }) };
async function registerClient(): Promise<string> {
  const res = await register(new Request(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [REDIRECT] }) }));
  expect(res.status).toBe(201);
  return (await res.json()).client_id;
}
function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}
function authorizeUrl(params: Record<string, string>): string {
  const u = new URL(`${BASE}/oauth/authorize`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}
function hidden(html: string, name: string): string {
  const m = html.match(new RegExp(`name="${name}" value="([^"]+)"`));
  if (!m) throw new Error(`hidden field ${name} not found`);
  return m[1].replace(/&amp;/g, '&');
}
function mcp(headers: Record<string, string>, body: unknown): Promise<Response> {
  const req: any = new Request(`${BASE}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  req.nextUrl = { pathname: '/api/mcp' };
  return mcpPost(req);
}

describe('OAuth 2.1 flow', () => {
  beforeEach(() => {
    process.env.MCP_OAUTH_SIGNING_KEY = KEY;
    process.env.MCP_PUBLIC_URL = BASE;
    process.env.MCP_API_KEY = 'operator';
    process.env.MCP_BFF_RELAY_KEY = 'relay-secret';
    process.env.MCP_TRUST_PROXY_HEADERS = '1';
    // SPLIT-1420: an https redirect host must be allow-listed to register.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'client.example';
    _resetThrottle();
    mockBackendRequest.mockReset();
  });
  afterEach(() => {
    delete process.env.MCP_OAUTH_SIGNING_KEY;
    delete process.env.MCP_PUBLIC_URL;
    delete process.env.MCP_API_KEY;
    delete process.env.MCP_BFF_RELAY_KEY;
    delete process.env.MCP_TRUST_PROXY_HEADERS;
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
  });

  it('serves discovery metadata (root and path-aware) and advertises it on 401', async () => {
    const prm = await (await prmGet(new Request(`${BASE}/.well-known/oauth-protected-resource/api/mcp`), MCP_PARAMS)).json();
    expect(prm.resource).toBe(`${BASE}/api/mcp`);
    expect(prm.authorization_servers).toEqual([BASE]);
    const as = await (await asGet(new Request(`${BASE}/.well-known/oauth-authorization-server`), NO_PARAMS)).json();
    // Only the root and our resource path are answered (RFC 8414 path-aware discovery).
    expect((await asGet(new Request(`${BASE}/.well-known/oauth-authorization-server/other`), { params: Promise.resolve({ path: ['other'] }) })).status).toBe(404);
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...TOOL_SCOPES],
    });
    expect(prm.scopes_supported).toEqual([...TOOL_SCOPES]);
    const unauth = await mcp({}, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/mcp"`);
    const bad = await mcp({ authorization: 'Bearer smg_at.garbage' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('completes register → login → code → token → tools/list → refresh → revoke', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();

    // GET authorize renders the hosted login with the request sealed in a hidden field.
    const page = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', resource: `${BASE}/api/mcp` })));
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('Test Client');
    expect(html).toContain('https://client.example/callback');
    // SPLIT-2171: an allow-listed host says where the code goes, not who chose the name.
    expect(html).toContain('unverified app');
    // No `scope` requested: the page says so before anything the user has to open, and the card lists everything the app gets.
    const open = html.slice(0, html.indexOf('<details'));
    expect(open).toContain('is asking for full access to your Splitt account');
    expect(open).toContain('<b>client.example</b>');
    for (const s of TOOL_SCOPES) expect(html).toContain(SCOPE_DESCRIPTIONS[s]);
    const req = hidden(html, 'req');

    // POST login → backend login → code redirect.
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      if (method === 'POST' && path === '/users/login') {
        expect(opts.body).toEqual({ email: 'r@x.test', password: 'pw' });
        expect(opts.headers['x-smg-relay-key']).toBe('relay-secret');
        expect(opts.headers['x-smg-client-ip']).toBe('203.0.113.9');
        return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const redirect = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`));
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('xyz');
    const code = location.searchParams.get('code')!;
    expect(code.startsWith('smg_ac.')).toBe(true);

    // Wrong verifier / wrong redirect / wrong client are rejected.
    const badVerifier = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: crypto.randomBytes(32).toString('base64url'), redirect_uri: REDIRECT, client_id: clientId }));
    expect(badVerifier.status).toBe(400);
    expect((await badVerifier.json()).error).toBe('invalid_grant');
    const badRedirect = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'https://client.example/other', client_id: clientId }));
    expect((await badRedirect.json()).error).toBe('invalid_grant');

    // Exchange.
    const tokenRes = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId, resource: `${BASE}/api/mcp` }));
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.access_token.startsWith('smg_at.')).toBe(true);
    expect(tokens.refresh_token.startsWith('smg_rt.')).toBe(true);
    expect(tokens.expires_in).toBeGreaterThan(0);
    expect(tokens.expires_in).toBeLessThanOrEqual(900);
    expect(tokens.scope).toBe(TOOL_SCOPES.join(' '));

    // Replay of the same code is refused.
    const replay = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }));
    expect((await replay.json()).error).toBe('invalid_grant');

    // The access token authenticates at /api/mcp as the renter (role-aware tool list).
    const listRes = await mcp({ authorization: `Bearer ${tokens.access_token}` }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(listRes.status).toBe(200);
    const names = (await listRes.json()).result.tools.map((t: any) => t.name);
    expect(names).toContain('create_booking');
    expect(names).toContain('get_my_profile');
    expect(names).not.toContain('list_my_listings');

    // A user tool forwards the INNER backend JWT, never the envelope.
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      if (method === 'GET' && path === '/users/me') {
        expect(opts.token).toBe(backendAccess);
        return { id: 'user-1', email: 'r@x.test', role: 'renter' };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const callRes = await mcp({ authorization: `Bearer ${tokens.access_token}` }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_my_profile', arguments: {} } });
    const callBody = await callRes.json();
    expect(callBody.result.isError).toBeFalsy();
    expect(JSON.parse(callBody.result.content[0].text).principal.authenticatedVia).toBe('oauth');

    // Refresh rotates via the backend and re-wraps.
    const rotatedAccess = backendJwt({ sub: 'user-1', email: 'r@x.test', role: 'renter', exp: FUTURE + 60 });
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      if (method === 'POST' && path === '/auth/refresh') {
        expect(opts.body).toEqual({ refreshToken: 'brt-1' });
        return { accessToken: rotatedAccess, refreshToken: 'brt-2', expiresIn: 900 };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const refreshRes = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
    expect(refreshRes.status).toBe(200);
    const refreshed = await refreshRes.json();
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect(refreshed.scope).toBe(TOOL_SCOPES.join(' ')); // no scope param = same grant

    // A refresh token presented by a different client is refused.
    const otherClient = await registerClient();
    const wrongClient = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token, client_id: otherClient }));
    expect((await wrongClient.json()).error).toBe('invalid_grant');

    // Revoke: rotate then log out at the backend; always 200.
    const calls: string[] = [];
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      calls.push(`${method} ${path}`);
      if (path === '/auth/refresh') return { accessToken: rotatedAccess, refreshToken: 'brt-3' };
      if (path === '/auth/logout') { expect(opts.token).toBe(rotatedAccess); expect(opts.body).toEqual({ refreshToken: 'brt-3' }); return { message: 'ok' }; }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const revokeRes = await revokePost(form({ token: refreshed.refresh_token, client_id: clientId }, `${BASE}/oauth/revoke`));
    expect(revokeRes.status).toBe(200);
    expect(calls).toEqual(['POST /auth/refresh', 'POST /auth/logout']);
  });

  it('issues scoped tokens: consent lists the requested scopes, tools/list is filtered, refresh may only narrow', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();
    const page = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'sc', code_challenge: challenge, code_challenge_method: 'S256', scope: 'bookings read read' })));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('will be able to:');
    expect(html).toContain(SCOPE_DESCRIPTIONS.read);
    expect(html).toContain(SCOPE_DESCRIPTIONS.bookings);
    expect(html).not.toContain(SCOPE_DESCRIPTIONS.messaging);
    expect(html).not.toContain('full access');
    const req = hidden(html, 'req');

    mockBackendRequest.mockImplementation(async (_m: string, path: string) => {
      if (path === '/users/login') return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      throw new Error(`unexpected ${path}`);
    });
    const redirect = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`));
    expect(redirect.status).toBe(302);
    const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }));
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.scope).toBe('read bookings');

    // tools/list on the scoped token: bookings and public read tools in, everything else out.
    const listRes = await mcp({ authorization: `Bearer ${tokens.access_token}` }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(listRes.status).toBe(200);
    const names: string[] = (await listRes.json()).result.tools.map((t: any) => t.name);
    expect(names).toContain('search_listings');
    expect(names).toContain('list_my_bookings');
    expect(names).toContain('create_booking');
    expect(names).not.toContain('get_conversations');
    expect(names).not.toContain('send_message');
    expect(names).not.toContain('get_my_profile');
    for (const n of names) expect(['read', 'bookings']).toContain(ALL_TOOLS.find((t) => t.name === n)!.scope);
    // ...and a tool outside the grant cannot be called on this connection.
    const denied = await mcp({ authorization: `Bearer ${tokens.access_token}` }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_message', arguments: { recipientId: '11111111-1111-4111-8111-111111111111', content: 'hi' } } });
    expect(JSON.stringify(await denied.json())).toContain('send_message not found');

    // Refresh may narrow (scope=read): the new pair carries only `read`.
    const rotatedAccess = backendJwt({ sub: 'user-1', email: 'r@x.test', role: 'renter', exp: FUTURE + 60 });
    mockBackendRequest.mockReset();
    mockBackendRequest.mockImplementation(async (_m: string, path: string) => {
      if (path === '/auth/refresh') return { accessToken: rotatedAccess, refreshToken: 'brt-2' };
      throw new Error(`unexpected ${path}`);
    });
    const narrowedRes = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, scope: 'read' }));
    expect(narrowedRes.status).toBe(200);
    const narrowed = await narrowedRes.json();
    expect(narrowed.scope).toBe('read');
    const narrowedNames: string[] = (await (await mcp({ authorization: `Bearer ${narrowed.access_token}` }, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })).json()).result.tools.map((t: any) => t.name);
    expect(narrowedNames).toContain('search_listings');
    expect(narrowedNames).not.toContain('list_my_bookings');
    expect(narrowedNames).not.toContain('create_booking');

    // Widening back (or to anything not in the grant) and unknown scopes are invalid_scope, and never reach the backend.
    mockBackendRequest.mockClear();
    const widen = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: narrowed.refresh_token, client_id: clientId, scope: 'read bookings' }));
    expect(widen.status).toBe(400);
    expect((await widen.json()).error).toBe('invalid_scope');
    const unknown = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: narrowed.refresh_token, client_id: clientId, scope: 'read superuser' }));
    expect((await unknown.json()).error).toBe('invalid_scope');
    expect(mockBackendRequest).not.toHaveBeenCalled();
    // Omitting scope on refresh keeps the (narrowed) grant.
    const same = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: narrowed.refresh_token, client_id: clientId }));
    expect(same.status).toBe(200);
    expect((await same.json()).scope).toBe('read');
  });

  it('redirects an unknown scope back to the client as invalid_scope with the state preserved', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const res = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's9', code_challenge: challenge, code_challenge_method: 'S256', scope: 'read superuser' })));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('error')).toBe('invalid_scope');
    expect(loc.searchParams.get('error_description')).toContain('superuser');
    expect(loc.searchParams.get('state')).toBe('s9');
  });

  it('ignores the standard offline_access / openid / email scopes instead of failing the sign-in', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const get = (scope: string) => authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256', scope })));
    // Mixed with Splitt scopes: only the Splitt ones are shown and granted.
    const mixed = await get('read offline_access messaging openid');
    expect(mixed.status).toBe(200);
    const mixedHtml = await mixed.text();
    expect(mixedHtml).toContain(SCOPE_DESCRIPTIONS.read);
    expect(mixedHtml).toContain(SCOPE_DESCRIPTIONS.messaging);
    expect(mixedHtml).not.toContain(SCOPE_DESCRIPTIONS.finance);
    // Only standard scopes: no Splitt scope was named, so it is the full-access consent.
    const onlyStandard = await (await get('openid offline_access email')).text();
    expect(onlyStandard).toContain('asking for full access');
    // Anything else unknown is still invalid_scope.
    const bad = await get('read offline_access superuser');
    expect(bad.status).toBe(302);
    expect(new URL(bad.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
  });

  it("sends a form-action that lets the browser follow the redirect back to the client, and same-origin referrers", async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const res = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })));
    expect(res.headers.get('content-security-policy')).toContain("form-action 'self' https://client.example");
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    const req = hidden(await res.text(), 'req');
    // A wrong password re-renders the form: it must keep the same form-action.
    mockBackendRequest.mockImplementation(async (_m: string, path: string) => {
      if (path === '/users/login') { const e: any = new Error('Invalid email or password'); e.status = 401; throw e; }
      throw new Error(`unexpected ${path}`);
    });
    const again = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'bad' }, `${BASE}/oauth/authorize`));
    expect(again.headers.get('content-security-policy')).toContain("form-action 'self' https://client.example");
    // Error pages carry no request and stay at form-action 'self'.
    const unknown = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: 'nope', redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })));
    expect(unknown.headers.get('content-security-policy')).toMatch(/form-action 'self'(;|$)/);
  });

  it('completes a sign-in whose form POST arrives with Origin: null from the browser itself', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'st', code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    mockBackendRequest.mockImplementation(async (_m: string, path: string) => {
      if (path === '/users/login') return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      throw new Error(`unexpected ${path}`);
    });
    const res = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { origin: 'null', 'sec-fetch-site': 'same-origin' }));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('st');
    // Without the browser's same-origin assertion, an opaque origin is refused before the backend is asked.
    mockBackendRequest.mockClear();
    const opaque = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { origin: 'null', 'sec-fetch-site': 'cross-site' }));
    expect(opaque.status).toBe(403);
    expect(mockBackendRequest).not.toHaveBeenCalled();
  });

  it('stops issuing and refreshing tokens for a client whose redirect host is no longer allow-listed', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    mockBackendRequest.mockImplementation(async (_m: string, path: string) => {
      if (path === '/users/login') return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      if (path === '/auth/refresh') return { accessToken: backendAccess, refreshToken: 'brt-2', expiresIn: 900 };
      throw new Error(`unexpected ${path}`);
    });
    const login = await authorizePost(form({ step: 'login', req: hidden(html, 'req'), email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`));
    const code = new URL(login.headers.get('location')!).searchParams.get('code')!;
    const exchange = () => tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }));

    // Operator narrows the allow-list between sign-in and code exchange: refused, and the code is not burned.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'other.example';
    const refused = await exchange();
    expect(refused.status).toBe(401);
    expect((await refused.json()).error).toBe('invalid_client');

    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'client.example';
    const tokens = await (await exchange()).json();
    expect(tokens.refresh_token).toBeTruthy();

    // ...and an existing connection stops refreshing once the host is removed, before the backend is asked.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'other.example';
    mockBackendRequest.mockClear();
    const refresh = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
    expect(refresh.status).toBe(401);
    expect((await refresh.json()).error).toBe('invalid_client');
    expect(mockBackendRequest).not.toHaveBeenCalled();
  });

  it('gives the operator key the read scope only (public discovery tools)', async () => {
    const res = await mcp({ 'x-api-key': 'operator' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(res.status).toBe(200);
    const names: string[] = (await res.json()).result.tools.map((t: any) => t.name);
    expect(names).toContain('search_listings');
    expect(names).not.toContain('get_my_profile');
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(ALL_TOOLS.find((t) => t.name === n)!.scope).toBe('read');
  });

  it('handles the 2FA email-OTP step', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');

    const sent: string[] = [];
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      sent.push(path);
      if (path === '/users/login') return { twoFactorRequired: true, challengeToken: 'c'.repeat(64), methods: ['email_otp'], defaultMethod: 'email_otp', maskedEmail: 'r***@x.test', expiresAt: new Date(Date.now() + 600_000).toISOString() };
      if (path === '/auth/2fa/otp/send') return { success: true, maskedEmail: 'r***@x.test', resendAvailableAt: new Date().toISOString() };
      if (path === '/auth/2fa/otp/verify') {
        expect(opts.body).toEqual({ challengeToken: 'c'.repeat(64), code: '123456' });
        // This call creates the backend session on a 2FA account, so it must carry the
        // assistant label the user's sessions list shows next to Disconnect (SPLIT-1603).
        expect(opts.headers['User-Agent']).toBe('TestClient/1 (via splitt-mcp; Test Client)');
        return { success: true, accessToken: backendAccess, refreshToken: 'brt-9', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const otpPage = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`));
    expect(otpPage.status).toBe(200);
    const otpHtml = await otpPage.text();
    expect(otpHtml).toContain('r***@x.test');
    expect(sent).toEqual(['/users/login', '/auth/2fa/otp/send']);
    const chal = hidden(otpHtml, 'chal');

    const redirect = await authorizePost(form({ step: 'otp', chal, code: '123456' }, `${BASE}/oauth/authorize`));
    expect(redirect.status).toBe(302);
    const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }));
    expect(tokenRes.status).toBe(200);
  });

  /** Sign in as r@x.test up to the OTP step; the backend mock answers verify with `verifyError`. */
  async function otpStep(loginEmail = 'r@x.test') {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');
    const state = { sent: [] as string[], verifyError: new BackendApiError(400, 'Invalid verification code') as Error };
    mockBackendRequest.mockImplementation(async (method: string, path: string) => {
      state.sent.push(path);
      if (path === '/users/login') return { twoFactorRequired: true, challengeToken: 'c'.repeat(64), methods: ['email_otp'], defaultMethod: 'email_otp', maskedEmail: 'r***@x.test', expiresAt: new Date(Date.now() + 600_000).toISOString() };
      if (path === '/auth/2fa/otp/send') return { success: true, maskedEmail: 'r***@x.test', resendAvailableAt: new Date().toISOString() };
      if (path === '/auth/2fa/otp/verify') throw state.verifyError;
      throw new Error(`unexpected ${method} ${path}`);
    });
    const otpHtml = await (await authorizePost(form({ step: 'login', req, email: loginEmail, password: 'pw' }, `${BASE}/oauth/authorize`))).text();
    const chal = hidden(otpHtml, 'chal');
    state.sent.length = 0;
    return { chal, req, state, BackendApiError };
  }

  it('OTP step: an empty code re-prompts, a wrong code stays on the OTP page, resend sends again, an expired challenge returns to sign-in', async () => {
    const { chal, state, BackendApiError } = await otpStep();

    const empty = await authorizePost(form({ step: 'otp', chal, code: '   ' }, `${BASE}/oauth/authorize`));
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain('Enter the code from your email.');
    expect(state.sent).toEqual([]); // nothing guessed, nothing sent

    const wrong = await authorizePost(form({ step: 'otp', chal, code: '000000' }, `${BASE}/oauth/authorize`));
    expect(wrong.status).toBe(200);
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain('Invalid verification code');
    expect(wrongHtml).toContain('name="chal"'); // same challenge, try again
    expect(state.sent).toEqual(['/auth/2fa/otp/verify']);

    state.sent.length = 0;
    const resend = await authorizePost(form({ step: 'otp_resend', chal }, `${BASE}/oauth/authorize`));
    expect(resend.status).toBe(200);
    expect(await resend.text()).toContain('A new code is on its way.');
    expect(state.sent).toEqual(['/auth/2fa/otp/send']);

    // The backend says the challenge is gone (consumed or expired): back to the
    // sign-in form with the original OAuth request intact, never a dead end.
    state.verifyError = new BackendApiError(401, 'Challenge expired');
    const expired = await authorizePost(form({ step: 'otp', chal, code: '123456' }, `${BASE}/oauth/authorize`));
    expect(expired.status).toBe(401);
    const expiredHtml = await expired.text();
    expect(expiredHtml).toContain('That verification session has expired. Please sign in again.');
    expect(expiredHtml).toContain('name="req"');

    const bogus = await authorizePost(form({ step: 'otp', chal: 'smg_ch.bogus', code: '123456' }, `${BASE}/oauth/authorize`));
    expect(bogus.status).toBe(400);
    expect(await bogus.text()).toContain('Verification expired');

    const unknownStep = await authorizePost(form({ step: 'magic', chal }, `${BASE}/oauth/authorize`));
    expect(unknownStep.status).toBe(400);
  });

  it('counts failed OTP guesses against the real account email (not the masked one), so they throttle the password form too', async () => {
    // Sign in with odd casing: the throttle key is the lower-cased real address.
    const { chal, state, BackendApiError } = await otpStep('R@X.test');
    for (let i = 0; i < 10; i++) {
      const res = await authorizePost(form({ step: 'otp', chal, code: '000000' }, `${BASE}/oauth/authorize`));
      expect(res.status).toBe(200);
    }
    expect(state.sent.filter((p) => p === '/auth/2fa/otp/verify')).toHaveLength(10);

    // Guess eleven: throttled before any backend call.
    const throttled = await authorizePost(form({ step: 'otp', chal, code: '000000' }, `${BASE}/oauth/authorize`));
    expect(throttled.status).toBe(200);
    expect(await throttled.text()).toContain('Too many sign-in attempts');
    expect(state.sent.filter((p) => p === '/auth/2fa/otp/verify')).toHaveLength(10);

    // SPLIT-1420 — the account's budget is now spent, but that must NOT bar the
    // owner. From ANOTHER network the sign-in still reaches the backend, and
    // correct credentials still get through: this is the CWE-645 property, and
    // it is the ordering the backend itself uses (SPLIT-427). The previous
    // behaviour asserted here was the bug — anyone who knew the address could
    // burn the budget and lock the real owner out for ten minutes, renewably.
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    const otherNet = { 'x-real-ip': '198.51.100.7' };
    state.sent.length = 0;
    const sameAccount = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, otherNet));
    expect(state.sent).toContain('/users/login'); // NOT refused ahead of the credential check
    expect(sameAccount.status).toBe(200);
    expect(await sameAccount.text()).toContain('Check your email'); // straight on to the 2FA step

    // Where the spent budget DOES bite: once the credentials have been
    // rejected, the per-account counter applies and the guess is refused.
    state.sent.length = 0;
    mockBackendRequest.mockImplementation(async (_method: string, path: string) => {
      state.sent.push(path);
      throw new BackendApiError(401, 'Invalid email or password');
    });
    const wrongPassword = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'nope' }, `${BASE}/oauth/authorize`, otherNet));
    expect(wrongPassword.status).toBe(429);
    expect(await wrongPassword.text()).toContain('Too many sign-in attempts');

    // A different account from that network is unaffected throughout.
    mockBackendRequest.mockImplementation(async () => ({ accessToken: backendAccess, refreshToken: 'brt-2', user: { id: 'user-2', email: 'other@x.test', role: 'renter' } }));
    const otherAccount = await authorizePost(form({ step: 'login', req, email: 'other@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, otherNet));
    expect(otherAccount.status).toBe(302);
  });

  it('never relays a backend 401 that would say whether the address is registered (SPLIT-1420)', async () => {
    // The sign-in page is unauthenticated, so whatever it prints is readable
    // by anyone. Today the backend answers an unknown address and a wrong
    // password from the SAME throw ('Invalid email or password'), with a dummy
    // bcrypt compare equalising the timing -- verified against
    // apps/api/src/user/user.controller.ts. But this page must not DEPEND on
    // that: a future backend wording change would silently turn every MCP
    // deployment into a user-enumeration oracle. So the collapse happens here,
    // where the untrusted audience is.
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');

    const pageFor = async (error: Error, email = 'r@x.test'): Promise<string> => {
      _resetThrottle();
      mockBackendRequest.mockImplementation(async () => { throw error; });
      const res = await authorizePost(form({ step: 'login', req, email, password: 'nope' }, `${BASE}/oauth/authorize`));
      expect(res.status).toBe(401);
      return res.text();
    };

    // A backend that DID distinguish must not be echoed either way...
    const unknownUser = await pageFor(new BackendApiError(401, 'No account exists for that email address'));
    const wrongPassword = await pageFor(new BackendApiError(401, 'Incorrect password for this account'));
    for (const page of [unknownUser, wrongPassword]) {
      expect(page).toContain('Invalid email or password.');
      expect(page).not.toContain('No account');
      expect(page).not.toContain('Incorrect password');
      expect(page).not.toContain('address');
    }
    // ...and the two pages must be indistinguishable in the part that matters.
    const errorBox = (h: string) => h.match(/<div class="error"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    expect(errorBox(unknownUser)).toBe(errorBox(wrongPassword));
    expect(errorBox(unknownUser)).toBe('Invalid email or password.');

    // Today's actual backend message collapses to the same fixed string.
    expect(await pageFor(new BackendApiError(401, 'Invalid email or password'))).toContain('Invalid email or password.');
    // A 403 is treated the same way: it must not become a side channel either.
    expect(await pageFor(new BackendApiError(403, 'This email is registered but not yet verified'))).not.toContain('registered');

    // The one 401 the user genuinely needs to read survives, because the
    // backend only reaches it AFTER the password verified -- it cannot be an
    // oracle, and a suspended user who is told nothing just retries forever.
    const suspended = await pageFor(new BackendApiError(401, 'Your account has been suspended. Please contact support.'));
    expect(suspended).toContain('Your account has been suspended.');
  });

  it('caps state at 512 characters (redirected as invalid_request without echoing it) and the sign-in email at 254', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const base = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' };

    const tooLong = await authorizeGet(new Request(authorizeUrl({ ...base, state: 'x'.repeat(513) })));
    expect(tooLong.status).toBe(302);
    const loc = new URL(tooLong.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('error')).toBe('invalid_request');
    expect(loc.searchParams.get('error_description')).toContain('512');
    expect(loc.searchParams.has('state')).toBe(false);

    const atCap = await authorizeGet(new Request(authorizeUrl({ ...base, state: 'x'.repeat(512) })));
    expect(atCap.status).toBe(200);
    const req = hidden(await atCap.text(), 'req');

    const longEmail = `${'a'.repeat(250)}@x.test`;
    const res = await authorizePost(form({ step: 'login', req, email: longEmail, password: 'pw' }, `${BASE}/oauth/authorize`));
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Enter a valid email address.');
    expect(html).not.toContain(longEmail); // not echoed back into the form
    expect(mockBackendRequest.mock.calls.some((c) => c[1] === '/users/login')).toBe(false);
  });

  it('never redirects on an unknown client or unregistered redirect_uri, and redirects other errors', async () => {
    const clientId = await registerClient();
    const unknown = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: 'smg_c.forged.sig', redirect_uri: REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })));
    expect(unknown.status).toBe(400);
    const badRedirect = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: 'https://attacker.example/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })));
    expect(badRedirect.status).toBe(400);
    const noPkce = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's1' })));
    expect(noPkce.status).toBe(302);
    const loc = new URL(noPkce.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('invalid_request');
    expect(loc.searchParams.get('state')).toBe('s1');
    const plain = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'plain' })));
    expect(new URL(plain.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
    const wrongResource = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: 'https://other.example/api' })));
    expect(new URL(wrongResource.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });

  it('shows bad credentials on the form, honours the cancel button, and throttles repeated failures', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'st', code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');
    mockBackendRequest.mockImplementation(async () => { throw new BackendApiError(401, 'Invalid email or password'); });

    const bad = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'nope' }, `${BASE}/oauth/authorize`));
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain('Invalid email or password');

    for (let i = 0; i < 9; i++) await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'nope' }, `${BASE}/oauth/authorize`));
    const throttled = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'nope' }, `${BASE}/oauth/authorize`));
    expect(throttled.status).toBe(429);

    const cancel = await authorizePost(form({ step: 'cancel', req }, `${BASE}/oauth/authorize`));
    expect(cancel.status).toBe(302);
    const loc = new URL(cancel.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('st');

    const expired = await authorizePost(form({ step: 'login', req: 'smg_rq.bogus', email: 'a@b.c', password: 'x' }, `${BASE}/oauth/authorize`));
    expect(expired.status).toBe(400);

    // A backend outage is a 503 with a friendly message, never a 401 that blames the user.
    _resetThrottle();
    mockBackendRequest.mockImplementation(async () => { throw new BackendApiError(502, 'Backend request failed (network error)'); });
    const outage = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`));
    expect(outage.status).toBe(503);
    expect(await outage.text()).toContain('temporarily unavailable');
  });

  it('fails closed when OAuth is not configured', async () => {
    delete process.env.MCP_OAUTH_SIGNING_KEY;
    expect((await prmGet(new Request(`${BASE}/.well-known/oauth-protected-resource`), NO_PARAMS)).status).toBe(404);
    expect((await register(new Request(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status).toBe(503);
    expect((await tokenPost(form({ grant_type: 'authorization_code' }))).status).toBe(503);
    expect((await authorizeGet(new Request(authorizeUrl({ client_id: 'x' })))).status).toBe(404);
    const unauth = await mcp({}, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(unauth.headers.get('www-authenticate')).toBe('Bearer');
    const env = await mcp({ authorization: 'Bearer smg_at.anything' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(env.status).toBe(401);
  });

  it('rejects malformed token requests with the right OAuth errors', async () => {
    expect((await (await tokenPost(form({}))).json()).error).toBe('invalid_request');
    expect((await (await tokenPost(form({ grant_type: 'password' }))).json()).error).toBe('unsupported_grant_type');
    expect((await (await tokenPost(form({ grant_type: 'authorization_code', code: 'x' }))).json()).error).toBe('invalid_request');
    expect((await (await tokenPost(form({ grant_type: 'refresh_token', refresh_token: 'smg_rt.nope' }))).json()).error).toBe('invalid_request'); // client_id required
    expect((await (await tokenPost(form({ grant_type: 'refresh_token', refresh_token: 'smg_rt.nope', client_id: 'c' }))).json()).error).toBe('invalid_grant');
    expect((await (await revokePost(form({ token: 'smg_rt.nope' }, `${BASE}/oauth/revoke`))).json()).error).toBe('invalid_request');
    expect((await (await tokenPost(form({ grant_type: 'authorization_code', code: 'smg_ac.nope', code_verifier: 'v'.repeat(43), redirect_uri: REDIRECT, client_id: 'c' }))).json()).error).toBe('invalid_grant');
  });

  it('blocks cross-site form submissions and ignores untrusted proxy headers', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    mockBackendRequest.mockClear(); // the GET asked the backend which social providers to offer; the POSTs below must not reach it

    const crossSite = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }));
    expect(crossSite.status).toBe(403);
    const wrongOriginOnly = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { origin: 'https://attacker.example', 'sec-fetch-site': 'same-origin' }));
    expect(wrongOriginOnly.status).toBe(403);
    expect(mockBackendRequest).not.toHaveBeenCalled();

    // Off-Vercel without MCP_TRUST_PROXY_HEADERS: x-real-ip is attacker-controlled → not relayed.
    delete process.env.MCP_TRUST_PROXY_HEADERS;
    mockBackendRequest.mockImplementation(async (_m: string, path: string, opts: any) => {
      if (path === '/users/login') {
        expect(opts.headers['x-smg-client-ip']).toBeUndefined();
        expect(opts.headers['x-smg-relay-key']).toBeUndefined();
        expect(opts.headers['User-Agent']).toBe('TestClient/1 (via splitt-mcp; Test Client)');
        return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
      }
      throw new Error(`unexpected ${path}`);
    });
    const ok = await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { 'x-real-ip': '198.51.100.7' }));
    expect(ok.status).toBe(302);
  });

  it('does not reset the failure budget on a successful login (per-IP and per-account keys)', async () => {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');
    mockBackendRequest.mockImplementation(async (_m: string, _p: string, opts: any) => {
      if (opts.body.email === 'victim@x.test') throw new BackendApiError(401, 'Invalid email or password');
      return { accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } };
    });
    for (let i = 0; i < 9; i++) await authorizePost(form({ step: 'login', req, email: 'victim@x.test', password: 'guess' }, `${BASE}/oauth/authorize`));
    // A successful login for another account from the same IP must not clear the budget.
    expect((await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`))).status).toBe(302);
    await authorizePost(form({ step: 'login', req, email: 'victim@x.test', password: 'guess' }, `${BASE}/oauth/authorize`));
    expect((await authorizePost(form({ step: 'login', req, email: 'victim@x.test', password: 'guess' }, `${BASE}/oauth/authorize`))).status).toBe(429);
    // The per-account key also trips from a different IP (distributed spray on one account).
    expect((await authorizePost(form({ step: 'login', req, email: 'victim@x.test', password: 'guess' }, `${BASE}/oauth/authorize`, { 'x-real-ip': '198.51.100.99' }))).status).toBe(429);
    // …but a different account from that other IP is unaffected (no lockout of bystanders).
    expect((await authorizePost(form({ step: 'login', req, email: 'other@x.test', password: 'pw' }, `${BASE}/oauth/authorize`, { 'x-real-ip': '198.51.100.99' }))).status).toBe(302);
  });

  it('maps a rejected refresh (400/401) to invalid_grant and answers 405 on GET/DELETE of /api/mcp', async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = pkce();
    const html = await (await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })))).text();
    const req = hidden(html, 'req');
    mockBackendRequest.mockImplementation(async () => ({ accessToken: backendAccess, refreshToken: 'brt-1', user: { id: 'user-1', email: 'r@x.test', role: 'renter' } }));
    const code = new URL((await authorizePost(form({ step: 'login', req, email: 'r@x.test', password: 'pw' }, `${BASE}/oauth/authorize`))).headers.get('location')!).searchParams.get('code')!;
    const tokens = await (await tokenPost(form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }))).json();

    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');
    mockBackendRequest.mockImplementation(async () => { throw new BackendApiError(400, 'refreshToken must be a string'); });
    const res = await tokenPost(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_grant');

    const { GET: mcpGet, DELETE: mcpDelete } = await import('../../src/app/api/mcp/route');
    expect((await mcpGet()).status).toBe(405);
    expect((await mcpDelete()).status).toBe(405);
  });
});

describe('hosted sign-in page: social links', () => {
  beforeEach(() => {
    process.env.MCP_OAUTH_SIGNING_KEY = KEY;
    process.env.MCP_PUBLIC_URL = BASE;
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'client.example';
    mockBackendRequest.mockReset();
    _resetProvidersCacheForTests(); // SPLIT-1921: providers are cached for a minute; each case sets its own
  });
  afterEach(() => {
    delete process.env.MCP_OAUTH_SIGNING_KEY;
    delete process.env.MCP_PUBLIC_URL;
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
  });

  async function loginPage(): Promise<string> {
    const clientId = await registerClient();
    const { challenge } = pkce();
    const res = await authorizeGet(new Request(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })));
    expect(res.status).toBe(200);
    return res.text();
  }
  const GOOGLE_LINK = /href="\/oauth\/social\/start\?provider=google&amp;req=smg_rq\./;
  const APPLE_LINK = /href="\/oauth\/social\/start\?provider=apple&amp;req=smg_rq\./;
  const PASSWORD_HINT = 'Set a password first from your Splitt profile';

  it('offers exactly the providers the backend reports configured, and drops the password hint', async () => {
    mockBackendRequest.mockImplementation(async (method: string, path: string, opts: any) => {
      if (method === 'GET' && path === '/auth/providers') {
        expect(opts.timeoutMs).toBe(3000);
        expect(opts.token).toBeUndefined();
        return { google: true, apple: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const both = await loginPage();
    expect(both).toMatch(GOOGLE_LINK);
    expect(both).toMatch(APPLE_LINK);
    expect(both).toContain('Continue with Google');
    expect(both).toContain('Continue with Apple');
    expect(both).not.toContain(PASSWORD_HINT);
    // The link carries the same sealed request as the password form.
    const req = hidden(both, 'req');
    expect(both).toContain(`provider=google&amp;req=${encodeURIComponent(req).replace(/&/g, '&amp;')}`);

    _resetProvidersCacheForTests();
    mockBackendRequest.mockImplementation(async () => ({ google: true, apple: false }));
    const googleOnly = await loginPage();
    expect(googleOnly).toMatch(GOOGLE_LINK);
    expect(googleOnly).not.toMatch(APPLE_LINK);
    expect(googleOnly).not.toContain(PASSWORD_HINT);
  });

  it('shows no social links (and keeps the password hint) when none is configured or the lookup fails', async () => {
    mockBackendRequest.mockImplementation(async () => ({ google: false, apple: false }));
    const none = await loginPage();
    expect(none).not.toContain('/oauth/social/start');
    expect(none).toContain(PASSWORD_HINT);

    _resetProvidersCacheForTests();
    const { BackendApiError } = jest.requireMock('../../src/lib/backend-client');
    mockBackendRequest.mockImplementation(async () => { throw new BackendApiError(504, 'Backend request timed out'); });
    const down = await loginPage();
    expect(down).not.toContain('/oauth/social/start');
    expect(down).toContain(PASSWORD_HINT);

    _resetProvidersCacheForTests();
    // A garbage answer is not a configured provider either.
    mockBackendRequest.mockImplementation(async () => ({ google: 'yes', apple: 1 }));
    expect(await loginPage()).not.toContain('/oauth/social/start');
  });
});
