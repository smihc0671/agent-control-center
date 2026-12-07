import { describe, expect, it } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';

describe('HTTP authentication boundary', () => {
  it.each([
    ['API', 'GET', '/api/events'],
    ['mutation', 'POST', '/api/test-mutation'],
  ])('denies unauthenticated %s access', async (_name, method, url) => {
    const app = createApp();
    const response = await app.inject({
      method: method as 'GET' | 'POST',
      url,
      headers: { host, origin, 'x-csrf-token': 'valid' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
    await app.close();
  });

  it('accepts an authenticated API and SSE request', async () => {
    const app = createApp();
    const headers = { host, cookie: '__Host-acc-session=valid' };
    const api = await app.inject({ method: 'GET', url: '/api/events', headers });
    expect(api.statusCode).toBe(200);
    expect(api.json()).toMatchObject({ sessionId: 'session_12345678' });
    await app.close();
  });

  it('allows only the explicit login API without a session', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin, 'x-csrf-token': 'valid' },
    });
    expect(response.statusCode).toBe(200);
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
