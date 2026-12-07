import path from 'node:path';
import { rm } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OwnerCredentialService } from '../apps/server/src/auth/owner-credentials.js';
import { SessionService } from '../apps/server/src/auth/session-service.js';
import { UserService } from '../apps/server/src/auth/user-service.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'multi-user-foundation.sqlite');
const now = '2026-10-14T12:00:00.000Z';

describe('multi-user foundation', () => {
  let database: DatabaseConnection;

  beforeEach(async () => {
    await rm(databasePath, { force: true });
    database = openDatabase(databasePath);
    applyMigrations(database);
  });

  afterEach(async () => {
    database.close();
    await rm(databasePath, { force: true });
  });

  it('migrates the existing owner credential and preserves existing project rows', async () => {
    database.run(
      `INSERT INTO projects (
        id, display_name, user_path, canonical_root, allowed_root, volume_serial,
        root_file_id, git_root, enabled_adapters_json, created_at, updated_at
      ) VALUES ('project_existing', 'Existing', 'F:\\Existing', 'F:\\Existing',
        'F:\\Existing', 1, 'file-1', NULL, '["opencode"]', ?, ?)`,
      now,
      now,
    );
    const credentials = new OwnerCredentialService(database);
    await credentials.enrollFromLocalConsole('owner-password-value');
    credentials.synchronizeOwnerUser();

    const users = new UserService(database);
    const owner = await users.authenticate('owner', 'owner-password-value');
    expect(owner).toMatchObject({ username: 'owner', role: 'OWNER', enabled: true });
    expect(
      database.get("SELECT display_name FROM projects WHERE id = 'project_existing'"),
    ).toMatchObject({ display_name: 'Existing' });
  });

  it('authenticates assigned collaborators and rejects wrong passwords and disabled users', async () => {
    addProject(database, 'project_allowed');
    const users = new UserService(database);
    const collaborator = await users.createCollaborator({
      username: 'friend1',
      password: 'collaborator-password',
      projectIds: ['project_allowed'],
      occurredAt: now,
    });

    expect(await users.authenticate('friend1', 'collaborator-password')).toMatchObject({
      id: collaborator.id,
      role: 'COLLABORATOR',
    });
    expect(await users.authenticate('friend1', 'wrong-password')).toBeUndefined();
    users.updateCollaborator({ userId: collaborator.id, enabled: false, occurredAt: now });
    expect(await users.authenticate('friend1', 'collaborator-password')).toBeUndefined();
  });

  it('enforces project grants, a two-collaborator limit, and immediate session invalidation', async () => {
    addProject(database, 'project_allowed');
    addProject(database, 'project_denied');
    const users = new UserService(database);
    const first = await users.createCollaborator({
      username: 'friend1',
      password: 'collaborator-password-1',
      projectIds: ['project_allowed'],
      occurredAt: now,
    });
    await users.createCollaborator({
      username: 'friend2',
      password: 'collaborator-password-2',
      projectIds: [],
      occurredAt: now,
    });
    await expect(
      users.createCollaborator({
        username: 'friend3',
        password: 'collaborator-password-3',
        projectIds: [],
        occurredAt: now,
      }),
    ).rejects.toThrow('collaborator_limit');
    expect(users.canAccessProject(first, 'project_allowed')).toBe(true);
    expect(users.canAccessProject(first, 'project_denied')).toBe(false);

    const sessions = new SessionService(database, {
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 120_000,
      now: () => new Date(now),
    });
    const session = sessions.create(first.id, first.credentialVersion);
    expect(sessions.authenticate(session.token)?.userId).toBe(first.id);
    users.updateCollaborator({ userId: first.id, enabled: false, occurredAt: now });
    expect(sessions.authenticate(session.token)).toBeUndefined();
  });

  it('records the starter and exposes active-project state for transactional admission', async () => {
    addProject(database, 'project_allowed');
    const users = new UserService(database);
    const collaborator = await users.createCollaborator({
      username: 'friend1',
      password: 'collaborator-password',
      projectIds: ['project_allowed'],
      occurredAt: now,
    });
    database.run(
      `INSERT INTO managed_sessions (
        id, project_id, adapter_type, state, control_status, created_at, updated_at,
        started_by_user_id
      ) VALUES ('session_first', 'project_allowed', 'opencode', 'running', 'normal', ?, ?, ?)`,
      now,
      now,
      collaborator.id,
    );
    expect(
      database.get(
        `SELECT 1 FROM managed_sessions
         WHERE project_id = 'project_allowed'
           AND state IN ('starting','running','waiting','waiting_for_approval','paused')`,
      ),
    ).toBeDefined();
    expect(
      database.get(
        `SELECT u.username FROM managed_sessions s JOIN users u ON u.id = s.started_by_user_id
         WHERE s.id = 'session_first'`,
      ),
    ).toMatchObject({ username: 'friend1' });
  });

  it('notifies active streams after password, disable, or project-grant revocation', async () => {
    addProject(database, 'project_allowed');
    addProject(database, 'project_other');
    const revoked: string[][] = [];
    const users = new UserService(database, {
      onSessionsRevoked: (sessionIds) => revoked.push([...sessionIds]),
    });
    const collaborator = await users.createCollaborator({
      username: 'friend1',
      password: 'collaborator-password',
      projectIds: ['project_allowed'],
      occurredAt: now,
    });
    const sessions = new SessionService(database, {
      idleTimeoutMs: 60_000,
      absoluteTimeoutMs: 120_000,
      now: () => new Date(now),
    });
    const first = sessions.create(collaborator.id, collaborator.credentialVersion);

    users.updateCollaborator({
      userId: collaborator.id,
      projectIds: ['project_other'],
      occurredAt: now,
    });
    expect(revoked).toEqual([[first.id]]);

    const second = sessions.create(collaborator.id, collaborator.credentialVersion);
    await users.changePassword(collaborator.id, 'replacement-password', now);
    expect(revoked.at(-1)).toEqual(expect.arrayContaining([first.id, second.id]));
  });
});

function addProject(database: DatabaseConnection, id: string): void {
  database.run(
    `INSERT INTO projects (
      id, display_name, user_path, canonical_root, allowed_root, volume_serial,
      root_file_id, git_root, enabled_adapters_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, '["opencode"]', ?, ?)`,
    id,
    id,
    `F:\\${id}`,
    `F:\\${id}`,
    `F:\\${id}`,
    `file-${id}`,
    now,
    now,
  );
}
