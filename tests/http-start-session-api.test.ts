import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';
import {
  StartSessionError,
  type StartSessionService,
} from '../apps/server/src/sessions/start-session-service.js';

const origin = 'https://control.example.ts.net';
const host = 'control.example.ts.net';
const headers = {
  host,
  origin,
  cookie: '__Host-acc-session=valid',
  'x-csrf-token': 'valid',
};
const payload = {
  projectId: 'project_12345678',
  idempotencyKey: 'start_key_123456',
  disposable: true,
  modelChoice: 'auto',
  firstPrompt: 'Add a unit test for the parser.',
};

describe('start-session HTTP API', () => {
  it('requires authentication, Origin, and CSRF before invoking the service', async () => {
    const { app, start } = createApp();
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { host, origin, 'x-csrf-token': 'valid' },
      payload,
    });
    const invalidCsrf = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { ...headers, 'x-csrf-token': 'invalid' },
      payload,
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(invalidCsrf.statusCode).toBe(403);
    expect(start).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes bounded product fields, localhost state, and action-time authorization', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: false }));
    const { app, start } = createApp({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload,
      remoteAddress: '100.64.0.2',
    });
    const request = start.mock.calls[0]?.[0];
    expect(response.statusCode).toBe(201);
    expect(request).toMatchObject({
      projectId: payload.projectId,
      idempotencyKey: payload.idempotencyKey,
      disposable: true,
      modelChoice: 'auto',
      firstPrompt: 'Add a unit test for the parser.',
      localhost: true,
      authSessionId: 'auth_session_1234',
    });
    expect(request?.authorize()).toBe(true);
    expect(authenticateToken).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(response.json())).not.toContain('native_session');
    expect(JSON.stringify(response.json())).not.toContain('runtimeNonce');
    expect(response.json()).toMatchObject({
      session: {
        modelId: 'acc-strong',
        configuredNativeModel: 'omniroute/cx/gpt-5.6-sol-high',
      },
    });
    await app.close();
  });

  it('maps safe typed failures without leaking service details', async () => {
    const { app } = createApp({
      error: new StartSessionError(
        'resource_unavailable',
        'Resource admission denied session start.',
      ),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: 'resource_unavailable', message: 'Resource admission denied session start.' },
    });
    await app.close();
  });

  it('passes missing selector fields to backend validation rather than inventing defaults', async () => {
    const { app, start } = createApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: payload.projectId,
        idempotencyKey: payload.idempotencyKey,
        disposable: payload.disposable,
      },
    });
    expect(response.statusCode).toBe(201);
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      modelChoice: undefined,
      firstPrompt: undefined,
    });
    await app.close();
  });
});

function createApp(
  options: {
    authenticateToken?: () => { id: string; recentPassword: boolean };
    error?: Error;
  } = {},
) {
  const start = vi.fn<StartSessionService['start']>(() => {
    if (options.error !== undefined) return Promise.reject(options.error);
    return Promise.resolve({
      replayed: false,
      firstPrompt: {
        promptId: 'prompt_1234567890',
        sentAt: '2026-09-21T15:00:00.000Z',
        acceptedAt: '2026-09-21T15:00:00.000Z',
      },
      session: {
        id: 'session_1234567890',
        projectId: 'project_12345678',
        adapterType: 'opencode',
        modelId: 'acc-strong',
        state: 'running',
        controlStatus: 'normal',
        nativeSessionId: 'native_session_secret',
        processIdentity: {
          pid: 1234,
          startTime: '2026-09-21T15:00:00.000Z',
          executablePath: String.raw`F:\Tools\opencode.exe`,
          runtimeNonce: 'runtime_nonce_secret',
        },
        retryCount: 0,
        createdAt: '2026-09-21T15:00:00.000Z',
        updatedAt: '2026-09-21T15:00:00.000Z',
        version: 3,
      },
    });
  });
  return {
    start,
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
      startSessionApi: { sessions: { start } },
    }),
  };
}
