/**
 * The hosted sign-in pages' output safety (SPLIT-1420).
 *
 * `escapeHtml` is the ONLY thing standing between attacker-controlled strings
 * and the sign-in page's HTML: the client name and redirect URI come straight
 * off a `/oauth/register` body that anyone may POST, and the error text can
 * come from the backend. The page carries a password field, so an injected
 * script there is a credential-harvesting bug, not a defacement. Nothing
 * guarded the escaper before this file existed.
 */
export {};
import { escapeHtml, renderConsent, renderLoginPage, renderOtpPage, renderErrorPage, PAGE_HEADERS, pageHeaders, SIGN_IN_FORM_ACTION } from '../../src/lib/oauth/pages';
import { TOOL_SCOPES } from '../../src/lib/oauth/scopes';

const XSS = '"><script>alert(1)</script>';

describe('escapeHtml', () => {
  it('escapes every character that can break out of text OR attribute context', () => {
    expect(escapeHtml('&')).toBe('&amp;');
    expect(escapeHtml('<')).toBe('&lt;');
    expect(escapeHtml('>')).toBe('&gt;');
    expect(escapeHtml('"')).toBe('&quot;');
    expect(escapeHtml("'")).toBe('&#39;');
  });

  it('escapes the ampersand FIRST, so entities are not double-decoded', () => {
    // If `&` were replaced after `<`, the output would read `&amp;lt;` -> the
    // browser renders `&lt;`, and a second pass anywhere downstream renders
    // `<`. Order is load-bearing, not stylistic.
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
    expect(escapeHtml('<&>')).toBe('&lt;&amp;&gt;');
  });

  it('neutralises a script payload and an attribute break-out', () => {
    const escaped = escapeHtml(XSS);
    expect(escaped).not.toContain('<script');
    expect(escaped).not.toContain('">');
    expect(escaped).toBe('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');

    // The single-quote form matters too: an attribute value could be quoted
    // either way, and `'` closes it just as well as `"`.
    expect(escapeHtml("' onmouseover='alert(1)")).toBe('&#39; onmouseover=&#39;alert(1)');
    // A bare `javascript:` string is inert once it cannot escape its quotes.
    expect(escapeHtml('javascript:alert(1)')).toBe('javascript:alert(1)');
  });

  it('leaves multi-byte text intact and does not corrupt surrogate pairs', () => {
    expect(escapeHtml('Grüße aus München')).toBe('Grüße aus München');
    expect(escapeHtml('日本語のテキスト')).toBe('日本語のテキスト');
    expect(escapeHtml('🏕️ Camping 😀')).toBe('🏕️ Camping 😀');
    expect(escapeHtml('naïve café')).toBe('naïve café');
    // Multi-byte characters around a dangerous one are not a way past it.
    expect(escapeHtml('日<script>本')).toBe('日&lt;script&gt;本');
    expect(escapeHtml('😀"onerror=x')).toBe('😀&quot;onerror=x');
    // Escaping is idempotent in shape: no character is dropped or reordered.
    expect(escapeHtml('café & crème')).toBe('café &amp; crème');
  });

  it('handles the empty string and strings that need no escaping', () => {
    expect(escapeHtml('')).toBe('');
    expect(escapeHtml('Claude Desktop')).toBe('Claude Desktop');
  });
});

const APP = { clientName: 'Test Client', redirectUri: 'https://client.example/callback', scopes: ['read'] as const, scopesRequested: true };

