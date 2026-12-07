import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';
import {
  StopSessionError,
  type StopSessionService,
} from '../apps/server/src/sessions/stop-session-service.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' };
const payload = {
  projectId: 'project_12345678',
  expectedVersion: 3,
  idempotencyKey: 'stop_key_12345678',
};

describe('stop-session HTTP API', () => {
  it('requires authentication, Origin, and CSRF', async () => {
    const { app, stop } = appFixture();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_12345678/stop',
          headers: { host, origin, 'x-csrf-token': 'valid' },
          payload,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_12345678/stop',
          headers: { ...headers, 'x-csrf-token': 'bad' },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(stop).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes only product identity, fixed timeouts, and action-time authorization', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: false }));
    const { app, stop } = appFixture({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session_12345678/stop',
      headers,
      payload: { ...payload, runtimeId: 'attacker', forceTimeoutMilliseconds: 0 },
    });
    expect(response.statusCode).toBe(200);
    const request = stop.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      sessionId: 'session_12345678',
      projectId: payload.projectId,
      expectedVersion: payload.expectedVersion,
      gracefulTimeoutMilliseconds: 5_000,
      forceTimeoutMilliseconds: 5_000,
    });
    expect(request).not.toHaveProperty('runtimeId');
    expect(request?.authorize()).toBe(true);
    expect(authenticateToken).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(response.json())).not.toMatch(/native|runtimeNonce|password|executable/u);
    expect(response.json()).toMatchObject({
      session: {
        modelId: 'acc-balanced',
        configuredNativeModel: 'omniroute/cx/gpt-5.6-sol-medium',
      },
    });
    await app.close();
  });

  it('maps conflicts and stop_failed without leaking internals', async () => {
    const conflict = appFixture({
      error: new StopSessionError('conflict', 'Session stop request is stale.'),
    });
    expect(
      (
        await conflict.app.inject({
          method: 'POST',
          url: '/api/sessions/session_12345678/stop',
          headers,
          payload,
        })
      ).statusCode,
    ).toBe(409);
    await conflict.app.close();

    const failed = appFixture({ status: 'stop_failed' });
    const response = await failed.app.inject({
      method: 'POST',
      url: '/api/sessions/session_12345678/stop',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'stop_failed',
      session: { state: 'running', controlStatus: 'stop_failed' },
    });
    await failed.app.close();
  });
});

function appFixture(
  options: {
    authenticateToken?: () => { id: string; recentPassword: boolean };
    error?: Error;
    status?: 'stopped' | 'stop_failed';
  } = {},
) {
  const status = options.status ?? 'stopped';
  const stop = vi.fn<StopSessionService['stop']>(() => {
    if (options.error !== undefined) return Promise.reject(options.error);
    return Promise.resolve({
      session: {
        id: 'session_12345678',
        projectId: 'project_12345678',
        adapterType: 'opencode',
        modelId: 'acc-balanced',
        state: status === 'stopped' ? 'stopped' : 'running',
        controlStatus: status === 'stopped' ? 'normal' : 'stop_failed',
        nativeSessionId: 'native_secret',
        processIdentity: {
          pid: 1234,
          startTime: '2026-09-21T17:00:00.000Z',
          executablePath: String.raw`F:\Tools\opencode.exe`,
          runtimeNonce: 'runtime_secret_123456',
        },
        retryCount: 0,
        createdAt: '2026-09-21T17:00:00.000Z',
        updatedAt: '2026-09-21T17:00:00.000Z',
        version: 5,
      },
      status,
      forced: status === 'stop_failed',
      replayed: false,
      latchLocked: status === 'stop_failed',
    });
  });
  return {
    stop,
    app: createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_request, token) => token === 'valid',
      authenticateToken: (token) =>
        token === 'valid'
          ? (options.authenticateToken?.() ?? {
              id: 'auth_session_1234',
              recentPassword: false,
            })
          : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      stopSessionApi: { sessions: { stop } },
    }),
  };
}
