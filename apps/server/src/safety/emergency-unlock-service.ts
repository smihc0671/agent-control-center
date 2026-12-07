import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProcessSupervisor } from '../sessions/process-supervisor.js';
import { SafetyRepository, type SafetyLatch } from './safety-repository.js';

export interface EmergencyUnlockRequest {
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly expectedGeneration: number;
  readonly idempotencyKey: string;
  readonly recentPassword: boolean;
  readonly authorize: () => boolean;
}

export class EmergencyUnlockService {
  readonly #database: DatabaseConnection;
  readonly #safety: SafetyRepository;
  readonly #audit: AuditRepository;
  readonly #journal: OperationJournal;
  readonly #supervisor: Pick<ProcessSupervisor, 'canUnlockExecution' | 'unlockExecution'>;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    supervisor: Pick<ProcessSupervisor, 'canUnlockExecution' | 'unlockExecution'>,
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#safety = new SafetyRepository(database);
    this.#audit = new AuditRepository(database);
    this.#journal = new OperationJournal(database);
    this.#supervisor = supervisor;
    this.#now = options.now ?? (() => new Date());
  }

  unlock(request: EmergencyUnlockRequest): SafetyLatch {
    validateRequest(request);
    if (!request.recentPassword || !request.authorize()) {
      this.#auditBestEffort(request, 'denied', 'authorization_failed');
      throw new Error('Emergency unlock authorization failed.');
    }
    if (!this.#supervisor.canUnlockExecution()) {
      this.#auditBestEffort(request, 'denied', 'process_exit_unverified');
      throw new Error('Emergency unlock requires verified process exit.');
    }
    const occurredAt = this.#now().toISOString();
    let result: { latch: SafetyLatch; replayed: boolean };
    try {
      result = this.#database.transaction((): { latch: SafetyLatch; replayed: boolean } => {
        const existing = this.#journal.getByKey(request.idempotencyKey);
        if (existing?.state === 'confirmed') {
          if (
            existing.operationType !== 'emergency.unlock' ||
            existing.targetId !== 'execution_gate'
          ) {
            throw new Error('Emergency unlock idempotency conflict.');
          }
          const current = this.#safety.getLatch();
          if (current.locked) throw new Error('Emergency unlock replay state conflict.');
          this.#appendAudit(request, occurredAt, 'replayed', current.generation);
          return { latch: current, replayed: true };
        }
        const unresolvedStop = this.#journal.getUnresolved('emergency.stop', 'managed_processes');
        if (unresolvedStop !== undefined) {
          throw new Error('Emergency unlock refused: an emergency stop operation is unresolved.');
        }
        const current = this.#safety.getLatch();
        if (!current.locked || current.generation !== request.expectedGeneration) {
          throw new Error('Emergency unlock refused: latch generation or state changed.');
        }
        let entry = this.#journal.prepare({
          idempotencyKey: request.idempotencyKey,
          operationType: 'emergency.unlock',
          targetId: 'execution_gate',
          occurredAt,
        });
        if (
          entry.state !== 'prepared' ||
          entry.operationType !== 'emergency.unlock' ||
          entry.targetId !== 'execution_gate'
        ) {
          throw new Error('Emergency unlock cannot be replayed.');
        }
        entry = this.#journal.transition(entry.id, entry.version, 'sent', occurredAt);
        const unlocked = this.#safety.unlock(request.expectedGeneration, occurredAt);
        if (unlocked === undefined)
          throw new Error('Emergency unlock refused: safety state conflict.');
        this.#appendAudit(request, occurredAt, 'succeeded', unlocked.generation);
        this.#journal.transition(entry.id, entry.version, 'confirmed', occurredAt, 'unlocked');
        return { latch: unlocked, replayed: false };
      });
    } catch (error) {
      this.#auditBestEffort(request, 'failed', 'state_conflict_or_persistence_failure');
      throw error;
    }
    if (!result.replayed) this.#supervisor.unlockExecution();
    return result.latch;
  }

  #auditBestEffort(
    request: EmergencyUnlockRequest,
    outcome: 'denied' | 'failed',
    reason: string,
  ): void {
    try {
      this.#audit.append({
        occurredAt: this.#now().toISOString(),
        actorId: request.actorId ?? 'owner',
        authSessionId: request.authSessionId,
        operation: 'emergency.unlock',
        targetType: 'execution_gate',
        outcome,
        correlationId: request.correlationId,
        details: { reason, expectedGeneration: request.expectedGeneration },
      });
    } catch {
      // Unlock stays denied when audit storage is unavailable.
    }
  }

  #appendAudit(
    request: EmergencyUnlockRequest,
    occurredAt: string,
    outcome: 'succeeded' | 'replayed',
    generation: number,
  ): void {
    this.#audit.append({
      occurredAt,
      actorId: request.actorId ?? 'owner',
      authSessionId: request.authSessionId,
      operation: 'emergency.unlock',
      targetType: 'execution_gate',
      outcome,
      correlationId: request.correlationId,
      details: { generation },
    });
  }
}

function validateRequest(request: EmergencyUnlockRequest): void {
  if (
    !validId(request.authSessionId) ||
    (request.actorId !== undefined && !validId(request.actorId)) ||
    !validId(request.correlationId) ||
    !validId(request.idempotencyKey) ||
    !Number.isSafeInteger(request.expectedGeneration) ||
    request.expectedGeneration < 1
  ) {
    throw new Error('Emergency unlock request is invalid.');
  }
}

function validId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value);
}
