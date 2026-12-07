import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { AuditedRateLimiter } from '../apps/server/src/auth/rate-limiter.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'rate-limiter-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('AuditedRateLimiter', () => {
  it('independently limits login and mutation attempts', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const audit = new AuditRepository(database);
      const limiter = new AuditedRateLimiter(
        audit,
        {
          login: { maximumAttempts: 2, windowMs: 60_000 },
          mutation: { maximumAttempts: 1, windowMs: 60_000 },
          emergency: { maximumAttempts: 2, windowMs: 60_000 },
        },
        () => Date.parse('2026-09-20T12:00:00.000Z'),
      );

      expect(limiter.check(input('login')).allowed).toBe(true);
      expect(limiter.check(input('login')).allowed).toBe(true);
      expect(limiter.check(input('login'))).toMatchObject({ allowed: false, remaining: 0 });
      expect(limiter.check(input('mutation')).allowed).toBe(true);
      expect(limiter.check(input('mutation'))).toMatchObject({ allowed: false, remaining: 0 });
    } finally {
      database.close();
    }
  });

  it('audits denied attempts without persisting the raw limiter key', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const audit = new AuditRepository(database);
      const limiter = new AuditedRateLimiter(
        audit,
        {
          login: { maximumAttempts: 1, windowMs: 60_000 },
          mutation: { maximumAttempts: 1, windowMs: 60_000 },
          emergency: { maximumAttempts: 2, windowMs: 60_000 },
        },
        () => Date.parse('2026-09-20T12:00:00.000Z'),
      );
      limiter.check(input('login'));
      limiter.check(input('login'));

      const serialized = JSON.stringify(audit.listAfter(0, 10));
      expect(serialized).toContain('login.rate_limited');
      expect(serialized).not.toContain('198.51.100.20');
    } finally {
      database.close();
    }
  });

  it('allows attempts after the bounded window expires', () => {
    let now = 1_000_000;
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const limiter = new AuditedRateLimiter(
        new AuditRepository(database),
        {
          login: { maximumAttempts: 1, windowMs: 1000 },
          mutation: { maximumAttempts: 1, windowMs: 1000 },
          emergency: { maximumAttempts: 2, windowMs: 1000 },
        },
        () => now,
      );
      expect(limiter.check(input('login')).allowed).toBe(true);
      expect(limiter.check(input('login')).allowed).toBe(false);
      now += 1001;
      expect(limiter.check(input('login')).allowed).toBe(true);
    } finally {
      database.close();
    }
  });
});

function input(classification: 'login' | 'mutation' | 'emergency') {
  return {
    classification,
    key: '198.51.100.20',
    correlationId: 'correlation_1234',
    targetType: 'owner',
  } as const;
}
