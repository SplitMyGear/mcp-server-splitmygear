export {};
import crypto from 'crypto';
import { verifyS256, s256Challenge, isValidCodeVerifier, isValidCodeChallenge } from '../../src/lib/oauth/pkce';
import { registerClient, resolveClient, clientAllowsRedirect, isAllowedRedirectUri, displayableClientName } from '../../src/lib/oauth/client';

const KEY = 'unit-test-signing-key-with-at-least-32-bytes!!';

describe('PKCE S256', () => {
  it('accepts a matching verifier/challenge pair and rejects mismatches', () => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = s256Challenge(verifier);
    expect(isValidCodeVerifier(verifier)).toBe(true);
    expect(isValidCodeChallenge(challenge)).toBe(true);
    expect(verifyS256(verifier, challenge)).toBe(true);
    expect(verifyS256(verifier + 'x', challenge)).toBe(false);
    expect(verifyS256('short', challenge)).toBe(false);
    expect(verifyS256(verifier, 'plain-text-challenge')).toBe(false);
  });
});

describe('stateless client registration', () => {
  // An allow-list is now a precondition for registering any https host
  // (SPLIT-1420), so the default fixture is a configured server. Tests that
  // care about the UNCONFIGURED state clear it explicitly.
  beforeEach(() => {
    process.env.MCP_OAUTH_SIGNING_KEY = KEY;
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'claude.ai, a.example, ok.example';
  });
  afterEach(() => {
    delete process.env.MCP_OAUTH_SIGNING_KEY;
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
  });

  it('accepts allow-listed https and loopback redirect URIs only', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:8765/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:9/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://ok.example/cb#frag')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('not a url')).toBe(false);
  });

  it('mints a signed client id that resolves to the registered record', () => {
    const reg = registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'none' });
    expect('error' in reg).toBe(false);
    if ('error' in reg) return;
    const resolved = resolveClient(reg.client_id);
    expect(resolved?.client_name).toBe('Claude');
    expect(resolved?.redirect_uris).toEqual(['https://claude.ai/cb']);
    expect(clientAllowsRedirect(resolved!, 'https://claude.ai/cb')).toBe(true);
    expect(clientAllowsRedirect(resolved!, 'https://claude.ai/cb2')).toBe(false);
  });

  it('rejects a tampered client id (redirect URI swap) and foreign ids', () => {
    const reg = registerClient({ redirect_uris: ['https://claude.ai/cb'] });
    if ('error' in reg) throw new Error('unexpected');
    const [prefix, , sig] = reg.client_id.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ ru: ['https://attacker.example/cb'], iat: 1 })).toString('base64url');
    expect(resolveClient(`${prefix}.${forgedBody}.${sig}`)).toBeNull();
    expect(resolveClient('random-client-id')).toBeNull();
    expect(resolveClient(undefined)).toBeNull();
    process.env.MCP_OAUTH_SIGNING_KEY = 'another-secret-that-is-also-long-enough-000';
    expect(resolveClient(reg.client_id)).toBeNull();
  });

  it('enforces the operator redirect-host allow-list', () => {
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
    expect(isAllowedRedirectUri('https://app.cursor.com/cb')).toBe(false);
    expect(isAllowedRedirectUri('http://localhost:1234/cb')).toBe(true);
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'claude.ai, .cursor.com';
    expect(isAllowedRedirectUri('https://claude.ai/cb')).toBe(true);
    expect(isAllowedRedirectUri('https://www.claude.ai/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://app.cursor.com/cb')).toBe(true);
    expect(isAllowedRedirectUri('https://cursor.com/cb')).toBe(true);
    expect(isAllowedRedirectUri('https://claude-login.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('http://127.0.0.1:9/cb')).toBe(true);
    expect(registerClient({ redirect_uris: ['https://evil.example/cb'] })).toMatchObject({ error: 'invalid_redirect_uri' });
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
  });

  it('pins registrations to a path when an entry carries one (RFC 9700 §4.1)', () => {
    // The production shape: the exact callbacks ChatGPT and Claude document.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS =
      'chatgpt.com/connector_platform_oauth_redirect, chatgpt.com/connector/oauth, https://claude.ai/api/mcp/auth_callback/';
    expect(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(true);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc123')).toBe(true);
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    // Anything else on the same hosts is refused: a stranger cannot register
    // a page that might forward the code (an open redirect, a readable URL).
    expect(isAllowedRedirectUri('https://chatgpt.com/')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/share/some-page')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect2')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauthx/abc')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/other')).toBe(false);
    // The URL parser resolves dot segments before the check, and an encoded
    // slash is not a path separator, so neither walks out of the prefix.
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/../../share/x')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth%2F..%2Fshare')).toBe(false);
    // Paths are case-sensitive; hosts are not.
    expect(isAllowedRedirectUri('https://CLAUDE.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('https://claude.ai/API/mcp/auth_callback')).toBe(false);
    // Registration and every later use follow the same rule.
    expect(registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/somewhere-else'] })).toMatchObject({ error: 'invalid_redirect_uri' });
    const ok = registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    expect('error' in ok).toBe(false);
    // Below a pinned prefix only PLAIN segments pass: nothing a destination
    // server might decode or strip before resolving dots (security review of
    // a0f22cb), and no port, query or user info on a pinned callback.
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc_123-XYZ.v2~x')).toBe(true);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc/def')).toBe(true);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/..%2F..%2Fshare')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/..%5C..%5Cshare')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/..;/..;/share')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc;jsessionid=1')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai:8443/api/mcp/auth_callback')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback?next=https://evil.example')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai:443/api/mcp/auth_callback')).toBe(true); // the default port serialises away
    // User info is refused on every redirect URI, pinned or not.
    expect(isAllowedRedirectUri('https://user@claude.ai/api/mcp/auth_callback')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai@evil.example/api/mcp/auth_callback')).toBe(false);
    expect(isAllowedRedirectUri('http://user:pw@localhost:8765/cb')).toBe(false);
    // A leading dot still means "and subdomains", with or without a path.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = '.claude.com/api/mcp';
    expect(isAllowedRedirectUri('https://app.claude.com/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('https://claude.com/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('https://app.claude.com/other')).toBe(false);
    expect(isAllowedRedirectUri('https://evilclaude.com/api/mcp/auth_callback')).toBe(false);
    // Host-only entries keep their old, looser meaning (any path, query, port).
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'a.example';
    expect(isAllowedRedirectUri('https://a.example/cb?x=1')).toBe(true);
    expect(isAllowedRedirectUri('https://a.example:8443/any/path')).toBe(true);
  });

  it('DENIES every https host when no allow-list is set, and says which variable to set', () => {
    // The regression this pins: an unset MCP_OAUTH_ALLOWED_REDIRECT_HOSTS used
    // to mean "any https host may register", which let anyone register a
    // lookalike client whose redirect_uri points at their own server and turn
    // /oauth/authorize on the real MCP origin into a phishing page.
    delete process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS;
    expect(isAllowedRedirectUri('https://claude.ai/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://anything.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://attacker.example/cb')).toBe(false);
    // Loopback is unaffected: it never leaves the user's own machine (RFC 8252).
    expect(isAllowedRedirectUri('http://localhost:8765/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:9/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://[::1]:9/cb')).toBe(true);

    const denied = registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'] });
    expect(denied).toMatchObject({ error: 'invalid_redirect_uri' });
    // The operator has to be told WHY, or this looks like a malformed URI.
    expect((denied as { error_description: string }).error_description).toContain('MCP_OAUTH_ALLOWED_REDIRECT_HOSTS');
    // ...while a loopback client still registers, so local dev keeps working.
    expect('error' in registerClient({ redirect_uris: ['http://localhost:8765/cb'] })).toBe(false);
  });

  it('re-checks the allow-list on every use, so narrowing it revokes ids already issued', () => {
    const reg = registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'] });
    if ('error' in reg) throw new Error('expected registration to succeed');
    expect(resolveClient(reg.client_id)?.client_name).toBe('Claude');

    // The operator drops claude.ai from the list: the signature is still
    // valid, but the id must stop resolving. This is what stands in for a
    // client-id expiry (see resolveClient).
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'cursor.com';
    expect(resolveClient(reg.client_id)).toBeNull();

    // ...and it comes back when the policy allows it again.
    process.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS = 'cursor.com, claude.ai';
    expect(resolveClient(reg.client_id)?.client_name).toBe('Claude');
  });

  it('rejects confidential clients, bad grants and bad metadata', () => {
    expect(registerClient(null)).toMatchObject({ error: 'invalid_client_metadata' });
    expect(registerClient({ redirect_uris: [] })).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(registerClient({ redirect_uris: ['http://evil.example'] })).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(registerClient({ redirect_uris: ['https://a.example'], token_endpoint_auth_method: 'client_secret_basic' })).toMatchObject({ error: 'invalid_client_metadata' });
    expect(registerClient({ redirect_uris: ['https://a.example'], grant_types: ['implicit'] })).toMatchObject({ error: 'invalid_client_metadata' });
    expect(registerClient({ redirect_uris: ['https://a.example'], response_types: ['token'] })).toMatchObject({ error: 'invalid_client_metadata' });
  });
});

