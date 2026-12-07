import type { ProcessIdentity } from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type {
  EmergencyStopTarget,
  ProcessSupervisor,
  StopProcessResult,
} from '../sessions/process-supervisor.js';
import type { EmergencyPersistenceMarker } from './safety-repository.js';
import { SafetyRepository, type SafetyLatch } from './safety-repository.js';

export interface EmergencyStopRequest {
  readonly idempotencyKey: string;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly authorize: () => boolean;
  readonly gracefulAbort?: (target: EmergencyStopTarget, signal: AbortSignal) => Promise<void>;
  readonly gracefulTimeoutMilliseconds: number;
  readonly forceTimeoutMilliseconds: number;
}

export interface EmergencyTargetResult {
  readonly runtimeId: string;
  readonly identity: ProcessIdentity;
  readonly status: StopProcessResult['status'];
  readonly forced: boolean;
}

export interface EmergencyStopResult {
  readonly status: 'stopped' | 'attention_required';
  readonly latchPersisted: boolean;
  readonly targets: readonly EmergencyTargetResult[];
  readonly replayed: boolean;
}

interface EmergencySupervisor {
  lockExecutionAndSnapshot(): readonly EmergencyStopTarget[];
  executionGeneration(): number;
  emergencyStop(
    input: Parameters<ProcessSupervisor['emergencyStop']>[0],
  ): Promise<StopProcessResult>;
}

export class EmergencyStopService {
  readonly #database: DatabaseConnection;
  readonly #safety: SafetyRepository;
  readonly #audit: AuditRepository;
  readonly #journal: OperationJournal;
  readonly #supervisor: EmergencySupervisor;
  readonly #marker: EmergencyPersistenceMarker;
  readonly #now: () => Date;
  #active:
    | {
        readonly idempotencyKey: string;
        readonly authSessionId: string;
        readonly generation: number;
        readonly result: Promise<EmergencyStopResult>;
      }
    | undefined;

  constructor(
    database: DatabaseConnection,
    supervisor: EmergencySupervisor,
    marker: EmergencyPersistenceMarker,
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#safety = new SafetyRepository(database);
    this.#audit = new AuditRepository(database);
    this.#journal = new OperationJournal(database);
    this.#supervisor = supervisor;
    this.#marker = marker;
    this.#now = options.now ?? (() => new Date());
  }