describe('sign-in page rendering', () => {
  const base = {
    requestToken: 'req-token',
    clientName: 'Test Client',
    redirectUri: 'https://client.example/callback',
    scopes: ['read'] as const,
    scopesRequested: true,
    providers: [] as const,
  };

  it('escapes the client name, the redirect URI and the error in the rendered page', () => {
    const html = renderLoginPage({
      ...base,
      clientName: XSS,
      redirectUri: `https://client.example/cb?x=${XSS}`,
      email: XSS,
      error: XSS,
      scopes: ['read'],
      providers: [],
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    // The email is rendered INSIDE an attribute: the quote must be escaped or
    // the payload escapes the value and becomes markup.
    expect(html).not.toContain('value=""><script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });

  it('escapes untrusted text on the consent card, the OTP page and the error page', () => {
    expect(renderConsent({ clientName: XSS, scopes: ['read'], scopesRequested: true })).not.toContain('<script>');
    expect(renderOtpPage({ ...APP, clientName: XSS, redirectUri: XSS, challengeToken: XSS, maskedEmail: XSS, error: XSS })).not.toContain('<script>alert(1)</script>');
    expect(renderErrorPage(XSS, XSS)).not.toContain('<script>alert(1)</script>');
    // ...and the page title, which is rendered through the same shell.
    expect(renderErrorPage(XSS, 'ok')).toContain('&lt;script&gt;');
  });

  it('the consent card says what the app asked for', () => {
    expect(renderConsent({ clientName: 'App', scopes: [...TOOL_SCOPES], scopesRequested: false })).toContain('did not limit its request');
    expect(renderConsent({ clientName: 'App', scopes: ['read'], scopesRequested: true })).toContain('will be able to:');
    expect(renderConsent({ clientName: 'App', scopes: [], scopesRequested: true })).toContain('will not be able to do anything');
  });
});

describe('what both steps show without a click (SPLIT-2171)', () => {
  type App = Parameters<typeof renderConsent>[0] & { redirectUri: string; loopback?: boolean };
  const steps: Array<[string, (app: App) => string]> = [
    ['sign-in', (app) => renderLoginPage({ ...app, requestToken: 'r', providers: ['google'] })],
    ['one-time code', (app) => renderOtpPage({ ...app, challengeToken: 'c', maskedEmail: 'r***@x.test' })],
  ];
  /** The page without anything a closed <details> hides. */
  const visible = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<details[\s\S]*?<\/details>/g, '');

  describe.each(steps)('%s', (_name, render) => {
    it('names the app, tags it as unverified and says where it returns to', () => {
      const html = visible(render(APP));
      expect(html).toContain('Test Client');
      expect(html).toContain('unverified app');
      expect(html).toContain('Splitt has not verified it');
      expect(html).toContain('<b>client.example</b>');
      expect(visible(render({ ...APP, redirectUri: 'http://localhost:4321/cb', loopback: true }))).toContain('<b>localhost:4321</b>');
    });

    it('warns about full access when the app named no scope, or named them all', () => {
      const warning = 'asking for full access to your Splitt account';
      expect(visible(render({ ...APP, scopes: [...TOOL_SCOPES], scopesRequested: false }))).toContain(warning);
      expect(visible(render({ ...APP, scopes: [...TOOL_SCOPES], scopesRequested: true }))).toContain(warning);
      expect(visible(render({ ...APP, scopes: TOOL_SCOPES.slice(1) }))).not.toContain(warning);
      expect(visible(render(APP))).not.toContain(warning);
    });

    it('isolates a right-to-left name', () => {
      expect(render({ ...APP, clientName: 'שלום' })).toContain('<bdi>שלום</bdi>');
    });
  });
});

describe('sign-in page response headers', () => {
  const csp = PAGE_HEADERS['Content-Security-Policy'];

  it('posts both hosted forms explicitly to /oauth/authorize (never a relative action="")', () => {
    const login = renderLoginPage({ requestToken: 'smg_rq.x', clientName: 'C', redirectUri: 'https://c.example/cb', scopes: ['read'], scopesRequested: true, providers: [] });
    const otp = renderOtpPage({ ...APP, challengeToken: 'smg_ch.x', maskedEmail: 'r***@x.test' });
    for (const html of [login, otp]) {
      expect(html).toContain(`<form method="post" action="${SIGN_IN_FORM_ACTION}"`);
      expect(html).not.toContain('action=""');
    }
    expect(SIGN_IN_FORM_ACTION).toBe('/oauth/authorize');
  });

  it("sets form-action 'self' so credentials cannot be posted to another origin", () => {
    // default-src does NOT cover form submission: without form-action, an
    // injected or rewritten <form action> could send the password field
    // anywhere. This is the directive that stops that.
    expect(csp).toContain("form-action 'self'");
  });

  it('keeps the rest of the strict policy intact', () => {
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'"); // no <base href> repointing action=""
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).not.toContain('script-src'); // no scripts are served at all
    expect(PAGE_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(PAGE_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    // same-origin, not no-referrer: under no-referrer the browser sends `Origin: null`
    // on the page's own form POST and the same-origin check refused every sign-in.
    expect(PAGE_HEADERS['Referrer-Policy']).toBe('same-origin');
    expect(PAGE_HEADERS['Cache-Control']).toBe('no-store');
  });
});

describe('per-request form-action (the redirect after a form POST)', () => {
  const formAction = (h: Record<string, string>) => h['Content-Security-Policy'].split(';').map((d) => d.trim()).find((d) => d.startsWith('form-action'));

  it("adds exactly the validated redirect origin, so the browser may follow the 302 back to the client", () => {
    expect(formAction(pageHeaders('https://chatgpt.com/connector_platform_oauth_redirect?x=1'))).toBe("form-action 'self' https://chatgpt.com");
    expect(formAction(pageHeaders('http://127.0.0.1:33418/callback'))).toBe("form-action 'self' http://127.0.0.1:33418");
    expect(formAction(pageHeaders('http://[::1]:8080/cb'))).toBe("form-action 'self' http://[::1]:8080");
  });

  it("adds nothing for pages without a request, or for anything that is not a plain http(s) origin", () => {
    expect(formAction(pageHeaders())).toBe("form-action 'self'");
    expect(formAction(PAGE_HEADERS)).toBe("form-action 'self'");
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'myapp://cb', 'not a url', '']) {
      expect(formAction(pageHeaders(bad))).toBe("form-action 'self'");
    }
  });

  it('keeps the rest of the policy identical whatever the redirect', () => {
    const withRedirect = pageHeaders('https://chatgpt.com/cb')['Content-Security-Policy'];
    expect(withRedirect.replace(' https://chatgpt.com', '')).toBe(PAGE_HEADERS['Content-Security-Policy']);
    expect(withRedirect).not.toContain('script-src');
    expect(pageHeaders('https://chatgpt.com/cb')['Referrer-Policy']).toBe('same-origin');
  });
});
