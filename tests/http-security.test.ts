import { describe, expect, it } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';

describe('HTTP request security', () => {
  it('sets restrictive response headers', async () => {
    const app = createApp();
    const response = await app.inject({ method: 'GET', url: '/health', headers: { host } });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it.each([
    {
      name: 'wrong host',
      headers: { host: 'hostile.invalid', origin, 'x-csrf-token': 'valid' },
      status: 400,
    },
    {
      name: 'wrong origin',
      headers: { host, origin: 'https://hostile.invalid', 'x-csrf-token': 'valid' },
      status: 403,
    },
    { name: 'missing origin', headers: { host, 'x-csrf-token': 'valid' }, status: 403 },
    { name: 'missing CSRF', headers: { host, origin }, status: 403 },
  ])('rejects $name', async ({ headers, status }) => {
    const app = createApp();
    const response = await app.inject({ method: 'POST', url: '/api/test-mutation', headers });
    expect(response.statusCode).toBe(status);
    await app.close();
  });

  it('accepts a same-origin mutation with a valid CSRF token', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test-mutation',
      headers: { host, origin, 'x-csrf-token': 'valid', cookie: '__Host-acc-session=valid' },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it('rejects a request body over the configured limit', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test-mutation',
      headers: {
        host,
        origin,
        'x-csrf-token': 'valid',
        'content-type': 'application/json',
        cookie: '__Host-acc-session=valid',
      },
      payload: { value: 'x'.repeat(70 * 1024) },
    });
    expect(response.statusCode).toBe(413);
    await app.close();
  });
});

function createApp() {
  return createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    validateCsrf: (_request, token) => token === 'valid',
    authenticateToken: (token) =>
      token === 'valid' ? { id: 'session_12345678', recentPassword: true } : undefined,
    publicApiPaths: new Set(['/api/auth/login']),
  });
}
