import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';
const csrf = 'login_csrf_fixture';

describe('browser authentication API', () => {
  it('requires same-origin CSRF before verifying a password', async () => {
    const { app, credentials } = createApp();
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin },
      payload: { password: 'fixture-password-value' },
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(credentials.verifyPassword).not.toHaveBeenCalled();
    await app.close();
  });

  it('bootstraps CSRF and creates a secure cookie without returning its token', async () => {
    const { app, sessions } = createApp();
    const bootstrap = await app.inject({
      method: 'GET',
      url: '/api/auth/bootstrap',
      headers: { host },
    });
    expect(bootstrap.json()).toEqual({ csrfToken: csrf });

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin, 'x-csrf-token': csrf },
      payload: { password: 'fixture-password-value' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['set-cookie']).toContain('HttpOnly');
    expect(response.json()).toMatchObject({ authenticated: true, csrfToken: 'session_csrf' });
    expect(JSON.stringify(response.json())).not.toContain('cookie_token');
    expect(sessions.create).toHaveBeenCalledWith(4);
    await app.close();
  });

  it('returns generic failures, rate limits, reports session state, and revokes logout', async () => {
    const first = createApp({ passwordAccepted: false });
    const denied = await first.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin, 'x-csrf-token': csrf },
      payload: { password: 'wrong-password-value' },
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ error: { code: 'invalid_credentials' } });
    await first.app.close();

    const limited = createApp({ allowed: false });
    const throttled = await limited.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin, 'x-csrf-token': csrf },
      payload: { password: 'fixture-password-value' },
    });
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['retry-after']).toBe('30');
    await limited.app.close();

    const active = createApp();
    const session = await active.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host, cookie: '__Host-acc-session=valid' },
    });
    expect(session.json()).toEqual({
      authenticated: true,
      csrfToken: 'refreshed_session_csrf',
      recentPassword: true,
    });
    const logout = await active.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        host,
        origin,
        cookie: '__Host-acc-session=valid',
        'x-csrf-token': csrf,
      },
    });
    expect(logout.statusCode).toBe(200);
    expect(active.sessions.revoke).toHaveBeenCalledWith('auth_session_1');
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');
    await active.app.close();
  });
});

function createApp(options: { passwordAccepted?: boolean; allowed?: boolean } = {}) {
  const credentials = {
    verifyPassword: vi.fn(() => Promise.resolve(options.passwordAccepted ?? true)),
  };
  const sessions = {
    create: vi.fn(() => ({
      id: 'auth_session_new',
      token: 'cookie_token',
      csrfToken: 'session_csrf',
      cookie: '__Host-acc-session=cookie_token; Path=/; HttpOnly; Secure; SameSite=Strict',
      createdAt: '2026-09-22T00:00:00.000Z',
      lastSeenAt: '2026-09-22T00:00:00.000Z',
      idleExpiresAt: '2026-09-22T00:30:00.000Z',
      absoluteExpiresAt: '2026-09-23T00:00:00.000Z',
    })),
    revoke: vi.fn(),
    issueCsrfToken: vi.fn(() => 'refreshed_session_csrf'),
    clearCookie: vi.fn(
      () => '__Host-acc-session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict',
    ),
  };
  const app = createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    validateCsrf: (_request, token) => token === csrf,
    authenticateToken: (token) =>
      token === 'valid' ? { id: 'auth_session_1', recentPassword: true } : undefined,
    publicApiPaths: new Set(['/api/auth/bootstrap', '/api/auth/login']),
    authApi: {
      credentials,
      sessions,
      credentialVersion: () => 4,
      loginCsrfToken: () => csrf,
      rateLimit: () => ({ allowed: options.allowed ?? true, retryAfterSeconds: 30 }),
    },
  });
  return { app, credentials, sessions };
}
