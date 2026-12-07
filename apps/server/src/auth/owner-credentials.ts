import { hash, verify } from '@node-rs/argon2';

import type { DatabaseConnection } from '../persistence/database.js';

const argon2idOptions = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

export type OwnerCredentialResult =
  | { readonly status: 'created'; readonly credentialVersion: number }
  | { readonly status: 'already_exists' }
  | { readonly status: 'not_enrolled' }
  | { readonly status: 'recovered'; readonly credentialVersion: number };

export class OwnerCredentialService {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  async enrollFromLocalConsole(password: string): Promise<OwnerCredentialResult> {
    validatePassword(password);
    const passwordHash = await hash(password, argon2idOptions);
    const now = new Date().toISOString();

    try {
      this.#database.run(
        `INSERT INTO owner_credentials (
          singleton, password_hash, credential_version, created_at, updated_at
        ) VALUES (1, ?, 1, ?, ?)`,
        passwordHash,
        now,
        now,
      );
      this.#upsertOwnerUser(passwordHash, 1, now);
      return { status: 'created', credentialVersion: 1 };
    } catch (error) {
      if (isConstraintError(error)) return { status: 'already_exists' };
      throw error;
    }
  }

  async recoverFromLocalConsole(password: string): Promise<OwnerCredentialResult> {
    validatePassword(password);
    const passwordHash = await hash(password, argon2idOptions);
    const current = this.#database.get(
      'SELECT credential_version FROM owner_credentials WHERE singleton = 1',
    ) as { credential_version: number } | undefined;
    if (current === undefined) return { status: 'not_enrolled' };

    const credentialVersion = current.credential_version + 1;
    this.#database.run(
      `UPDATE owner_credentials
       SET password_hash = ?, credential_version = ?, updated_at = ?
       WHERE singleton = 1 AND credential_version = ?`,
      passwordHash,
      credentialVersion,
      new Date().toISOString(),
      current.credential_version,
    );
    this.#upsertOwnerUser(passwordHash, credentialVersion, new Date().toISOString());
    return { status: 'recovered', credentialVersion };
  }

  async verifyPassword(password: string): Promise<boolean> {
    const row = this.#database.get(
      'SELECT password_hash FROM owner_credentials WHERE singleton = 1',
    ) as { password_hash: string } | undefined;
    if (row === undefined) return false;
    return verify(row.password_hash, password);
  }

  synchronizeOwnerUser(): void {
    const row = this.#database.get(
      `SELECT password_hash, credential_version, created_at, updated_at
       FROM owner_credentials WHERE singleton = 1`,
    ) as
      | {
          password_hash: string;
          credential_version: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (row !== undefined) {
      this.#upsertOwnerUser(
        row.password_hash,
        row.credential_version,
        row.updated_at,
        row.created_at,
      );
    }
  }

  #upsertOwnerUser(
    passwordHash: string,
    credentialVersion: number,
    updatedAt: string,
    createdAt = updatedAt,
  ): void {
    this.#database.run(
      `INSERT INTO users (
        id, username, password_hash, credential_version, role, enabled, created_at, updated_at
      ) VALUES ('00000000-0000-4000-8000-000000000001', 'owner', ?, ?, 'OWNER', 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash,
        credential_version = excluded.credential_version, enabled = 1, updated_at = excluded.updated_at`,
      passwordHash,
      credentialVersion,
      createdAt,
      updatedAt,
    );
  }
}

function validatePassword(password: string): void {
  const bytes = Buffer.byteLength(password, 'utf8');
  if (bytes < 16 || bytes > 1024) {
    throw new Error('Owner password must be between 16 and 1024 UTF-8 bytes.');
  }
}

function isConstraintError(error: unknown): boolean {
  return error instanceof Error && /constraint|unique|primary key/iu.test(error.message);
}
