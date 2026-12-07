import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { SessionTransitionService } from '../apps/server/src/sessions/session-transition-service.js';

const databasePath = path.resolve('.tmp', 'session-transition-test.sqlite');
const occurredAt = '2026-09-21T00:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('SessionTransitionService', () => {
  it('atomically transitions and audits a managed session', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const created = sessions.create({
        id: 'session_1234',
        projectId: 'project_1234',
        adapterType: 'fake',
        occurredAt,
      });
      const updated = new SessionTransitionService(database).transition({
        sessionId: created.id,
        expectedVersion: created.version,
        to: 'running',
        cause: 'runtime_ready',
        correlationId: 'correlation_1234',
        occurredAt,
      });

      expect(updated).toMatchObject({ state: 'running', version: 2 });
      expect(new AuditRepository(database).listAfter(0, 10)).toMatchObject([
        { operation: 'session.transition', targetId: created.id },
      ]);
    });
  });

  it('persists process identity for diagnostics without making it an ownership record', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const created = sessions.create({
        id: 'session_1234',
        projectId: 'project_1234',
        adapterType: 'fake',
        occurredAt,
      });
      const identity = {
        pid: 1234,
        startTime: occurredAt,
        executablePath: 'C:\\Program Files\\agent\\agent.exe',
        runtimeNonce: 'runtime_1234567890123456',
      };

      expect(
        sessions.setProcessIdentity(created.id, created.version, identity, occurredAt),
      ).toMatchObject({
        processIdentity: identity,
        version: 2,
      });
      expect(
        sessions.setProcessIdentity(created.id, created.version, identity, occurredAt),
      ).toBeUndefined();
    });
  });

  it('rejects invalid and stale transitions without writing audit', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const created = sessions.create({
        id: 'session_1234',
        projectId: 'project_1234',
        adapterType: 'fake',
        occurredAt,
      });
      const service = new SessionTransitionService(database);
      expect(() =>
        service.transition({
          sessionId: created.id,
          expectedVersion: 99,
          to: 'running',
          cause: 'stale',
          correlationId: 'correlation_1234',
          occurredAt,
        }),
      ).toThrow(/version conflict/u);
      expect(() =>
        service.transition({
          sessionId: created.id,
          expectedVersion: 1,
          to: 'completed',
          cause: 'invalid',
          correlationId: 'correlation_1234',
          occurredAt,
        }),
      ).toThrow(/Invalid session transition/u);
      expect(new AuditRepository(database).listAfter(0, 10)).toEqual([]);
    });
  });
});

function withDatabase(operation: (database: ReturnType<typeof openDatabase>) => void): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation(database);
  } finally {
    database.close();
  }
}
