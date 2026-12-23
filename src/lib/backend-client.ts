/**
 * Thin HTTP client for the SplitMyGear backend REST API (NestJS, /api/v1).
 *
 * Every tool calls the backend REST API, forwarding the caller's own JWT, so the
 * backend remains the single authority for authentication, RBAC, ownership,
 * pricing and payments (ADR 0001, SPLIT-226).
 */

/** Staging. Only for local development and preview deployments; see `backendBaseUrl`. */
const DEFAULT_BASE_URL = 'https://splitmygear-backend.vercel.app/api/v1';

/**
 * Per-request timeout. The functions' Vercel `maxDuration` is 30s (60s for
 * the MCP endpoint — `/api/mcp` and `/mcp`, whose listing writes take longer;
 * see lib/timeouts.ts); without an
 * explicit bound a hung/slow backend ties the whole invocation up until that
 * hard limit and then surfaces as an opaque 500. Aborting at 15s keeps a single
 * upstream stall well inside the budget (leaving room for the create-booking
 * listing pre-fetch + the booking POST in one request) and turns the failure
 * into a structured 504 the tool handlers already know how to render.
 */
const REQUEST_TIMEOUT_MS = 15_000;

export class BackendApiError extends Error {
  readonly status: number;
  /**
   * The backend's machine-readable error code, when its error envelope carries
   * one (e.g. `FIXED_SLOT_REQUIRED`, SPLIT-1948). Callers branch on this, never
   * on the human message, which the backend may reword.
   */
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'BackendApiError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

let missingBaseUrlLogged = false;

/**
 * SPLIT-2171: a production deployment without `BACKEND_API_URL` refuses to call
 * anything. Falling back to staging there would send real users' tokens and
 * sign-in passwords to another environment. Production is Vercel's own
 * `VERCEL_ENV`, as in lib/oauth/config.ts: NODE_ENV is also 'production' for a
 * preview build and a local `next start`, which keep the staging default.
 */
export function backendBaseUrl(): string {
  const configured = process.env.BACKEND_API_URL;
  if (configured) return configured;
  if (process.env.VERCEL_ENV === 'production') {
    if (!missingBaseUrlLogged) {
      missingBaseUrlLogged = true;
      console.error('[backend] BACKEND_API_URL is not set on this production deployment; every backend call is refused until it is.');
    }
    throw new BackendApiError(503, 'This server is not connected to Splitt right now. Try again later.');
  }
  return DEFAULT_BASE_URL;
}

interface RequestOptions {
  /** The caller's backend JWT, forwarded as `Authorization: Bearer <token>`. */
  token?: string;
  body?: unknown;
  /**
   * Extra request headers (e.g. the trusted-relay client-IP headers the OAuth
   * login bridge sends so the backend's per-IP login throttle keys on the END
   * USER, not on this server's egress address). Never overrides Authorization.
   */
  headers?: Record<string, string>;
  /**
   * Override the default per-request timeout (ms). Multi-step tool flows use a
   * longer budget; the identity probe in lib/jwt.ts uses a TIGHTER one: it runs
   * BEFORE the tool's own backend call, and two full-length stalls back to back
   * would exceed the function's maxDuration and surface as an opaque 500
   * instead of a clean 401 (SPLIT-1438).
   */
  timeoutMs?: number;
}

/**
 * Perform a backend request. Throws BackendApiError on a non-2xx response,
 * surfacing the backend's error message (the global filter returns
 * `{ statusCode, error, message }` where message is a string or string[]).
 */
export async function backendRequest<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers ?? {}) };
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }

  // Outside the try below, so a missing address is not reported as a network error.
  const url = `${backendBaseUrl()}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      // AbortSignal.timeout (Node 18+/20) bounds every upstream call so a stalled
      // backend can't hang the serverless function to its maxDuration.
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout abort, DNS failure, or connection reset reaches here as a raw
    // Error/DOMException. Normalize to a BackendApiError so callers' existing
    // `instanceof BackendApiError` handling renders a structured result instead
    // of an unhandled rejection that 500s the whole MCP request.
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new BackendApiError(
      isTimeout ? 504 : 502,
      isTimeout ? 'Backend request timed out' : 'Backend request failed (network error)',
    );
  }

  const raw = await response.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    throw new BackendApiError(response.status, extractErrorMessage(parsed, response.status), extractErrorCode(parsed));
  }

  return parsed as T;
}

function extractErrorCode(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const code = (parsed as { code?: unknown }).code;
  return typeof code === 'string' && code ? code : undefined;
}

function extractErrorMessage(parsed: unknown, status: number): string {
  if (parsed && typeof parsed === 'object') {
    const body = parsed as { message?: unknown; error?: unknown };
    if (Array.isArray(body.message)) {
      return body.message.filter((m) => typeof m === 'string').join('; ') || `Request failed (${status})`;
    }
    if (typeof body.message === 'string') {
      return body.message;
    }
    if (typeof body.error === 'string') {
      return body.error;
    }
  }
  return `Backend request failed (${status})`;
}
