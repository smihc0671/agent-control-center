import { describe, expect, it, vi } from 'vitest';
import { createHttpApp } from '../apps/server/src/http/app.js';
import {
  PromptMutationError,
  type PromptMutationService,
} from '../apps/server/src/sessions/prompt-mutation-service.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = { host, origin, cookie: '__Host-acc-session=valid', 'x-csrf-token': 'valid' };
const payload = {
  projectId: 'project_12345678',
  text: 'Review this change.',
  idempotencyKey: 'prompt_key_123456',
  disposable: true,
};

describe('prompt HTTP API', () => {
  it('requires authentication, Origin, and CSRF', async () => {
    const { app, send } = appFixture();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_12345678/prompts',
          headers: { host, origin, 'x-csrf-token': 'valid' },
          payload,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/session_12345678/prompts',
          headers: { ...headers, 'x-csrf-token': 'bad' },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(send).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes bounded fields and action-time authorization', async () => {
    const authenticateToken = vi.fn(() => ({ id: 'auth_session_1234', recentPassword: false }));
    const { app, send } = appFixture({ authenticateToken });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session_12345678/prompts',
      headers,
      payload,
      remoteAddress: '100.64.0.2',
    });
    expect(response.statusCode).toBe(202);
    const request = send.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      sessionId: 'session_12345678',
      projectId: payload.projectId,
      text: payload.text,
      localhost: true,
    });
    expect(request?.authorize()).toBe(true);
    expect(authenticateToken).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('maps typed failures to bounded envelopes', async () => {
    const { app } = appFixture({
      error: new PromptMutationError('conflict', 'Session is not eligible for a prompt.'),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session_12345678/prompts',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'conflict' } });
    await app.close();
  });
});

function appFixture(
  options: {
    authenticateToken?: () => { id: string; recentPassword: boolean };
    error?: Error;
  } = {},
) {
  const send = vi.fn<PromptMutationService['send']>(() =>
    options.error === undefined
      ? Promise.resolve({
          promptId: 'prompt_1234567890123456',
          sessionId: 'session_12345678',
          sentAt: '2026-09-21T16:00:00.010Z',
          acceptedAt: '2026-09-21T16:00:00.020Z',
          replayed: false,
        })
      : Promise.reject(options.error),
  );
  return {
    send,
    app: createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: (_request, token) => token === 'valid',
      authenticateToken: (token) =>
        token === 'valid'
          ? (options.authenticateToken?.() ?? { id: 'auth_session_1234', recentPassword: false })
          : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      promptApi: { prompts: { send } },
    }),
  };
}
