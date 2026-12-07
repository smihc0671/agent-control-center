import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';
import {
  DeleteSessionError,
  type DeleteSessionService,
} from '../apps/server/src/sessions/delete-session-service.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' };
const payload = { projectId: 'project_1', expectedVersion: 2 };

describe('delete-session HTTP API', () => {
  it('requires authentication and CSRF', async () => {
    const { app, remove } = fixture();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_old/delete',
          headers: { host, origin, 'x-csrf-token': 'valid' },
          payload,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_old/delete',
          headers: { ...headers, 'x-csrf-token': 'bad' },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(remove).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes only product identity and returns a bounded result', async () => {
    const { app, remove } = fixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session_old/delete',
      headers,
      payload: { ...payload, runtimeNonce: 'attacker', path: String.raw`C:\Windows` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sessionId: 'session_old', status: 'deleted' });
    expect(remove.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'session_old',
      projectId: 'project_1',
      expectedVersion: 2,
    });
    expect(remove.mock.calls[0]?.[0]).not.toHaveProperty('runtimeNonce');
    await app.close();
  });

  it.each([
    ['not_found', 404],
    ['conflict', 409],
  ] as const)('maps %s safely', async (code, status) => {
    const { app } = fixture(new DeleteSessionError(code, 'Safe bounded failure.'));
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session_old/delete',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code, message: 'Safe bounded failure.' } });
    await app.close();
  });
});

function fixture(error?: Error) {
  const remove = vi.fn<DeleteSessionService['delete']>(() =>
    error === undefined ? Promise.resolve({ sessionId: 'session_old' }) : Promise.reject(error),
  );
  return {
    remove,
    app: createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_request, token) => token === 'valid',
      authenticateToken: (token) =>
        token === 'valid' ? { id: 'auth_session_1234', recentPassword: false } : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      deleteSessionApi: { sessions: { delete: remove } },
    }),
  };
}
