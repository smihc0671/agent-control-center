import { randomUUID } from 'node:crypto';

import { hash, verify } from '@node-rs/argon2';

import type { DatabaseConnection } from '../persistence/database.js';

export type UserRole = 'OWNER' | 'COLLABORATOR';

export interface UserRecord {
  readonly id: string;
  readonly username: string;
  readonly role: UserRole;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly credentialVersion: number;
  readonly allowedProjectIds: readonly string[];
}

const argon2idOptions = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

export class UserService {
  readonly #database: DatabaseConnection;
  readonly #onSessionsRevoked: (sessionIds: readonly string[]) => void;

  constructor(
    database: DatabaseConnection,
    options: { readonly onSessionsRevoked?: (sessionIds: readonly string[]) => void } = {},
  ) {
    this.#database = database;
    this.#onSessionsRevoked = options.onSessionsRevoked ?? (() => undefined);
  }

  list(): UserRecord[] {
    return (
      this.#database.all('SELECT * FROM users ORDER BY role DESC, username') as UserRow[]
    ).map((row) => this.#map(row));
  }

  get(id: string): UserRecord | undefined {
    const row = this.#database.get('SELECT * FROM users WHERE id = ?', id) as UserRow | undefined;
    return row === undefined ? undefined : this.#map(row);
  }

  async authenticate(username: string, password: string): Promise<UserRecord | undefined> {
    const normalized = validUsername(username);
    if (normalized === undefined || !validPasswordBytes(password, 1)) return undefined;
    const row = this.#database.get(
      'SELECT * FROM users WHERE username = ? COLLATE NOCASE',
      normalized,
    ) as UserRow | undefined;
    if (row === undefined || row.enabled !== 1 || !(await verify(row.password_hash, password))) {
      return undefined;
    }
    return this.#map(row);
  }

  async createCollaborator(input: {
    readonly username: unknown;
    readonly password: unknown;
    readonly projectIds: unknown;
    readonly occurredAt: string;
  }): Promise<UserRecord> {
    const username = validUsername(input.username);
    const password = typeof input.password === 'string' ? input.password : '';
    const projectIds = validProjectIds(input.projectIds);
    if (username === undefined || !validPasswordBytes(password, 16) || projectIds === undefined) {
      throw new Error('invalid_user');
    }
    const collaborators = this.#database.get(
      "SELECT count(*) AS count FROM users WHERE role = 'COLLABORATOR'",
    ) as { count: number };
    if (collaborators.count >= 2) throw new Error('collaborator_limit');
    const passwordHash = await hash(password, argon2idOptions);
    const id = randomUUID();
    this.#database.transaction(() => {
      this.#database.run(
        `INSERT INTO users (
          id, username, password_hash, credential_version, role, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, 1, 'COLLABORATOR', 1, ?, ?)`,
        id,
        username,
        passwordHash,
        input.occurredAt,
        input.occurredAt,
      );
      this.#replaceAccess(id, projectIds, input.occurredAt);
    });
    const created = this.get(id);
    if (created === undefined) throw new Error('user_not_found');
    return created;
  }

  updateCollaborator(input: {
    readonly userId: string;
    readonly enabled?: unknown;
    readonly projectIds?: unknown;
    readonly occurredAt: string;
  }): UserRecord {
    const current = this.get(input.userId);
    if (current === undefined || current.role !== 'COLLABORATOR') throw new Error('user_not_found');
    const enabled = input.enabled === undefined ? current.enabled : input.enabled;
    const projectIds =
      input.projectIds === undefined
        ? current.allowedProjectIds
        : validProjectIds(input.projectIds);
    if (typeof enabled !== 'boolean' || projectIds === undefined) throw new Error('invalid_user');
    const sessionIds = this.#activeSessionIds(input.userId);
    this.#database.transaction(() => {
      this.#database.run(
        "UPDATE users SET enabled = ?, updated_at = ? WHERE id = ? AND role = 'COLLABORATOR'",
        enabled ? 1 : 0,
        input.occurredAt,
        input.userId,
      );
      this.#replaceAccess(input.userId, projectIds, input.occurredAt);
      if (!enabled) {
        this.#database.run(
          'UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?',
          input.occurredAt,
          input.userId,
        );
      }
    });
    if (!enabled || !sameProjects(current.allowedProjectIds, projectIds)) {
      this.#onSessionsRevoked(sessionIds);
    }
    const updated = this.get(input.userId);
    if (updated === undefined) throw new Error('user_not_found');
    return updated;
  }

  async changePassword(userId: string, password: unknown, occurredAt: string): Promise<UserRecord> {
    const current = this.get(userId);
    if (current === undefined || current.role !== 'COLLABORATOR') throw new Error('user_not_found');
    if (typeof password !== 'string' || !validPasswordBytes(password, 16))
      throw new Error('invalid_user');
    const passwordHash = await hash(password, argon2idOptions);
    const sessionIds = this.#activeSessionIds(userId);
    this.#database.transaction(() => {
      this.#database.run(
        `UPDATE users SET password_hash = ?, credential_version = credential_version + 1,
         updated_at = ? WHERE id = ? AND role = 'COLLABORATOR'`,
        passwordHash,
        occurredAt,
        userId,
      );
      this.#database.run(
        'UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?',
        occurredAt,
        userId,
      );
    });
    this.#onSessionsRevoked(sessionIds);
    const updated = this.get(userId);
    if (updated === undefined) throw new Error('user_not_found');
    return updated;
  }

  canAccessProject(user: Pick<UserRecord, 'id' | 'role' | 'enabled'>, projectId: string): boolean {
    if (!user.enabled) return false;
    if (user.role === 'OWNER') return true;
    return (
      this.#database.get(
        'SELECT 1 FROM project_access WHERE user_id = ? AND project_id = ?',
        user.id,
        projectId,
      ) !== undefined
    );
  }

  #replaceAccess(userId: string, projectIds: readonly string[], occurredAt: string): void {
    this.#database.run('DELETE FROM project_access WHERE user_id = ?', userId);
    for (const projectId of projectIds) {
      if (this.#database.get('SELECT 1 FROM projects WHERE id = ?', projectId) === undefined) {
        throw new Error('invalid_project');
      }
      this.#database.run(
        'INSERT INTO project_access (user_id, project_id, created_at) VALUES (?, ?, ?)',
        userId,
        projectId,
        occurredAt,
      );
    }
  }

  #activeSessionIds(userId: string): string[] {
    return (
      this.#database.all(
        'SELECT id FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL',
        userId,
      ) as { id: string }[]
    ).map(({ id }) => id);
  }

  #map(row: UserRow): UserRecord {
    const access = this.#database.all(
      'SELECT project_id FROM project_access WHERE user_id = ? ORDER BY project_id',
      row.id,
    ) as { project_id: string }[];
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      credentialVersion: row.credential_version,
      allowedProjectIds: access.map((item) => item.project_id),
    };
  }
}

function sameProjects(left: readonly string[], right: readonly string[]): boolean {
  const sortedRight = [...right].sort();
  return left.length === sortedRight.length && left.every((id, index) => id === sortedRight[index]);
}

interface UserRow {
  readonly id: string;
  readonly username: string;
  readonly password_hash: string;
  readonly credential_version: number;
  readonly role: UserRole;
  readonly enabled: number;
  readonly created_at: string;
}

function validUsername(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)
  ) {
    return undefined;
  }
  return value;
}

function validPasswordBytes(value: string, minimum: number): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= minimum && bytes <= 1024;
}

function validProjectIds(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const ids = [...new Set(value)];
  return ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id))
    ? ids
    : undefined;
}
