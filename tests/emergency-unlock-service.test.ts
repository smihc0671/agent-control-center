import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { EmergencyUnlockService } from '../apps/server/src/safety/emergency-unlock-service.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';

const databasePath = path.resolve('.tmp', 'emergency-unlock-service-test.sqlite');
const occurredAt = '2026-09-21T13:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('EmergencyUnlockService', () => {
  it('unlocks future admission only after recent reauthorization and verified exit', () => {
    withService(({ service, safety, unlockExecution, database }) => {
      const locked = safety.lock('emergency_stop', occurredAt);
      expect(service.unlock(request(locked.generation))).toMatchObject({ locked: false });
      expect(unlockExecution).toHaveBeenCalledOnce();
      expect(new AuditRepository(database).listAfter(0, 10)).toMatchObject([
        { operation: 'emergency.unlock', outcome: 'succeeded' },
      ]);
      expect(service.unlock(request(locked.generation))).toMatchObject({ locked: false });
      expect(unlockExecution).toHaveBeenCalledOnce();
      expect(new AuditRepository(database).listAfter(0, 10).at(-1)).toMatchObject({
        operation: 'emergency.unlock',
        outcome: 'replayed',
      });
    });
  });

  it.each([
    ['recent authentication', false, true],
    ['action-time authorization', true, false],
  ])('fails closed without %s', (_name, recentPassword, authorized) => {
    withService(({ service, safety, unlockExecution }) => {
      const locked = safety.lock('emergency_stop', occurredAt);
      expect(() =>
        service.unlock({
          ...request(locked.generation),
          recentPassword,
          authorize: () => authorized,
        }),
      ).toThrow(/authorization failed/u);
      expect(safety.getLatch().locked).toBe(true);
      expect(unlockExecution).not.toHaveBeenCalled();
    });
  });

  it('preserves the latch when owned process exit is unresolved', () => {
    withService(({ service, safety, unlockExecution }) => {
      const locked = safety.lock('emergency_stop', occurredAt);
      expect(() => service.unlock(request(locked.generation))).toThrow(/verified process exit/u);
      expect(safety.getLatch().locked).toBe(true);
      expect(unlockExecution).not.toHaveBeenCalled();
    }, false);
  });

  it('reports unresolved emergency-stop state without clearing the latch', () => {
    withService(({ service, safety, unlockExecution, database }) => {
      const locked = safety.lock('emergency_stop', occurredAt);
      new OperationJournal(database).prepare({
        idempotencyKey: 'emergency_key_1234',
        operationType: 'emergency.stop',
        targetId: 'managed_processes',
        occurredAt,
      });
      expect(() => service.unlock(request(locked.generation))).toThrow(
        'Emergency unlock refused: an emergency stop operation is unresolved.',
      );
      expect(safety.getLatch()).toEqual(locked);
      expect(unlockExecution).not.toHaveBeenCalled();
    });
  });

  it('reports a stale latch generation without clearing the latch', () => {
    withService(({ service, safety, unlockExecution }) => {
      const locked = safety.lock('emergency_stop', occurredAt);
      expect(() => service.unlock(request(locked.generation - 1))).toThrow(
        'Emergency unlock refused: latch generation or state changed.',
      );
      expect(safety.getLatch()).toEqual(locked);
      expect(unlockExecution).not.toHaveBeenCalled();
    });
  });
});

function withService(
  operation: (context: {
    service: EmergencyUnlockService;
    safety: SafetyRepository;
    unlockExecution: ReturnType<typeof vi.fn<() => void>>;
    database: ReturnType<typeof openDatabase>;
  }) => void,
  canUnlock = true,
): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const unlockExecution = vi.fn();
    operation({
      service: new EmergencyUnlockService(
        database,
        { canUnlockExecution: () => canUnlock, unlockExecution },
        { now: () => new Date(occurredAt) },
      ),
      safety: new SafetyRepository(database),
      unlockExecution,
      database,
    });
  } finally {
    database.close();
  }
}

function request(expectedGeneration: number) {
  return {
    authSessionId: 'auth_session_1234',
    correlationId: 'correlation_1234',
    expectedGeneration,
    idempotencyKey: 'unlock_key_123456',
    recentPassword: true,
    authorize: () => true,
  };
}
