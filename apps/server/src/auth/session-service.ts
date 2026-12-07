import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { DatabaseConnection } from '../persistence/database.js';
import { isStorageExhausted } from '../persistence/storage-errors.js';

export interface AuthSession {
  readonly id: string;
  readonly userId?: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly idleExpiresAt: string;
  readonly absoluteExpiresAt: string;
}

export interface CreatedAuthSession extends AuthSession {
  readonly token: string;
  readonly csrfToken: string;
  readonly cookie: string;
}

export interface SessionServiceOptions {
  readonly idleTimeoutMs: number;
  readonly absoluteTimeoutMs: number;
  readonly cookieName?: string;
  readonly now?: () => Date;
  readonly onRevoked?: (sessionId: string) => void;
}

export class SessionService {
  readonly #database: DatabaseConnection;
  readonly #options: Required<Omit<SessionServiceOptions, 'now' | 'onRevoked'>>;
  readonly #now: () => Date;
  readonly #onRevoked: (sessionId: string) => void;

  constructor(database: DatabaseConnection, options: SessionServiceOptions) {
    if (options.idleTimeoutMs <= 0 || options.absoluteTimeoutMs <= options.idleTimeoutMs) {
      throw new Error('Session timeouts must be positive and absolute must exceed idle.');
    }
    this.#database = database;
    this.#options = {
      idleTimeoutMs: options.idleTimeoutMs,
      absoluteTimeoutMs: options.absoluteTimeoutMs,
      cookieName: options.cookieName ?? '__Host-acc-session',
    };
    this.#now = options.now ?? (() => new Date());
    this.#onRevoked = options.onRevoked ?? (() => undefined);
  }

  create(credentialVersion: number): CreatedAuthSession;
  create(userId: string, credentialVersion: number): CreatedAuthSession;
  create(userIdOrVersion: string | number, providedVersion?: number): CreatedAuthSession {
    const userId = typeof userIdOrVersion === 'string' ? userIdOrVersion : undefined;
    const credentialVersion = credentialVersionFrom(userIdOrVersion, providedVersion);
    const now = this.#now();
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const session: CreatedAuthSession = {
      id: randomUUID(),
      ...(userId === undefined ? {} : { userId }),
      token,
      csrfToken,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      idleExpiresAt: new Date(now.getTime() + this.#options.idleTimeoutMs).toISOString(),
      absoluteExpiresAt: new Date(now.getTime() + this.#options.absoluteTimeoutMs).toISOString(),
      cookie: this.#serializeCookie(token, this.#options.absoluteTimeoutMs),
    };
    this.#database.run(
      `INSERT INTO auth_sessions (
        id, token_hash, credential_version, created_at, last_seen_at,
        idle_expires_at, absolute_expires_at, csrf_token_hash, recent_password_at, revoked_at, user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      session.id,
      hashToken(token),
      credentialVersion,
      session.createdAt,
      session.lastSeenAt,
      session.idleExpiresAt,
      session.absoluteExpiresAt,
      hashToken(csrfToken),
      session.createdAt,
      userId ?? null,
    );
    return session;
  }

  authenticate(token: string, legacyCredentialVersion?: number): AuthSession | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) return undefined;
    const row = this.#database.get(
      `SELECT s.id, s.user_id, s.credential_version, s.created_at, s.last_seen_at,
              s.idle_expires_at, s.absolute_expires_at, s.revoked_at,
              u.credential_version AS user_credential_version, u.enabled
       FROM auth_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      hashToken(token),
    ) as SessionRow | undefined;
    if (row === undefined) return undefined;
    if (
      row.revoked_at !== null ||
      (row.user_id === null
        ? row.credential_version !== legacyCredentialVersion
        : row.enabled !== 1 || row.credential_version !== row.user_credential_version)
    )
      return undefined;

    const now = this.#now();
    if (
      Date.parse(row.idle_expires_at) <= now.getTime() ||
      Date.parse(row.absolute_expires_at) <= now.getTime()
    ) {
      try {
        this.revoke(row.id);
      } catch {
        this.#onRevoked(row.id);
      } // Expiry denies even if the revocation write cannot persist.
      return undefined;
    }
    const idleExpiresAt = new Date(
      Math.min(now.getTime() + this.#options.idleTimeoutMs, Date.parse(row.absolute_expires_at)),
    ).toISOString();
    let touchPersisted = true;
    this.#database.execute('PRAGMA busy_timeout = 0');
    try {
      this.#database.run(
        'UPDATE auth_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ? AND revoked_at IS NULL',
        now.toISOString(),
        idleExpiresAt,
        row.id,
      );
    } catch (cause) {
      const code =
        typeof cause === 'object' && cause !== null
          ? (cause as { errcode?: unknown }).errcode
          : undefined;
      if (
        !isStorageExhausted(cause) &&
        !(typeof code === 'number' && [5, 6, 8, 10].includes(code & 255))
      )
        throw cause;
      touchPersisted = false; // Read-validated existing auth remains valid; never extend an unpersisted expiry.
    } finally {
      this.#database.execute('PRAGMA busy_timeout = 5000');
    }
    return {
      id: row.id,
      ...(row.user_id === null ? {} : { userId: row.user_id }),
      createdAt: row.created_at,
      lastSeenAt: touchPersisted ? now.toISOString() : row.last_seen_at,
      idleExpiresAt: touchPersisted ? idleExpiresAt : row.idle_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
    };
  }

  rotate(sessionId: string, credentialVersion: number): CreatedAuthSession | undefined;
  rotate(
    sessionId: string,
    userId: string,
    credentialVersion: number,
  ): CreatedAuthSession | undefined;
  rotate(
    sessionId: string,
    userIdOrVersion: string | number,
    providedVersion?: number,
  ): CreatedAuthSession | undefined {
    const userId = typeof userIdOrVersion === 'string' ? userIdOrVersion : undefined;
    const credentialVersion = credentialVersionFrom(userIdOrVersion, providedVersion);
    const existing = this.#database.get(
      'SELECT id FROM auth_sessions WHERE id = ? AND revoked_at IS NULL',
      sessionId,
    );
    if (existing === undefined) return undefined;
    return this.#database.transaction(() => {
      this.revoke(sessionId);
      return userId === undefined
        ? this.create(credentialVersion)
        : this.create(userId, credentialVersion);
    });
  }

  revoke(sessionId: string): void {
    this.#database.run(
      'UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
      this.#now().toISOString(),
      sessionId,
    );
    this.#onRevoked(sessionId);
  }

  revokeAll(): void {
    const sessions = this.#database.all(
      'SELECT id FROM auth_sessions WHERE revoked_at IS NULL',
    ) as { id: string }[];
    this.#database.run(
      'UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE revoked_at IS NULL',
      this.#now().toISOString(),
    );
    for (const session of sessions) this.#onRevoked(session.id);
  }

  validateCsrf(sessionId: string, token: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) return false;
    const row = this.#database.get(
      'SELECT csrf_token_hash FROM auth_sessions WHERE id = ? AND revoked_at IS NULL',
      sessionId,
    ) as { csrf_token_hash: string } | undefined;
    return row !== undefined && row.csrf_token_hash === hashToken(token);
  }

  issueCsrfToken(sessionId: string): string | undefined {
    const csrfToken = randomBytes(32).toString('base64url');
    const row = this.#database.get(
      `UPDATE auth_sessions SET csrf_token_hash = ?
       WHERE id = ? AND revoked_at IS NULL RETURNING id`,
      hashToken(csrfToken),
      sessionId,
    );
    return row === undefined ? undefined : csrfToken;
  }

  hasRecentPassword(sessionId: string, maximumAgeMs: number): boolean {
    const row = this.#database.get(
      'SELECT recent_password_at FROM auth_sessions WHERE id = ? AND revoked_at IS NULL',
      sessionId,
    ) as { recent_password_at: string } | undefined;
    return (
      row !== undefined &&
      this.#now().getTime() - Date.parse(row.recent_password_at) <= maximumAgeMs
    );
  }

  clearCookie(): string {
    return `${this.#options.cookieName}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
  }

  #serializeCookie(token: string, maximumAgeMs: number): string {
    const seconds = Math.floor(maximumAgeMs / 1000);
    return `${this.#options.cookieName}=${token}; Path=/; Max-Age=${String(seconds)}; HttpOnly; Secure; SameSite=Strict`;
  }
}

interface SessionRow {
  readonly id: string;
  readonly user_id: string | null;
  readonly credential_version: number;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly idle_expires_at: string;
  readonly absolute_expires_at: string;
  readonly revoked_at: string | null;
  readonly user_credential_version: number | null;
  readonly enabled: number | null;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function credentialVersionFrom(userIdOrVersion: string | number, provided?: number): number {
  if (typeof userIdOrVersion === 'number') return userIdOrVersion;
  if (provided === undefined) throw new Error('Credential version is required.');
  return provided;
}
