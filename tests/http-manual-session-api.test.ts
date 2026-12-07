import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = { host, cookie: '__Host-acc-session=valid' };

describe('manual-session HTTP API', () => {
  it.each(['grant', 'credential', 'missing-user'])(
    'does not disclose a native response after %s revocation',
    async (kind) => {
      let allowed = kind !== 'missing-user';
      let authenticated = true;
      const record = {
        id: 'session_12345678',
        projectId: 'project_12345678',
        adapterType: 'opencode',
        state: 'waiting' as const,
        controlStatus: 'normal' as const,
        retryCount: 0,
        createdAt: '2026-10-28T00:00:00.000Z',
        updatedAt: '2026-10-28T00:00:00.000Z',
        version: 1,
      };
      const get = vi.fn(() => {
        if (kind === 'credential') authenticated = false;
        else allowed = false;
        return Promise.resolve({
          session: record,
          messages: [{ id: 'private-message', role: 'assistant', text: 'project-private-result' }],
        });
      });
      const app = createHttpApp({
        allowedHosts: new Set([host]),
        allowedOrigins: new Set([origin]),
        validateCsrf: () => false,
        authenticateToken: () =>
          authenticated
            ? { id: 'auth_session_1', userId: 'user_1', recentPassword: true }
            : undefined,
        manualSessionApi: {
          sessions: { get },
          records: { get: () => record },
          users: {
            get: () =>
              kind === 'missing-user'
                ? undefined
                : {
                    id: 'user_1',
                    username: 'friend1',
                    role: 'COLLABORATOR',
                    enabled: true,
                    createdAt: record.createdAt,
                    credentialVersion: 1,
                    allowedProjectIds: [],
                  },
            canAccessProject: () => allowed,
          },
        },
      });
      try {
        const response = await app.inject({
          method: 'GET',
          url: '/api/sessions/session_12345678/manual-view',
          headers,
        });
        expect(response.statusCode).toBe(404);
        expect(response.body).not.toContain('project-private-result');
        if (kind === 'missing-user') expect(get).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );
  it('requires authentication and excludes native runtime identity', async () => {
    const get = vi.fn(() =>
      Promise.resolve({
        session: {
          id: 'session_12345678',
          projectId: 'project_12345678',
          adapterType: 'opencode',
          modelId: 'acc-balanced',
          state: 'waiting' as const,
          controlStatus: 'normal' as const,
          nativeSessionId: 'native_secret',
          processIdentity: {
            pid: 1234,
            startTime: '2026-09-26T15:00:00.000Z',
            executablePath: String.raw`F:\Secret\opencode.exe`,
            runtimeNonce: 'runtime_secret_123456',
          },
          retryCount: 0,
          createdAt: '2026-09-26T15:00:00.000Z',
          updatedAt: '2026-09-26T15:00:00.000Z',
          version: 4,
        },
        messages: [{ id: 'message_1', role: 'assistant', text: 'Ready.' }],
        latestPrompt: {
          id: 'prompt_1234567890123456',
          sessionId: 'session_12345678',
          state: 'failed' as const,
          errorCode: 'native_session_error' as const,
          createdAt: '2026-09-26T15:01:00.000Z',
          failedAt: '2026-09-26T15:01:02.000Z',
          updatedAt: '2026-09-26T15:01:02.000Z',
          version: 3,
        },
      }),
    );
    const app = createHttpApp({
      allowedHosts: new Set([host]),
      allowedOrigins: new Set([origin]),
      validateCsrf: () => false,
      authenticateToken: (token) =>
        token === 'valid' ? { id: 'auth_session_1', recentPassword: true } : undefined,
      publicApiPaths: new Set(['/api/auth/login']),
      manualSessionApi: { sessions: { get } },
    });
    const denied = await app.inject({
      method: 'GET',
      url: '/api/sessions/session_12345678/manual-view',
      headers: { host },
    });
    expect(denied.statusCode).toBe(401);
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/session_12345678/manual-view',
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      session: {
        modelId: 'acc-balanced',
        configuredNativeModel: 'omniroute/cx/gpt-5.6-sol-medium',
      },
      messages: [{ text: 'Ready.' }],
      latestPrompt: { state: 'failed', errorCode: 'native_session_error' },
    });
    expect(response.body).not.toContain('native_secret');
    expect(response.body).not.toContain('runtime_secret');
    expect(response.body).not.toContain('opencode.exe');
    expect(response.body).not.toContain('nativeUserMessageId');
    expect(response.body).not.toContain('nativeAssistantMessageId');
    await app.close();
  });
});
