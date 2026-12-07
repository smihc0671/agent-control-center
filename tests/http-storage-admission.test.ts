import { describe, expect, it, vi } from 'vitest';
import { createHttpApp } from '../apps/server/src/http/app.js';
import type { EmergencyStopService } from '../apps/server/src/safety/emergency-stop-service.js';

const host = 'control.example.ts.net',
  origin = `https://${host}`;
const headers = { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' };
describe('authenticated storage admission and emergency exemption', () => {
  it('blocks ordinary mutations and unlock while preserving authenticated reads and emergency stop', async () => {
    const stop = vi.fn<EmergencyStopService['stop']>(() =>
      Promise.resolve({ status: 'stopped', latchPersisted: false, targets: [], replayed: false }),
    );
    const unlock = vi.fn(() => ({
      locked: false,
      generation: 3,
      updatedAt: new Date().toISOString(),
    }));
    const checkStorage = vi.fn(() => Promise.resolve(false));
    const app = createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_r, t) => t === 'valid',
      authenticateToken: (token) =>
        token === 'valid'
          ? { id: 'owner_auth_123456', role: 'OWNER', recentPassword: true }
          : undefined,
      storage: {
        checkStorage,
        snapshot: () => ({ status: 'blocked', reason: 'storage_write_failed' }),
      },
      emergencyApi: {
        stop: { stop },
        unlock: { unlock },
        latch: {
          getLatch: () => ({ locked: true, generation: 2, updatedAt: new Date().toISOString() }),
        },
        rateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }),
      },
    });
    try {
      for (const url of ['/api/test-mutation', '/api/execution-gate/unlock']) {
        const reply = await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { expectedGeneration: 2, idempotencyKey: 'fixture_key_123456' },
        });
        expect(reply.statusCode).toBe(503);
        expect(reply.json()).toMatchObject({ error: { code: 'storage_unavailable' } });
      }
      expect(unlock).not.toHaveBeenCalled();
      expect(
        (await app.inject({ method: 'GET', url: '/api/host/storage', headers })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/api/host/storage', headers: { host } }))
          .statusCode,
      ).toBe(401);
      const stopped = await app.inject({
        method: 'POST',
        url: '/api/emergency-stop',
        headers,
        payload: { idempotencyKey: 'fixture_key_123456' },
      });
      expect(stopped.statusCode).toBe(200);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stopped.json()).toMatchObject({ executionLocked: true, latchPersisted: false });
      const unauthorized = await app.inject({
        method: 'POST',
        url: '/api/emergency-stop',
        headers: { host, origin },
        payload: {},
      });
      expect(unauthorized.statusCode).toBe(403);
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
