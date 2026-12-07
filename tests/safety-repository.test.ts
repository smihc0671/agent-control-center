import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';

const databasePath = path.resolve('.tmp', 'safety-repository-test.sqlite');
const occurredAt = '2026-09-21T00:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('SafetyRepository', () => {
  it('keeps emergency latch state separate from normal work leases', () => {
    withRepository((repository) => {
      const lease = repository.acquireLease('heavy_agent', 'session_1', occurredAt);
      expect(lease).toBeDefined();
      if (lease === undefined) throw new Error('Expected lease.');
      const locked = repository.lock('emergency stop', occurredAt);
      expect(locked.locked).toBe(true);
      expect(repository.releaseLease(lease)).toBe(true);
      expect(repository.getLatch().locked).toBe(true);
    });
  });

  it('allows only one owner for each lease kind', () => {
    withRepository((repository) => {
      const first = repository.acquireLease('managed_session', 'session_1', occurredAt);
      expect(first).toBeDefined();
      expect(repository.acquireLease('managed_session', 'session_2', occurredAt)).toBeUndefined();
      expect(repository.acquireLease('build_test', 'build_1', occurredAt)).toBeDefined();
    });
  });

  it('uses generations to reject stale releases and unlocks', () => {
    withRepository((repository) => {
      const first = repository.acquireLease('heavy_agent', 'session_1', occurredAt);
      if (first === undefined) throw new Error('Expected first lease.');
      expect(repository.releaseLease(first)).toBe(true);
      const second = repository.acquireLease('heavy_agent', 'session_2', occurredAt);
      if (second === undefined) throw new Error('Expected second lease.');
      expect(repository.releaseLease(first)).toBe(false);
      expect(repository.getLease('heavy_agent')).toEqual(second);
      expect(repository.releaseLease(second)).toBe(true);

      const locked = repository.lock('controlled test', occurredAt);
      expect(repository.unlock(locked.generation - 1, occurredAt)).toBeUndefined();
      expect(repository.getLatch().locked).toBe(true);
      expect(repository.unlock(locked.generation, occurredAt)?.locked).toBe(false);
    });
  });

  it('blocks lease acquisition while the latch is locked', () => {
    withRepository((repository) => {
      repository.lock('controlled test', occurredAt);
      expect(repository.acquireLease('heavy_agent', 'session_1', occurredAt)).toBeUndefined();
    });
  });

  it('locks for stop failure without overwriting an existing emergency latch', () => {
    withRepository((repository) => {
      const emergency = repository.lock('emergency_stop', occurredAt);
      expect(repository.lockForStopFailure('normal_stop_failed', occurredAt)).toEqual(emergency);
      expect(repository.getLatch()).toEqual(emergency);
    });
  });

  it('recovers a failed emergency persistence marker into a durable lock', () => {
    withRepository((repository) => {
      let marked = true;
      const marker = {
        exists: () => marked,
        markFailed: () => {
          marked = true;
        },
        clear: () => {
          marked = false;
        },
      };

      expect(repository.recoverEmergencyPersistence(marker, occurredAt)).toMatchObject({
        locked: true,
        reason: 'emergency_latch_persistence_failed',
      });
      expect(marked).toBe(false);
      expect(repository.acquireLease('heavy_agent', 'session_1', occurredAt)).toBeUndefined();
    });
  });

  it('opens an initially closed execution gate only after durable startup checks pass', () => {
    withRepository((repository) => {
      let unlocked = false;
      const latch = repository.initializeExecutionGate(
        { exists: () => false, markFailed: () => undefined, clear: () => undefined },
        {
          unlockExecution: () => {
            unlocked = true;
          },
        },
        'server_runtime_12345678',
        occurredAt,
      );
      expect(latch.locked).toBe(false);
      expect(unlocked).toBe(true);
    });
  });

  it('keeps the execution gate closed after persisted emergency recovery', () => {
    withRepository((repository) => {
      let cleared = false;
      let unlocked = false;
      const latch = repository.initializeExecutionGate(
        {
          exists: () => true,
          markFailed: () => undefined,
          clear: () => {
            cleared = true;
          },
        },
        {
          unlockExecution: () => {
            unlocked = true;
          },
        },
        'server_runtime_12345678',
        occurredAt,
      );
      expect(latch.locked).toBe(true);
      expect(cleared).toBe(true);
      expect(unlocked).toBe(false);
    });
  });

  it('locks execution after application restart unless the prior runtime shut down cleanly', () => {
    withRepository((repository) => {
      const marker = { exists: () => false, markFailed: () => undefined, clear: () => undefined };
      let firstUnlocked = false;
      repository.initializeExecutionGate(
        marker,
        { unlockExecution: () => (firstUnlocked = true) },
        'server_runtime_12345678',
        occurredAt,
      );
      expect(firstUnlocked).toBe(true);

      let restartedUnlocked = false;
      expect(
        repository.initializeExecutionGate(
          marker,
          { unlockExecution: () => (restartedUnlocked = true) },
          'server_runtime_87654321',
          occurredAt,
        ),
      ).toMatchObject({ locked: true, reason: 'unclean_control_server_exit' });
      expect(restartedUnlocked).toBe(false);
    });
  });

  it('permits a later clean restart only after ownership is fully released', () => {
    withRepository((repository) => {
      const marker = { exists: () => false, markFailed: () => undefined, clear: () => undefined };
      repository.initializeExecutionGate(
        marker,
        { unlockExecution: () => undefined },
        'server_runtime_12345678',
        occurredAt,
      );
      expect(
        repository.markExecutionRuntimeClean(
          'server_runtime_12345678',
          { canUnlockExecution: () => false, executionLocked: () => false },
          occurredAt,
        ),
      ).toBe(false);
      expect(
        repository.markExecutionRuntimeClean(
          'server_runtime_12345678',
          { canUnlockExecution: () => true, executionLocked: () => true },
          occurredAt,
        ),
      ).toBe(false);
      expect(
        repository.markExecutionRuntimeClean(
          'server_runtime_12345678',
          { canUnlockExecution: () => true, executionLocked: () => false },
          occurredAt,
        ),
      ).toBe(true);
    });
  });
});

function withRepository(operation: (repository: SafetyRepository) => void): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation(new SafetyRepository(database));
  } finally {
    database.close();
  }
}
