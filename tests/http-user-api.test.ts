import { describe, expect, it, vi } from 'vitest';

import { createHttpApp } from '../apps/server/src/http/app.js';

const host = 'acc.example.ts.net';
const origin = `https://${host}`;
const headers = {
  host,
  origin,
  cookie: '__Host-acc-session=valid',
  'x-csrf-token': 'valid',
};

describe('user administration API', () => {
  it('allows the owner to list and create a collaborator without exposing a hash', async () => {
    const createCollaborator = vi.fn(() => Promise.resolve(user));
    const app = createApp('OWNER', { createCollaborator });
    const listed = await app.inject({ method: 'GET', url: '/api/users', headers });
    const created = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers,
      payload: {
        username: 'friend1',
        password: 'collaborator-password',
        projectIds: ['project_1'],
      },
    });

    expect(listed.statusCode).toBe(200);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({
      id: user.id,
      username: user.username,
      role: user.role,
      enabled: user.enabled,
      createdAt: user.createdAt,
      allowedProjectIds: user.allowedProjectIds,
    });
    expect(JSON.stringify(created.json())).not.toContain('password');
    expect(createCollaborator).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'friend1', projectIds: ['project_1'] }),
    );
    await app.close();
  });

  it('denies collaborator user management and self-assignment attempts', async () => {
    const updateCollaborator = vi.fn(() => user);
    const app = createApp('COLLABORATOR', { updateCollaborator });
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/users/${user.id}`,
      headers,
      payload: { enabled: true, projectIds: ['project_2'] },
    });

    expect(response.statusCode).toBe(403);
    expect(updateCollaborator).not.toHaveBeenCalled();
    await app.close();
  });
});

const user = {
  id: 'user_123456789012',
  username: 'friend1',
  role: 'COLLABORATOR' as const,
  enabled: true,
  createdAt: '2026-10-14T12:00:00.000Z',
  credentialVersion: 1,
  allowedProjectIds: ['project_1'],
};

function createApp(
  role: 'OWNER' | 'COLLABORATOR',
  overrides: Partial<{
    createCollaborator: (input: never) => Promise<typeof user>;
    updateCollaborator: (input: never) => typeof user;
  }> = {},
) {
  return createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    validateCsrf: (_request, token) => token === 'valid',
    authenticateToken: (token) =>
      token === 'valid'
        ? {
            id: 'auth_session_1234',
            userId: role === 'OWNER' ? 'owner_123456789012' : user.id,
            username: role === 'OWNER' ? 'owner' : user.username,
            role,
            recentPassword: true,
          }
        : undefined,
    userApi: {
      users: {
        list: () => [user],
        createCollaborator: overrides.createCollaborator ?? (() => Promise.resolve(user)),
        updateCollaborator: overrides.updateCollaborator ?? (() => user),
        changePassword: () => Promise.resolve(user),
      },
      audit: { append: vi.fn() },
      now: () => new Date('2026-10-14T12:00:00.000Z'),
    },
  });
}
