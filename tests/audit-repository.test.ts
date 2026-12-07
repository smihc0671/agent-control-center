import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'audit-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('AuditRepository', () => {
  it('appends immutable ordered records separately from operational logs', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new AuditRepository(database);
      const first = repository.append({
        occurredAt: '2026-09-20T12:00:00.000Z',
        actorId: 'owner',
        operation: 'project.create',
        targetType: 'project',
        targetId: 'project_1',
        outcome: 'succeeded',
        correlationId: 'correlation_1234',
        details: { displayName: 'Fixture project' },
      });
      const second = repository.append({
        occurredAt: '2026-09-20T12:01:00.000Z',
        operation: 'login',
        targetType: 'owner',
        outcome: 'denied',
        correlationId: 'correlation_5678',
      });

      expect(second).toBeGreaterThan(first);
      expect(repository.listAfter(first, 10)).toMatchObject([
        { id: second, operation: 'login', outcome: 'denied' },
      ]);
    } finally {
      database.close();
    }
  });

  it('redacts sensitive detail values before insertion', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new AuditRepository(database);
      repository.append({
        occurredAt: '2026-09-20T12:00:00.000Z',
        operation: 'login',
        targetType: 'owner',
        outcome: 'failed',
        correlationId: 'correlation_1234',
        details: { password: 'seeded-secret', authorization: 'Bearer seeded-token' },
      });

      const serialized = JSON.stringify(repository.listAfter(0, 10));
      expect(serialized).not.toContain('seeded-secret');
      expect(serialized).not.toContain('seeded-token');
      expect(serialized).toContain('[REDACTED]');
    } finally {
      database.close();
    }
  });

  it('rejects invalid cursors, limits, and oversized details', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new AuditRepository(database);
      expect(() => repository.listAfter(-1, 10)).toThrow();
      expect(() => repository.listAfter(0, 501)).toThrow();
      expect(() =>
        repository.append({
          occurredAt: '2026-09-20T12:00:00.000Z',
          operation: 'test',
          targetType: 'fixture',
          outcome: 'failed',
          correlationId: 'correlation_1234',
          details: Object.fromEntries(
            Array.from({ length: 30 }, (_, index) => [`field${String(index)}`, 'x'.repeat(2048)]),
          ),
        }),
      ).toThrow(/bounded size/u);
    } finally {
      database.close();
    }
  });
});
