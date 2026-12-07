import { describe, expect, it } from 'vitest';
import { createHttpApp } from '../apps/server/src/http/app.js';

describe('new-generation startup maintenance admission', () => {
  it('blocks state-changing routes before services while preserving auth, reads and emergency stop', async () => {
    const app = createHttpApp({
      allowedHosts: new Set(['fixture.test.ts.net']),
      allowedOrigins: new Set(['https://fixture.test.ts.net']),
      authenticateToken: (token) =>
        token === 'fixture' ? { id: 'auth_fixture', recentPassword: true } : undefined,
      validateCsrf: () => true,
      maintenanceHeld: true,
    });
    let mutations = 0;
    app.post('/api/fixture-work', () => {
      mutations++;
      return { ok: true };
    });
    app.post('/api/emergency-stop', () => ({ emergency: 'fixture-only' }));
    const headers = {
      host: 'fixture.test.ts.net',
      origin: 'https://fixture.test.ts.net',
      cookie: '__Host-acc-session=fixture',
      'x-csrf-token': 'fixture-csrf',
    };
    try {
      expect(
        (await app.inject({ method: 'POST', url: '/api/fixture-work', headers })).statusCode,
      ).toBe(503);
      expect(
        (await app.inject({ method: 'POST', url: '/api/test-mutation', headers })).statusCode,
      ).toBe(503);
      expect(
        (await app.inject({ method: 'POST', url: '/api/execution-gate/unlock', headers }))
          .statusCode,
      ).toBe(503);
      expect(mutations).toBe(0);
      expect((await app.inject({ method: 'GET', url: '/api/events', headers })).statusCode).toBe(
        200,
      );
      expect(
        (await app.inject({ method: 'POST', url: '/api/emergency-stop', headers })).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/fixture-work',
            headers: { ...headers, cookie: '' },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/emergency-stop',
            headers: { ...headers, origin: 'https://hostile.invalid' },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });
});
