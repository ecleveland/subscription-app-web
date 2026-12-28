import {
  apiFetch,
  apiRequest,
  setAccessToken,
  clearStoredAuth,
} from '../api';

describe('apiFetch', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockReset();
    global.fetch = mockFetch;
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should attach Authorization header when token exists', async () => {
    window.localStorage.setItem('token', 'my-jwt');
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: 'ok' }),
    });

    await apiFetch('/subscriptions');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer my-jwt',
        }),
      }),
    );
  });

  it('should not attach Authorization header when no token exists', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });

    await apiFetch('/subscriptions');

    const headers = mockFetch.mock.calls[0][1].headers;
    expect(headers.Authorization).toBeUndefined();
  });

  it('should always set Content-Type to application/json', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });

    await apiFetch('/subscriptions');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
        }),
      }),
    );
  });

  it('should refresh on 401 via the cookie, then retry the original request', async () => {
    window.localStorage.setItem('token', 'expired-jwt');

    mockFetch
      // Original request → 401
      .mockResolvedValueOnce({ ok: false, status: 401 })
      // Refresh call (cookie-based) → success, returns only an access token
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: 'new-jwt' }),
      })
      // Retry original request → success
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: 'ok' }),
      });

    const result = await apiFetch('/subscriptions');

    expect(result).toEqual({ data: 'ok' });
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
    // The refresh call sends the httpOnly cookie via credentials: 'include'
    // and carries NO body (cookie-only — not the old body-based scheme).
    expect(mockFetch.mock.calls[1][1]).toEqual(
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
    expect(mockFetch.mock.calls[1][1].body).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('should clear state and throw when the refresh attempt fails', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    window.localStorage.setItem('user', '{}');
    // Original request 401, and the cookie-based refresh also fails.
    mockFetch.mockResolvedValue({ ok: false, status: 401 });

    await expect(apiFetch('/subscriptions')).rejects.toThrow(
      'Session expired. Please log in again.',
    );

    expect(window.localStorage.getItem('token')).toBeNull();
    expect(window.localStorage.getItem('user')).toBeNull();
  });

  describe('login redirect after a failed refresh', () => {
    const realLocation = window.location;

    afterEach(() => {
      Object.defineProperty(window, 'location', {
        value: realLocation,
        writable: true,
        configurable: true,
      });
    });

    function stubLocation(pathname: string, search: string) {
      Object.defineProperty(window, 'location', {
        value: { pathname, search, href: '', protocol: 'http:' },
        writable: true,
        configurable: true,
      });
    }

    it.each([
      ['/subscriptions', '', '/login?redirect=%2Fsubscriptions'],
      ['/login', '?redirect=%2Fhousehold', '/login?redirect=%2Fhousehold'],
    ])(
      'sends the user on %s%s to %s',
      async (pathname, search, expected) => {
        stubLocation(pathname, search);
        window.localStorage.setItem('token', 'expired-jwt');
        mockFetch.mockResolvedValue({ ok: false, status: 401 });

        await expect(apiFetch('/subscriptions')).rejects.toThrow(
          'Session expired. Please log in again.',
        );

        expect(window.location.href).toBe(expected);
      },
    );
  });

  it('surfaces a real error on the retried request without logging out', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    window.localStorage.setItem('user', '{}');

    mockFetch
      // Original request → 401
      .mockResolvedValueOnce({ ok: false, status: 401 })
      // Refresh succeeds
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: 'new-jwt' }),
      })
      // Retry with the fresh token → a genuine server error
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ message: 'Internal Server Error' }),
      });

    // The real error surfaces verbatim — not relabeled as "Unauthorized".
    await expect(apiFetch('/subscriptions')).rejects.toThrow(
      'Internal Server Error',
    );

    // A server error after a successful refresh is NOT an expired session, so
    // auth state is preserved and the user is not redirected to /login.
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
    expect(window.localStorage.getItem('user')).toBe('{}');
  });

  it('surfaces a network failure on the retried request without logging out', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    window.localStorage.setItem('user', '{}');

    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: 'new-jwt' }),
      })
      // Retry fetch rejects (transient network blip)
      .mockRejectedValueOnce(new Error('Network request failed'));

    await expect(apiFetch('/subscriptions')).rejects.toThrow(
      'Network request failed',
    );

    expect(window.localStorage.getItem('token')).toBe('new-jwt');
    expect(window.localStorage.getItem('user')).toBe('{}');
  });

  it('surfaces a repeated 401 on the retried request without logging out', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    window.localStorage.setItem('user', '{}');

    mockFetch
      // Original request → 401
      .mockResolvedValueOnce({ ok: false, status: 401 })
      // Refresh succeeds
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: 'new-jwt' }),
      })
      // Retry with the fresh token STILL 401s (e.g. a server-state issue, not a
      // stale token) — surfaces verbatim rather than relabeling/looping.
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ message: 'Forbidden resource' }),
      });

    await expect(apiFetch('/subscriptions')).rejects.toThrow('Forbidden resource');

    // A 401 after a successful refresh is not treated as a dead session here,
    // so auth state is preserved (no clear/redirect).
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
    expect(window.localStorage.getItem('user')).toBe('{}');
  });

  it('returns undefined for a 204 on the retried request', async () => {
    window.localStorage.setItem('token', 'expired-jwt');

    mockFetch
      // Original request (e.g. a DELETE) → 401
      .mockResolvedValueOnce({ ok: false, status: 401 })
      // Refresh succeeds
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: 'new-jwt' }),
      })
      // Retry → 204 No Content (DELETE / change-password shape)
      .mockResolvedValueOnce({ ok: true, status: 204 });

    const result = await apiFetch('/subscriptions/123', { method: 'DELETE' });

    expect(result).toBeUndefined();
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
  });

  it('should only call refresh once for concurrent 401s', async () => {
    window.localStorage.setItem('token', 'expired-jwt');

    let refreshCallCount = 0;

    mockFetch.mockImplementation((url: string) => {
      if (url.includes('/auth/refresh')) {
        refreshCallCount++;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ access_token: 'new-jwt' }),
        });
      }
      // First calls return 401, retry calls return success
      if (
        mockFetch.mock.calls.filter(
          (c: string[]) => c[0] === url && !c[0].includes('/auth/refresh'),
        ).length <= 1
      ) {
        return Promise.resolve({ ok: false, status: 401 });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: 'ok' }),
      });
    });

    const [result1, result2] = await Promise.all([
      apiFetch('/subscriptions'),
      apiFetch('/users/me'),
    ]);

    expect(result1).toEqual({ data: 'ok' });
    expect(result2).toEqual({ data: 'ok' });
    // Refresh should have been called only once
    expect(refreshCallCount).toBe(1);
  });

  it('should throw with message from response body on non-ok', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ message: 'Validation failed' }),
    });

    await expect(apiFetch('/subscriptions')).rejects.toThrow(
      'Validation failed',
    );
  });

  it('should throw generic error when response body is not parseable', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.reject(new Error('not json')),
    });

    await expect(apiFetch('/subscriptions')).rejects.toThrow('API error: 500');
  });

  it('should return undefined for 204 No Content responses', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 204,
    });

    const result = await apiFetch('/subscriptions/123');

    expect(result).toBeUndefined();
  });

  it('should return parsed JSON for 200 responses', async () => {
    const data = { name: 'Netflix', cost: 15.99 };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(data),
    });

    const result = await apiFetch('/subscriptions');

    expect(result).toEqual(data);
  });

  describe('setAccessToken / clearStoredAuth', () => {
    it('setAccessToken stores the token in localStorage and the readable cookie', () => {
      setAccessToken('my-access-jwt');

      expect(window.localStorage.getItem('token')).toBe('my-access-jwt');
      expect(document.cookie).toContain('access_token=my-access-jwt');
    });

    it('clearStoredAuth removes the token, user, and access cookie', () => {
      window.localStorage.setItem('user', '{}');
      setAccessToken('my-access-jwt');
      expect(document.cookie).toContain('access_token=');

      clearStoredAuth();

      expect(window.localStorage.getItem('token')).toBeNull();
      expect(window.localStorage.getItem('user')).toBeNull();
      expect(document.cookie).not.toContain('access_token=my-access-jwt');
    });
  });

  it('should merge custom options with defaults', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });

    await apiFetch('/subscriptions', {
      method: 'POST',
      body: JSON.stringify({ name: 'test' }),
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'test' }),
      }),
    );
  });
});

