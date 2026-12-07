import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';
import type { ProjectService } from '../apps/server/src/projects/project-service.js';
import type { ProjectCreationService } from '../apps/server/src/projects/project-creation-service.js';

const host = 'control.example.ts.net';
const origin = 'https://control.example.ts.net';
const headers = {
  host,
  origin,
  cookie: '__Host-acc-session=valid',
  'x-csrf-token': 'valid',
};

describe('project registration API', () => {
  it('creates a name-only project without accepting a browser path', async () => {
    const createProject = vi.fn<ProjectCreationService['create']>(() =>
      Promise.resolve({
        id: 'project_new',
        displayName: 'RemoteTestApp',
        userPath: String.raw`F:\Projects\RemoteTestApp`,
        canonicalRoot: String.raw`F:\Projects\RemoteTestApp`,
        allowedRoot: String.raw`F:\Projects\RemoteTestApp`,
        rootIdentity: {
          canonicalPath: String.raw`F:\Projects\RemoteTestApp`,
          volumeSerial: 1,
          fileId: '1:3',
        },
        enabledAdapters: ['opencode'],
        version: 1,
      }),
    );
    const app = createApp(vi.fn(), createProject);
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects/create',
      headers,
      payload: { name: 'RemoteTestApp', path: String.raw`C:\Windows` },
    });
    expect(response.statusCode).toBe(201);
    expect(createProject).toHaveBeenCalledWith(
      expect.objectContaining({ authorized: true, name: 'RemoteTestApp' }),
    );
    expect(createProject.mock.calls[0]?.[0]).not.toHaveProperty('path');
    await app.close();
  });

  it('registers only the fixed adapter and returns product fields', async () => {
    const create = vi.fn(() =>
      Promise.resolve({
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
      }),
    );
    const app = createApp(create);
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: {
        displayName: 'Fixture',
        path: String.raw`F:\Projects\Fixture`,
        enabledAdapters: ['hostile'],
      },
    });
    expect(response.statusCode).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ enabledAdapters: ['opencode'] }));
    expect(JSON.stringify(response.json())).not.toContain('fileId');
    await app.close();
  });

  it('returns field errors and does not disclose path validator details', async () => {
    const create = vi.fn(() => Promise.reject(new Error('device path secret validator detail')));
    const app = createApp(create);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: { displayName: '', path: '' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      error: {
        fields: {
          displayName: 'Enter a name between 1 and 100 characters.',
          path: 'Enter an existing local project path.',
        },
      },
    });
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: { displayName: 'Fixture', path: String.raw`\\device\unsafe` },
    });
    expect(rejected.statusCode).toBe(400);
    expect(JSON.stringify(rejected.json())).not.toContain('secret');
    await app.close();
  });
});

function createApp(
  create: ProjectService['create'],
  createProject: ProjectCreationService['create'] = vi.fn(),
) {
  return createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    validateCsrf: (_request, token) => token === 'valid',
    authenticateToken: (token) =>
      token === 'valid' ? { id: 'auth_1', recentPassword: true } : undefined,
    publicApiPaths: new Set(['/api/auth/login']),
    projectApi: {
      projects: { create },
      creation: { create: createProject, root: () => String.raw`F:\Projects` },
    },
  });
}
