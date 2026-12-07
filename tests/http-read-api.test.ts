import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = { host, cookie: '__Host-acc-session=valid' };
const project = {
  id: 'project_1',
  displayName: 'Fixture',
  userPath: String.raw`F:\Projects\Fixture`,
  canonicalRoot: String.raw`F:\Projects\Fixture`,
  allowedRoot: String.raw`F:\Projects\Fixture`,
  rootIdentity: {
    canonicalPath: String.raw`F:\Projects\Fixture`,
    volumeSerial: 1,
    fileId: '1:2',
  },
  enabledAdapters: ['opencode'],
  version: 1,
};
const session = {
  id: 'session_1',
  projectId: 'project_1',
  adapterType: 'opencode',
  modelId: 'acc-balanced',
  state: 'waiting' as const,
  controlStatus: 'normal' as const,
  nativeSessionId: 'native_secret_handle',
  processIdentity: {
    pid: 1234,
    startTime: '2026-09-21T00:00:00.000Z',
    executablePath: String.raw`F:\Secret\opencode.exe`,
    runtimeNonce: 'runtime_secret_nonce',
  },
  retryCount: 0,
  createdAt: '2026-09-21T00:00:00.000Z',
  updatedAt: '2026-09-21T00:00:00.000Z',
  version: 1,
};
const approval = {
  id: 'approval_1',
  sessionId: session.id,
  nativeId: 'native_permission_private',
  action: 'read',
  resources: ['src/example.ts'],
  risk: 'elevated' as const,
  policyEffect: 'ask' as const,
  state: 'pending' as const,
  nativeDelivery: 'unknown' as const,
  createdAt: '2026-11-05T17:00:00.000Z',
  updatedAt: '2026-11-05T17:00:01.000Z',
  expiresAt: '2026-11-05T17:05:00.000Z',
  version: 2,
};

describe('authenticated read API', () => {
  it.each([
    '/api/projects',
    '/api/projects/project_1',
    '/api/sessions',
    '/api/sessions/session_1',
    '/api/sessions/session_1/approvals',
    '/api/host/metrics',
    '/api/integrations/omniroute/summary',
  ])('denies unauthenticated access to %s', async (url) => {
    const app = createApp();
    const response = await app.inject({ method: 'GET', url, headers: { host } });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('lists and reads bounded project product fields', async () => {
    const app = createApp();
    const list = await app.inject({ method: 'GET', url: '/api/projects', headers });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({
      projects: [
        {
          id: 'project_1',
          displayName: 'Fixture',
          path: project.canonicalRoot,
          enabledAdapters: ['opencode'],
          version: 1,
        },
      ],
    });
    const detail = await app.inject({ method: 'GET', url: '/api/projects/project_1', headers });
    expect(detail.statusCode).toBe(200);
    expect(JSON.stringify(detail.json())).not.toContain('fileId');
    await app.close();
  });

  it('never exposes native or process identity through session responses', async () => {
    const app = createApp();
    const list = await app.inject({ method: 'GET', url: '/api/sessions', headers });
    const detail = await app.inject({ method: 'GET', url: '/api/sessions/session_1', headers });
    expect(list.statusCode).toBe(200);
    expect(detail.statusCode).toBe(200);
    for (const response of [list, detail]) {
      const body = JSON.stringify(response.json());
      expect(body).not.toContain('native_secret_handle');
      expect(body).not.toContain('runtime_secret_nonce');
      expect(body).not.toContain('opencode.exe');
      expect(body).not.toContain('1234');
    }
    expect(detail.json()).toMatchObject({
      id: 'session_1',
      projectId: 'project_1',
      state: 'waiting',
      controlStatus: 'normal',
      modelId: 'acc-balanced',
      configuredNativeModel: 'omniroute/cx/gpt-5.6-sol-medium',
    });
    await app.close();
  });

  it('returns bounded 400 and 404 errors without leaking repository errors', async () => {
    const app = createApp();
    const invalid = await app.inject({ method: 'GET', url: '/api/sessions/%20', headers });
    expect(invalid.statusCode).toBe(400);
    const missing = await app.inject({ method: 'GET', url: '/api/projects/missing', headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      error: { code: 'not_found', message: 'Project was not found.' },
    });
    await app.close();
  });
  it('exposes decision safety metadata without the private native permission handle', async () => {
    const app = createApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/sessions/${session.id}/approvals`,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        approvals: [
          {
            id: approval.id,
            sessionId: session.id,
            action: 'read',
            resources: ['src/example.ts'],
            risk: 'elevated',
            policyEffect: 'ask',
            state: 'pending',
            nativeDelivery: 'unknown',
            createdAt: approval.createdAt,
            expiresAt: approval.expiresAt,
            version: 2,
          },
        ],
      });
      expect(response.body).not.toContain(approval.nativeId);
      expect(response.body).not.toContain('updatedAt');
    } finally {
      await app.close();
    }
  });

  it('reports metrics unavailable without inventing zero values', async () => {
    const app = createApp();
    const response = await app.inject({ method: 'GET', url: '/api/host/metrics', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      stale: true,
      host: {},
      ownedProcesses: {},
      pressure: {
        allowed: false,
        level: 'unavailable',
        reasons: ['Resource sample is unavailable or stale.'],
      },
    });
    expect(response.body).not.toContain(':0');
    await app.close();
  });

  it('reports OmniRoute unavailable without inventing telemetry', async () => {
    const app = createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/integrations/omniroute/summary',
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      availability: 'unavailable',
      healthy: false,
      scope: 'host_day_aggregate',
    });
    expect(response.body).not.toMatch(/requestCount|inputTokens|outputTokens|quota/u);
    await app.close();
  });
});

function createApp() {
  return createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    validateCsrf: (_request, token) => token === 'valid',
    authenticateToken: (token) =>
      token === 'valid' ? { id: 'auth_session_1', recentPassword: true } : undefined,
    publicApiPaths: new Set(['/api/auth/login']),
    readApi: {
      approvals: { listPending: () => [approval] },
      projects: {
        list: vi.fn(() => [project]),
        getRequired: vi.fn((id: string) => {
          if (id !== project.id) throw new Error('sensitive repository detail');
          return project;
        }),
      },
      sessions: {
        list: vi.fn(() => [session]),
        get: vi.fn((id: string) => (id === session.id ? session : undefined)),
      },
    },
  });
}