describe('client names (SPLIT-2171)', () => {
  const RLO = '\u202e';
  const LOOPBACK = ['http://localhost/callback'];
  beforeAll(() => { process.env.MCP_OAUTH_SIGNING_KEY = 'client-name-test-secret-that-is-long-enough'; });
  afterAll(() => { delete process.env.MCP_OAUTH_SIGNING_KEY; });

  it.each([
    'Splitt', 'Splitt Account Security', 'SPLITT', 'splitt-support', 'S p l i t t', 'Sp.li.tt Security', 'go-splitt.com',
    'Ｓｐｌｉｔｔ', '𝐒𝐩𝐥𝐢𝐭𝐭', 'Splítt', 'S\u0301plitt', 'Spl\u200bitt', `S${RLO}plitt`, 'Ѕрlіtt', 'Sp1itt', 'Spl1tt', '5plitt', 'SpIitt', 'Sp!itt', 'ttilps Splitt', 'Sp litt', 'Split t', 'The S P L I T T team', 'MySplittApp',
    'ꜱᴘʟɪᴛᴛ', 'ꓢꓑꓡꓲꓔꓔ', 'ᏚᏢᏞIᎢᎢ', 'Spłitt', 'Spliŧŧ', 'Ｓｐ\u2800litt',
    `${'x'.repeat(120)} Splitt`, `${'x'.repeat(97)} Splitt`,
  ])('drops %j, which reads as Splitt', (name) => {
    expect(displayableClientName(name)).toBeUndefined();
    const reg = registerClient({ client_name: name, redirect_uris: LOOPBACK });
    expect(reg).not.toHaveProperty('error');
    expect(reg).toMatchObject({ client_name: undefined });
  });

  it.each([
    ['Cursor', 'Cursor'], ['ChatGPT', 'ChatGPT'], ['  VS   Code ', 'VS Code'], ['Visual Studio Code', 'Visual Studio Code'], ['Split Decisions', 'Split Decisions'], ['Split Tester', 'Split Tester'], ['Split Tunnel VPN', 'Split Tunnel VPN'], ['Crisp Little App', 'Crisp Little App'],
    ['Terminal App (go)', 'Terminal App (go)'], ['Zoë’s Café: tools & more', 'Zoë’s Café: tools & more'], ['قائمة', 'قائمة'], ['हिन्दी', 'हिन्दी'], ['日本語 アプリ', '日本語 アプリ'],
    [`Cur${RLO}sor`, 'Cursor'], ['\u2066Cursor\u2069\u200f', 'Cursor'], ['Cur\u0000s\u001bor\r\nApp', 'Cursor App'], ['Cursor\u2028App', 'Cursor App'],
    ['😀'.repeat(150), '😀'.repeat(100)],
  ])('keeps %j as %j', (raw, shown) => {
    expect(displayableClientName(raw)).toBe(shown);
  });

  it.each(['', '   ', '\u200b\u202e', '\u2800\u3164', 42, null, undefined, { name: 'x' }])('treats %j as no name', (raw) => {
    expect(displayableClientName(raw)).toBeUndefined();
  });

  it('cuts a pile of combining marks, which would print over the text around it', () => {
    expect(displayableClientName(`Cur${'\u0317'.repeat(60)}sor`)).toBe(`Cur${'\u0317'.repeat(4)}sor`);
  });

  it('judges a very long name quickly', () => {
    const started = Date.now();
    for (const name of ['s p l i '.repeat(20_000), 'spli'.repeat(50_000)]) displayableClientName(name);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // Some apps call themselves "<app> (<server name>)", and our guide adds this server as "splitt".
  it('still registers an app whose name only mentions this server', () => {
    const reg = registerClient({ client_name: 'Terminal App (splitt)', redirect_uris: LOOPBACK });
    if ('error' in reg) throw new Error('refused');
    expect(reg.client_name).toBeUndefined();
    expect(resolveClient(reg.client_id)).toMatchObject({ redirect_uris: LOOPBACK, client_name: undefined });
  });

  it('applies the rules to an id issued before them', () => {
    const reg = registerClient({ client_name: 'Old', redirect_uris: LOOPBACK });
    if ('error' in reg) throw new Error('refused');
    const { deriveKey } = jest.requireActual('../../src/lib/oauth/config');
    const { createHmac } = jest.requireActual('crypto');
    const reissue = (n: string) => {
      const body = Buffer.from(JSON.stringify({ n, ru: LOOPBACK, iat: 1, id: 'x' })).toString('base64url');
      return `smg_c.${body}.${createHmac('sha256', deriveKey('client')).update(body).digest('base64url')}`;
    };
    expect(resolveClient(reissue('Splitt Account Security'))).toMatchObject({ client_name: undefined });
    expect(resolveClient(reissue(`Cur${RLO}sor`))).toMatchObject({ client_name: 'Cursor' });
  });
});
