import { backendRequest, BackendApiError, backendBaseUrl } from '../src/lib/backend-client';

const mockFetch = jest.fn();

function makeResponse(ok: boolean, status: number, body: unknown) {
  return {
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('backendRequest', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (global as unknown as { fetch: jest.Mock }).fetch = mockFetch;
  });

  it('issues a GET without an Authorization header when no token is given', async () => {
    mockFetch.mockResolvedValue(makeResponse(true, 200, { id: 'x' }));
    const result = await backendRequest<{ id: string }>('GET', '/listings/1');
    expect(result.id).toBe('x');
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`${backendBaseUrl()}/listings/1`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it('forwards the token as a Bearer header and serializes the body', async () => {
    mockFetch.mockResolvedValue(makeResponse(true, 201, { id: 'b1' }));
    await backendRequest('POST', '/bookings', { token: 'tok123', body: { listingId: 'l1' } });
    const [, init] = mockFetch.mock.calls[0];
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok123');
    expect(JSON.parse(init.body)).toEqual({ listingId: 'l1' });
  });

  it('throws BackendApiError with a string message on a 4xx', async () => {
    mockFetch.mockResolvedValue(makeResponse(false, 404, { statusCode: 404, error: 'Not Found', message: 'Booking not found' }));
    await expect(backendRequest('GET', '/bookings/none')).rejects.toMatchObject({
      name: 'BackendApiError',
      status: 404,
      message: 'Booking not found',
    });
  });

  it('keeps the backend error code when the envelope carries one (SPLIT-1949), and leaves it unset otherwise', async () => {
    mockFetch.mockResolvedValueOnce(
      makeResponse(false, 400, { statusCode: 400, message: 'This listing runs on fixed departure times. Choose one of the listed departures.', code: 'FIXED_SLOT_REQUIRED' }),
    );
    await expect(backendRequest('POST', '/bookings', { body: {} })).rejects.toMatchObject({ status: 400, code: 'FIXED_SLOT_REQUIRED' });
    mockFetch.mockResolvedValueOnce(makeResponse(false, 400, { message: 'nope', code: 42 }));
    const err = await backendRequest('POST', '/bookings', { body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendApiError);
    expect((err as BackendApiError).code).toBeUndefined();
  });

  it('joins an array validation message', async () => {
    mockFetch.mockResolvedValue(makeResponse(false, 400, { message: ['a must be a UUID', 'b is required'] }));
    await expect(backendRequest('POST', '/bookings', { body: {} })).rejects.toThrow('a must be a UUID; b is required');
  });

  it('falls back to the error field, then a generic message', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse(false, 403, { error: 'Forbidden' }));
    await expect(backendRequest('POST', '/x')).rejects.toThrow('Forbidden');

    mockFetch.mockResolvedValueOnce(makeResponse(false, 500, '<html>oops</html>'));
    await expect(backendRequest('GET', '/y')).rejects.toThrow('Backend request failed (500)');
  });

  it('exposes BackendApiError with the HTTP status', async () => {
    mockFetch.mockResolvedValue(makeResponse(false, 409, { message: 'conflict' }));
    try {
      await backendRequest('POST', '/bookings');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(BackendApiError);
      expect((e as BackendApiError).status).toBe(409);
    }
  });

  it('passes an AbortSignal so the upstream call is timeout-bounded', async () => {
    mockFetch.mockResolvedValue(makeResponse(true, 200, { id: 'x' }));
    await backendRequest('GET', '/listings/1');
    const [, init] = mockFetch.mock.calls[0];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('normalizes a timeout abort to BackendApiError(504)', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    mockFetch.mockRejectedValue(timeout);
    try {
      await backendRequest('GET', '/listings/slow');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(BackendApiError);
      expect((e as BackendApiError).status).toBe(504);
      expect((e as BackendApiError).message).toMatch(/timed out/i);
    }
  });

  it('normalizes a network/connection error to BackendApiError(502)', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'));
    await expect(backendRequest('GET', '/listings/down')).rejects.toMatchObject({
      name: 'BackendApiError',
      status: 502,
    });
  });
});

describe('backendBaseUrl: no silent staging in production (SPLIT-2171)', () => {
  const originalEnv = process.env;
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.BACKEND_API_URL;
    delete process.env.VERCEL_ENV;
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(makeResponse(true, 200, {}));
    (global as unknown as { fetch: jest.Mock }).fetch = mockFetch;
    errorLog.mockClear();
  });
  afterAll(() => {
    process.env = originalEnv;
    errorLog.mockRestore();
  });

  it.each([undefined, ''])('refuses every call in production when BACKEND_API_URL is %p, and sends the token nowhere', async (value) => {
    process.env.VERCEL_ENV = 'production';
    if (value !== undefined) process.env.BACKEND_API_URL = value;
    expect(() => backendBaseUrl()).toThrow(BackendApiError);
    await expect(backendRequest('GET', '/users/me', { token: 'tok123' })).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/not connected to Splitt/) });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('names the variable in the log once per instance', () => {
    process.env.VERCEL_ENV = 'production';
    jest.isolateModules(() => {
      const fresh = jest.requireActual<typeof import('../src/lib/backend-client')>('../src/lib/backend-client');
      expect(() => fresh.backendBaseUrl()).toThrow();
      expect(() => fresh.backendBaseUrl()).toThrow();
    });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0][0]).toMatch(/BACKEND_API_URL is not set/);
  });

  it('uses the configured address in production', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.BACKEND_API_URL = 'https://api.test/api/v1';
    await backendRequest('GET', '/users/me');
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.test/api/v1/users/me');
  });

  it.each([undefined, 'preview', 'development'])('keeps the staging default when VERCEL_ENV is %p', (env) => {
    if (env) process.env.VERCEL_ENV = env;
    expect(backendBaseUrl()).toMatch(/^https:\/\/splitmygear-backend\.vercel\.app\/api\/v1$/);
  });

  it('the multipart uploads, which build their own request, send nothing either', async () => {
    process.env.VERCEL_ENV = 'production';
    const { postMultipart } = await import('../src/tools/booking-verification');
    expect(await postMultipart('/x', 'tok123', new FormData())).toMatchObject({ ok: false });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
