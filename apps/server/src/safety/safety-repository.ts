import type { DatabaseConnection } from '../persistence/database.js';

export type LeaseKind = 'managed_session' | 'heavy_agent' | 'build_test';

export interface WorkLease {
  readonly kind: LeaseKind;
  readonly ownerId: string;
  readonly generation: number;
  readonly acquiredAt: string;
}

export interface SafetyLatch {
  readonly locked: boolean;
  readonly generation: number;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface EmergencyPersistenceMarker {
  markFailed(): void;
  clear(): void;
  exists(): boolean;
}

export class SafetyRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  getLatch(): SafetyLatch {
    const row = this.#database.get('SELECT * FROM safety_latch WHERE singleton = 1') as {
      locked: number;
      generation: number;
      reason: string | null;
      updated_at: string;
    };
    return {
      locked: row.locked === 1,
      generation: row.generation,
      updatedAt: row.updated_at,
      ...(row.reason === null ? {} : { reason: row.reason }),
    };
  }

  lock(reason: string, occurredAt: string): SafetyLatch {
    if (reason.length < 1 || reason.length > 512) throw new Error('Invalid safety-latch reason.');
    this.#database.run(
      `UPDATE safety_latch
       SET locked = 1, generation = generation + 1, reason = ?, updated_at = ?
       WHERE singleton = 1`,
      reason,
      occurredAt,
    );
    return this.getLatch();
  }

  lockForStopFailure(reason: string, occurredAt: string): SafetyLatch {
    const current = this.getLatch();
    return current.locked ? current : this.lock(reason, occurredAt);
  }

  tryLockEmergency(reason: string, occurredAt: string): SafetyLatch {
    this.#database.execute('PRAGMA busy_timeout = 0');
    try {
      return this.lock(reason, occurredAt);
    } finally {
      try {
        this.#database.execute('PRAGMA busy_timeout = 5000');
      } catch {
        // The next database operation must fail visibly rather than delay emergency termination.
      }
    }
  }

  lockForStartupFailure(reason: string, occurredAt: string): SafetyLatch {
    return this.#database.transaction(() => {
      const current = this.getLatch();
      if (current.locked) return current;
      return this.lock(reason, occurredAt);
    });
  }

  unlock(expectedGeneration: number, occurredAt: string): SafetyLatch | undefined {
    const unresolved = this.#database.get(
      `SELECT 1 FROM operation_journal
       WHERE operation_type = 'emergency.stop' AND state IN ('prepared','sent','unknown')
       LIMIT 1`,
    );
    if (unresolved !== undefined) return undefined;
    this.#database.run(
      `UPDATE safety_latch
       SET locked = 0, generation = generation + 1, reason = NULL, updated_at = ?
       WHERE singleton = 1 AND locked = 1 AND generation = ?`,
      occurredAt,
      expectedGeneration,
    );
    const latch = this.getLatch();
    return latch.generation === expectedGeneration + 1 && !latch.locked ? latch : undefined;
  }

  recoverEmergencyPersistence(marker: EmergencyPersistenceMarker, occurredAt: string): SafetyLatch {
    if (!marker.exists()) return this.getLatch();
    const latch = this.lockForStartupFailure('emergency_latch_persistence_failed', occurredAt);
    marker.clear();
    return latch;
  }

  initializeExecutionGate(
    marker: EmergencyPersistenceMarker,
    supervisor: { unlockExecution(): void },
    runtimeId: string,
    occurredAt: string,
  ): SafetyLatch {
    validateRuntimeId(runtimeId);
    const markerExists = marker.exists();
    const latch = this.#database.transaction(() => {
      const guard = this.#database.get(
        'SELECT dirty FROM execution_runtime_guard WHERE singleton = 1',
      ) as { dirty: number } | undefined;
      if (guard === undefined || (guard.dirty !== 0 && guard.dirty !== 1)) {
        throw new Error('Execution runtime guard is invalid.');
      }
      let current = this.getLatch();
      if (!current.locked && (markerExists || guard.dirty === 1)) {
        current = this.lock(
          markerExists ? 'emergency_latch_persistence_failed' : 'unclean_control_server_exit',
          occurredAt,
        );
      }
      this.#database.run(
        `UPDATE execution_runtime_guard
         SET dirty = 1, runtime_id = ?, updated_at = ?
         WHERE singleton = 1`,
        runtimeId,
        occurredAt,
      );
      return current;
    });
    if (markerExists) marker.clear();
    if (!latch.locked) supervisor.unlockExecution();
    return latch;
  }

  markExecutionRuntimeClean(
    runtimeId: string,
    supervisor: { canUnlockExecution(): boolean; executionLocked(): boolean },
    occurredAt: string,
  ): boolean {
    validateRuntimeId(runtimeId);
    if (!supervisor.canUnlockExecution() || supervisor.executionLocked()) return false;
    this.#database.run(
      `UPDATE execution_runtime_guard
       SET dirty = 0, runtime_id = NULL, updated_at = ?
       WHERE singleton = 1 AND dirty = 1 AND runtime_id = ?`,
      occurredAt,
      runtimeId,
    );
    const guard = this.#database.get(
      'SELECT dirty, runtime_id FROM execution_runtime_guard WHERE singleton = 1',
    ) as { dirty: number; runtime_id: string | null };
    return guard.dirty === 0 && guard.runtime_id === null;
  }

  acquireLease(kind: LeaseKind, ownerId: string, occurredAt: string): WorkLease | undefined {
    return this.#database.transaction(() =>
      this.acquireLeaseInTransaction(kind, ownerId, occurredAt),
    );
  }

  getLease(kind: LeaseKind): WorkLease | undefined {
    const row = this.#database.get(
      'SELECT kind, owner_id, generation, acquired_at FROM work_leases WHERE kind = ?',
      kind,
    ) as
      | {
          kind: LeaseKind;
          owner_id: string;
          generation: number;
          acquired_at: string;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          kind: row.kind,
          ownerId: row.owner_id,
          generation: row.generation,
          acquiredAt: row.acquired_at,
        };
  }

  acquireLeaseInTransaction(
    kind: LeaseKind,
    ownerId: string,
    occurredAt: string,
  ): WorkLease | undefined {
    if (this.getLatch().locked) return undefined;
    const active = this.#database.get('SELECT owner_id FROM work_leases WHERE kind = ?', kind);
    if (active !== undefined) return undefined;
    this.#database.run(
      'UPDATE lease_generations SET generation = generation + 1 WHERE kind = ?',
      kind,
    );
    const generation = (
      this.#database.get('SELECT generation FROM lease_generations WHERE kind = ?', kind) as {
        generation: number;
      }
    ).generation;
    this.#database.run(
      'INSERT INTO work_leases (kind, owner_id, generation, acquired_at) VALUES (?, ?, ?, ?)',
      kind,
      ownerId,
      generation,
      occurredAt,
    );
    return { kind, ownerId, generation, acquiredAt: occurredAt };
  }

  releaseLease(lease: WorkLease): boolean {
    this.#database.run(
      'DELETE FROM work_leases WHERE kind = ? AND owner_id = ? AND generation = ?',
      lease.kind,
      lease.ownerId,
      lease.generation,
    );
    return this.getLease(lease.kind) === undefined;
  }
}

function validateRuntimeId(runtimeId: string): void {
  if (runtimeId.length < 16 || runtimeId.length > 128 || !/^[A-Za-z0-9_-]+$/u.test(runtimeId)) {
    throw new Error('Execution runtime ID is invalid.');
  }
}
