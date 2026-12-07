import { describe, expect, it, vi } from 'vitest';

import type { EmergencyStopService } from '../apps/server/src/safety/emergency-stop-service.js';
import type { EmergencyUnlockService } from '../apps/server/src/safety/emergency-unlock-service.js';
import { createHttpApp } from '../apps/server/src/http/app.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';
const headers = {
  host,
  origin,
  cookie: '__Host-acc-session=valid',
  'x-csrf-token': 'valid',
};

describe('emergency HTTP API', () => {
  it('requires authentication, origin, and CSRF before emergency stop', async () => {
    const { app, stop } = createApp();
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/emergency-stop',
      headers: { host, origin, 'x-csrf-token': 'valid' },
      payload: { idempotencyKey: 'emergency_key_1234' },
    });
    const invalidCsrf = await app.inject({
      method: 'POST',
      url: '/api/emergency-stop',
      headers: { ...headers, 'x-csrf-token': 'invalid' },
      payload: { idempotencyKey: 'emergency_key_1234' },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(invalidCsrf.statusCode).toBe(403);
    expect(stop).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns only authenticated safe latch state', async () => {
    const { app } = createApp();
    const unauthenticated = await app.inject({
      method: 'GET',
      url: '/api/execution-gate',
      headers: { host },
    });
    const response = await app.inject({ method: 'GET', url: '/api/execution-gate', headers });
    expect(unauthenticated.statusCode).toBe(401);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'locked',
      generation: 2,
      reason: 'unclean_control_server_exit',
      emergencyStopAvailable: true,
    });
    expect(response.body).not.toContain('updatedAt');
    await app.close();
  });

  it('reauthorizes at action time and invokes bounded emergency semantics', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: true }));
    const { app, stop } = createApp({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url: '/api/emergency-stop',
      headers,
      payload: { idempotencyKey: 'emergency_key_1234' },
    });
    const request = stop.mock.calls[0]?.[0];
    expect(response.statusCode).toBe(200);
    expect(request).toMatchObject({
      authSessionId: 'auth_session_1234',
      idempotencyKey: 'emergency_key_1234',
      gracefulTimeoutMilliseconds: 500,
      forceTimeoutMilliseconds: 5_000,
    });
    expect(request?.authorize()).toBe(true);
    expect(authenticateToken).toHaveBeenCalledTimes(3);
    await app.close();
  });

  it('requires recent password and action-time reauthorization to unlock', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: false }));
    const { app, unlock } = createApp({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url: '/api/execution-gate/unlock',
      headers,
      payload: { idempotencyKey: 'unlock_key_123456', expectedGeneration: 2 },
    });
    const request = unlock.mock.calls[0]?.[0];
    expect(response.statusCode).toBe(200);
    expect(request?.recentPassword).toBe(false);
    expect(request?.authorize()).toBe(false);
    await app.close();
  });

  it('returns the exact safe reason when unlock is refused', async () => {
    const { app, unlock } = createApp();
    unlock.mockImplementationOnce(() => {
      throw new Error('Emergency unlock requires verified process exit.');
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/execution-gate/unlock',
      headers,
      payload: { idempotencyKey: 'unlock_key_123456', expectedGeneration: 2 },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { message: 'Emergency unlock requires verified process exit.' },
    });
    await app.close();
  });

  it('returns the unresolved-operation refusal reason', async () => {
    const { app, unlock } = createApp();
    unlock.mockImplementationOnce(() => {
      throw new Error('Emergency unlock refused: an emergency stop operation is unresolved.');
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/execution-gate/unlock',
      headers,
      payload: { idempotencyKey: 'unlock_key_123456', expectedGeneration: 2 },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: {
        message: 'Emergency unlock refused: an emergency stop operation is unresolved.',
      },
    });
    await app.close();
  });

  it('can register unlock and latch state without enabling emergency stop', async () => {
    const { app } = createApp({ includeStop: false });
    const unlock = await app.inject({
      method: 'POST',
      url: '/api/execution-gate/unlock',
      headers,
      payload: { idempotencyKey: 'unlock_key_123456', expectedGeneration: 2 },
    });
    const stop = await app.inject({
      method: 'POST',
      url: '/api/emergency-stop',
      headers,
      payload: { idempotencyKey: 'emergency_key_1234' },
    });
    expect(unlock.statusCode).toBe(200);
    expect(stop.statusCode).toBe(404);
    await app.close();
  });

  it('uses a reserved rate limit before invoking emergency services', async () => {
    const { app, stop } = createApp({ rateLimited: true });
    const response = await app.inject({
      method: 'POST',
      url: '/api/emergency-stop',
      headers,
      payload: { idempotencyKey: 'emergency_key_1234' },
    });
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('3');
    expect(stop).not.toHaveBeenCalled();
    await app.close();
  });
  it('denies collaborator authority before invoking the service or rate limiter', async () => {
    const { app, stop } = createApp({
      authenticateToken: () => ({
        id: 'collaborator_12345',
        recentPassword: true,
        role: 'COLLABORATOR',
      }),
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/emergency-stop',
        headers,
        payload: { idempotencyKey: 'fixture_emergency_key' },
      });
      expect(response.statusCode).toBe(403);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('reports attention required without leaking retained process identities', async () => {
    const { app, stop } = createApp();
    stop.mockResolvedValueOnce({
      status: 'attention_required',
      latchPersisted: true,
      replayed: false,
      targets: [
        {
          runtimeId: 'private_runtime_nonce',
          identity: {
            pid: 1234,
            startTime: '2026-11-05T00:00:00Z',
            executablePath: 'C:\\private\\agent.exe',
            runtimeNonce: 'private_runtime_nonce',
          },
          status: 'stop_failed',
          forced: true,
        },
      ],
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/emergency-stop',
        headers,
        payload: { idempotencyKey: 'fixture_emergency_key' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: 'attention_required',
        latchPersisted: true,
        executionLocked: true,
        targetCount: 1,
        stoppedCount: 0,
        forcedCount: 1,
        replayed: false,
      });
      expect(response.body).not.toMatch(/private|pid|startTime/u);
    } finally {
      await app.close();
    }
  });
});

function createApp(
  options: {
    authenticateToken?: () => {
      id: string;
      recentPassword: boolean;
      role?: 'OWNER' | 'COLLABORATOR';
    };
    includeStop?: boolean;
    rateLimited?: boolean;
  } = {},
) {
  const stop = vi.fn<EmergencyStopService['stop']>(() =>
    Promise.resolve({ status: 'stopped', latchPersisted: true, targets: [], replayed: false }),
  );
  const unlock = vi.fn<EmergencyUnlockService['unlock']>(() => ({
    locked: false,
    generation: 3,
    updatedAt: '2026-09-21T13:00:00.000Z',
  }));
  return {
    stop,
    unlock,
    app: createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_request, token) => token === 'valid',
      authenticateToken: (token) =>
        token === 'valid'
          ? (options.authenticateToken?.() ?? {
              id: 'auth_session_1234',
              recentPassword: true,
            })
          : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      emergencyApi: {
        ...(options.includeStop === false ? {} : { stop: { stop } }),
        unlock: { unlock },
        latch: {
          getLatch: () => ({
            locked: true,
            generation: 2,
            reason: 'unclean_control_server_exit',
            updatedAt: '2026-09-21T12:00:00.000Z',
          }),
        },
        rateLimit: () =>
          options.rateLimited === true
            ? { allowed: false, retryAfterSeconds: 3 }
            : { allowed: true, retryAfterSeconds: 0 },
      },
    }),
  };
}
