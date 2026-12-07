import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SessionService } from '../apps/server/src/auth/session-service.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'session-service-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('SessionService', () => {
  it('stores only a token hash and emits a secure cookie', () => {
    withService(({ database, service }) => {
      const session = service.create(1);
      const row = database.get('SELECT token_hash FROM auth_sessions WHERE id = ?', session.id) as {
        token_hash: string;
      };

      expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/u);
      expect(row.token_hash).not.toBe(session.token);
      expect(session.cookie).toContain('HttpOnly');
      expect(session.cookie).toContain('Secure');
      expect(session.cookie).toContain('SameSite=Strict');
      expect(session.cookie).toContain('Path=/');
    });
  });

  it('authenticates, extends idle expiry, and enforces absolute expiry', () => {
    let now = new Date('2026-09-20T12:00:00.000Z');
    withService(
      ({ service }) => {
        const session = service.create(1);
        now = new Date('2026-09-20T12:00:30.000Z');
        const authenticated = service.authenticate(session.token, 1);
        expect(authenticated?.lastSeenAt).toBe(now.toISOString());

        now = new Date('2026-09-20T12:02:01.000Z');
        expect(service.authenticate(session.token, 1)).toBeUndefined();
      },
      () => now,
    );
  });

  it('rotates a session and invalidates the prior token', () => {
    withService(({ service }) => {
      const first = service.create(2);
      const second = service.rotate(first.id, 2);

      expect(second?.token).not.toBe(first.token);
      expect(service.authenticate(first.token, 2)).toBeUndefined();
      expect(service.authenticate(second?.token ?? '', 2)).toBeDefined();
    });
  });

  it('rotates the browser CSRF token without exposing it in storage', () => {
    withService(({ database, service }) => {
      const session = service.create(1);
      const csrfToken = service.issueCsrfToken(session.id);
      expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(service.validateCsrf(session.id, session.csrfToken)).toBe(false);
      expect(service.validateCsrf(session.id, csrfToken ?? '')).toBe(true);
      const stored = database.get(
        'SELECT csrf_token_hash FROM auth_sessions WHERE id = ?',
        session.id,
      ) as { csrf_token_hash: string };
      expect(stored.csrf_token_hash).not.toBe(csrfToken);
    });
  });

  it('rejects revoked, expired, malformed, and old-credential sessions', () => {
    withService(({ service }) => {
      const session = service.create(3);
      expect(service.authenticate('malformed', 3)).toBeUndefined();
      expect(service.authenticate(session.token, 4)).toBeUndefined();
      service.revoke(session.id);
      expect(service.authenticate(session.token, 3)).toBeUndefined();
    });
  });

  it('revokes every active session during recovery', () => {
    withService(({ service }) => {
      const first = service.create(1);
      const second = service.create(1);
      service.revokeAll();
      expect(service.authenticate(first.token, 1)).toBeUndefined();
      expect(service.authenticate(second.token, 1)).toBeUndefined();
      expect(service.clearCookie()).toContain('Max-Age=0');
    });
  });

  it('notifies session-bound streams on logout, expiry, and recovery', () => {
    const revoked: string[] = [];
    let now = new Date('2026-09-20T12:00:00.000Z');
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new SessionService(database, {
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 120_000,
        now: () => now,
        onRevoked: (sessionId) => revoked.push(sessionId),
      });
      const logout = service.create(1);
      service.revoke(logout.id);
      const expired = service.create(1);
      now = new Date('2026-09-20T12:02:01.000Z');
      service.authenticate(expired.token, 1);
      const recovery = service.create(1);
      service.revokeAll();

      expect(revoked).toEqual([logout.id, expired.id, recovery.id]);
    } finally {
      database.close();
    }
  });
});

function withService(
  operation: (context: {
    database: ReturnType<typeof openDatabase>;
    service: SessionService;
  }) => void,
  now: () => Date = () => new Date('2026-09-20T12:00:00.000Z'),
): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation({
      database,
      service: new SessionService(database, {
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 120_000,
        now,
      }),
    });
  } finally {
    database.close();
  }
}