describe('apiRequest', () => {
  const mockFetch = vi.fn();
  const realLocation = window.location;

  beforeEach(() => {
    mockFetch.mockReset();
    global.fetch = mockFetch;
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'location', {
      value: realLocation,
      writable: true,
      configurable: true,
    });
  });

  it('returns the ok Response without reading its body', async () => {
    window.localStorage.setItem('token', 'my-jwt');
    const res = new Response('a,b\r\n', { status: 200 });
    mockFetch.mockResolvedValue(res);

    const result = await apiRequest('/transactions/export.csv');

    expect(result).toBe(res);
    expect(result.bodyUsed).toBe(false);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/transactions\/export\.csv$/),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer my-jwt' }),
      }),
    );
  });

  it('refreshes once on a 401 and retries with the new token', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    const retried = new Response('a,b\r\n', { status: 200 });
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'new-jwt' }))
      .mockResolvedValueOnce(retried);

    const result = await apiRequest('/transactions/export.csv');

    expect(result).toBe(retried);
    expect(result.bodyUsed).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[1][0]).toMatch(/\/auth\/refresh$/);
    expect(mockFetch.mock.calls[2][0]).toBe(mockFetch.mock.calls[0][0]);
    expect(mockFetch.mock.calls[2][1].headers.Authorization).toBe('Bearer new-jwt');
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
  });

  it('clears auth and redirects to login when the refresh fails', async () => {
    Object.defineProperty(window, 'location', {
      value: { pathname: '/business', search: '', href: '', protocol: 'http:' },
      writable: true,
      configurable: true,
    });
    window.localStorage.setItem('token', 'expired-jwt');
    mockFetch.mockImplementation(async () => new Response(null, { status: 401 }));

    await expect(apiRequest('/transactions/export.csv')).rejects.toThrow(
      'Session expired. Please log in again.',
    );

    // The original request and the refresh. Nothing is retried.
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem('token')).toBeNull();
    expect(window.location.href).toBe('/login?redirect=%2Fbusiness');
  });

  it('throws the API message when the retry is not ok', async () => {
    window.localStorage.setItem('token', 'expired-jwt');
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'new-jwt' }))
      .mockResolvedValueOnce(
        Response.json({ message: 'Export is down' }, { status: 500 }),
      );

    await expect(apiRequest('/transactions/export.csv')).rejects.toThrow(
      'Export is down',
    );
    expect(window.localStorage.getItem('token')).toBe('new-jwt');
  });

  it('throws the status when an error body has no message', async () => {
    mockFetch.mockResolvedValue(new Response('oops', { status: 502 }));

    await expect(apiRequest('/transactions/export.csv')).rejects.toThrow(
      'API error: 502',
    );
  });
});