  stop(request: EmergencyStopRequest): Promise<EmergencyStopResult> {
    validateRequest(request);
    if (!request.authorize()) {
      this.#auditBestEffort(request, 'denied', { reason: 'authorization_failed' });
      throw new Error('Emergency stop authorization failed.');
    }
    const generation = this.#supervisor.executionGeneration();
    if (this.#active?.generation === generation) {
      if (
        this.#active.idempotencyKey !== request.idempotencyKey ||
        this.#active.authSessionId !== request.authSessionId
      ) {
        throw new Error('Emergency stop idempotency conflict.');
      }
      return this.#active.result.then((result) => {
        this.#auditBestEffort(request, 'replayed', {
          targetCount: result.targets.length,
          status: result.status,
          idempotencyKey: request.idempotencyKey,
        });
        return { ...result, replayed: true };
      });
    }
    const existing = this.#existingOperation(request.idempotencyKey);
    if (existing === 'unavailable') {
      this.#auditBestEffort(request, 'persistence_unavailable', {
        phase: 'idempotency_check',
      });
    } else if (existing !== undefined) throw new Error('Emergency stop idempotency conflict.');

    const targets = this.#supervisor.lockExecutionAndSnapshot();
    const stopping = this.#stopTargets(request, targets);
    this.#active = {
      idempotencyKey: request.idempotencyKey,
      authSessionId: request.authSessionId,
      generation,
      result: stopping,
    };
    return stopping;
  }

  #existingOperation(idempotencyKey: string): JournalEntry | 'unavailable' | undefined {
    try {
      return this.#immediate(() => this.#journal.getByKey(idempotencyKey));
    } catch {
      return 'unavailable';
    }
  }

  async #stopTargets(
    request: EmergencyStopRequest,
    targets: readonly EmergencyStopTarget[],
  ): Promise<EmergencyStopResult> {
    const occurredAt = this.#now().toISOString();
    const gracefulAbort = request.gracefulAbort;
    let latchPersisted = false;
    let markerPersisted = false;
    let entry: JournalEntry | undefined;
    try {
      this.#marker.markFailed();
      markerPersisted = true;
    } catch {
      // The durable database latch remains the second independent persistence attempt.
    }
    try {
      const latch = this.#safety.tryLockEmergency('emergency_stop', occurredAt);
      latchPersisted = validLockedLatch(latch);
      if (!latchPersisted) throw new Error('Emergency latch did not lock.');
      try {
        this.#marker.clear();
        markerPersisted = false;
      } catch {
        // A stale marker is conservative: startup will preserve the durable lock.
      }
    } catch {
      // Retained Job ownership remains available even when all SQLite writes fail.
    }
    if (latchPersisted) {
      try {
        entry = this.#immediate(() =>
          this.#journal.prepare({
            idempotencyKey: request.idempotencyKey,
            operationType: 'emergency.stop',
            targetId: 'managed_processes',
            occurredAt,
          }),
        );
        if (
          entry.operationType !== 'emergency.stop' ||
          entry.targetId !== 'managed_processes' ||
          entry.state !== 'prepared'
        ) {
          entry = undefined;
        } else {
          const prepared = entry;
          entry = this.#immediate(() =>
            this.#journal.transition(
              prepared.id,
              prepared.version,
              'sent',
              this.#now().toISOString(),
            ),
          );
        }
      } catch {
        entry = undefined;
      }
    }

    this.#auditBestEffort(request, 'attempted', {
      targetCount: targets.length,
      latchPersisted,
      markerPersisted,
      idempotencyKey: request.idempotencyKey,
    });
    const results = await Promise.all(
      targets.map(async (target): Promise<EmergencyTargetResult> => {
        try {
          const result = await this.#supervisor.emergencyStop({
            target,
            ...(gracefulAbort === undefined
              ? {}
              : { gracefulAbort: (signal) => gracefulAbort(target, signal) }),
            gracefulTimeoutMilliseconds: request.gracefulTimeoutMilliseconds,
            forceTimeoutMilliseconds: request.forceTimeoutMilliseconds,
          });
          return { runtimeId: target.runtimeId, identity: target.identity, ...result };
        } catch {
          return {
            runtimeId: target.runtimeId,
            identity: target.identity,
            status: 'stop_failed',
            forced: false,
          };
        }
      }),
    );
    const status =
      (latchPersisted || markerPersisted) && results.every((result) => result.status === 'stopped')
        ? 'stopped'
        : 'attention_required';
    if (entry?.state === 'sent') {
      try {
        const sent = entry;
        this.#immediate(() =>
          this.#journal.transition(
            sent.id,
            sent.version,
            status === 'stopped' ? 'confirmed' : 'unknown',
            this.#now().toISOString(),
            status,
          ),
        );
      } catch {
        // The lock and observed process result remain authoritative over journal availability.
      }
    }
    this.#auditBestEffort(request, status, {
      targetCount: results.length,
      stoppedCount: results.filter((result) => result.status === 'stopped').length,
      latchPersisted,
      markerPersisted,
      idempotencyKey: request.idempotencyKey,
    });
    return { status, latchPersisted, targets: results, replayed: false };
  }

  #auditBestEffort(
    request: EmergencyStopRequest,
    outcome: string,
    details: Readonly<Record<string, unknown>>,
  ): void {
    try {
      this.#immediate(() =>
        this.#audit.append({
          occurredAt: this.#now().toISOString(),
          actorId: request.actorId ?? 'owner',
          authSessionId: request.authSessionId,
          operation: 'emergency.stop',
          targetType: 'managed_processes',
          outcome,
          correlationId: request.correlationId,
          details,
        }),
      );
    } catch {
      // Audit cannot be made authoritative over emergency process termination availability.
    }
  }

  #immediate<T>(operation: () => T): T {
    this.#database.execute('PRAGMA busy_timeout = 0');
    try {
      return operation();
    } finally {
      try {
        this.#database.execute('PRAGMA busy_timeout = 5000');
      } catch {
        /* Termination remains available. */
      }
    }
  }
}

function validateRequest(request: EmergencyStopRequest): void {
  if (
    !validId(request.authSessionId) ||
    !validId(request.correlationId) ||
    !validId(request.idempotencyKey) ||
    !validTimeout(request.gracefulTimeoutMilliseconds) ||
    !validTimeout(request.forceTimeoutMilliseconds)
  ) {
    throw new Error('Emergency stop request is invalid.');
  }
}

function validId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value);
}

function validTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 300_000;
}

function validLockedLatch(latch: SafetyLatch): boolean {
  return latch.locked && latch.reason === 'emergency_stop';
}
