import {
  canTransitionUnattendedTask,
  classifyTask,
  type ObservedUsage,
  type RotationCheckpointContent,
  type UnattendedTaskDefinition,
  type UnattendedTaskState,
  validateRotationCheckpointContent,
} from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import type { DatabaseConnection } from '../persistence/database.js';
import {
  canonicalCheckpointJson,
  mapUnattendedControl,
  mapUnattendedTask,
  serializeUnattendedUsage,
  unattendedHash,
  type UnattendedControlRow,
  type UnattendedTaskRow,
  validateUnattendedTimestamp,
} from './unattended-task-mapping.js';

export interface UnattendedSupervisorControl {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly generation: number;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface UnattendedTaskRecord extends UnattendedTaskDefinition {
  readonly state: UnattendedTaskState;
  readonly reason: string;
  readonly attempt: number;
  readonly workerSessionId?: string;
  readonly checkpoint?: RotationCheckpointContent;
  readonly checkpointHash?: string;
  readonly retryAt?: string;
  readonly quotaAttempt: number;
  readonly usage?: ObservedUsage;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export class UnattendedTaskRepository {
  readonly #database: DatabaseConnection;
  readonly #audit: AuditRepository;

  constructor(database: DatabaseConnection) {
    this.#database = database;
    this.#audit = new AuditRepository(database);
  }

  getControl(): UnattendedSupervisorControl {
    const row = this.#database.get(
      'SELECT * FROM unattended_supervisor_control WHERE singleton = 1',
    ) as UnattendedControlRow | undefined;
    if (row === undefined) throw new Error('Unattended supervisor control is missing.');
    return mapUnattendedControl(row);
  }

  setControl(input: {
    readonly expectedGeneration: number;
    readonly enabled: boolean;
    readonly paused: boolean;
    readonly reason: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): UnattendedSupervisorControl {
    validateReason(input.reason);
    validateUnattendedTimestamp(input.occurredAt);
    return this.#database.transaction(() => {
      const current = this.getControl();
      if (current.generation !== input.expectedGeneration) {
        throw new Error('Unattended supervisor control generation conflict.');
      }
      this.#database.run(
        `UPDATE unattended_supervisor_control
         SET enabled = ?, paused = ?, generation = generation + 1, reason = ?, updated_at = ?
         WHERE singleton = 1 AND generation = ?`,
        input.enabled ? 1 : 0,
        input.paused ? 1 : 0,
        input.reason,
        input.occurredAt,
        input.expectedGeneration,
      );
      const updated = this.getControl();
      if (updated.generation !== input.expectedGeneration + 1) {
        throw new Error('Unattended supervisor control generation conflict.');
      }
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.control',
        targetType: 'unattended_supervisor',
        outcome: input.enabled && !input.paused ? 'resumed' : 'paused',
        correlationId: input.correlationId,
        details: { enabled: input.enabled, paused: input.paused, reason: input.reason },
      });
      return updated;
    });
  }

  enqueue(input: {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly instruction: string;
    readonly kind: UnattendedTaskDefinition['kind'];
    readonly priority: number;
    readonly maximumAttempts: number;
    readonly providerId: 'omniroute';
    readonly modelId: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): UnattendedTaskRecord {
    validateDefinition(input);
    const classification = classifyTask({ kind: input.kind });
    if (classification.execution !== 'cloud_required') {
      throw new Error('Unattended tasks must use the approved cloud route.');
    }
    return this.#database.transaction(() => {
      const existing = this.get(input.id);
      if (existing !== undefined) return existing;
      this.#database.run(
        `INSERT INTO unattended_tasks (
           id, project_id, title, instruction, kind, reasoning, execution, priority,
           state, reason, provider_id, model_id, maximum_attempts, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'cloud_required', ?, 'queued', 'queued', ?, ?, ?, ?, ?)`,
        input.id,
        input.projectId,
        input.title,
        input.instruction,
        input.kind,
        classification.reasoning,
        input.priority,
        input.providerId,
        input.modelId,
        input.maximumAttempts,
        input.occurredAt,
        input.occurredAt,
      );
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.task',
        targetType: 'task',
        targetId: input.id,
        outcome: 'queued',
        correlationId: input.correlationId,
        details: { projectId: input.projectId, kind: input.kind, priority: input.priority },
      });
      return this.getRequired(input.id);
    });
  }

  get(id: string): UnattendedTaskRecord | undefined {
    const row = this.#database.get('SELECT * FROM unattended_tasks WHERE id = ?', id);
    return row === undefined ? undefined : mapUnattendedTask(row as UnattendedTaskRow);
  }

  nextRunnable(now: string): UnattendedTaskRecord | undefined {
    validateUnattendedTimestamp(now);
    const row = this.#database.get(
      `SELECT * FROM unattended_tasks
       WHERE state IN ('queued','ready_to_continue','waiting_for_provider_quota','paused_for_owner')
         AND (retry_at IS NULL OR retry_at <= ?)
       ORDER BY priority DESC, created_at, id LIMIT 1`,
      now,
    );
    return row === undefined ? undefined : mapUnattendedTask(row as UnattendedTaskRow);
  }

  nextRetryAt(): string | undefined {
    const row = this.#database.get(
      `SELECT retry_at FROM unattended_tasks
       WHERE state = 'waiting_for_provider_quota' AND retry_at IS NOT NULL
       ORDER BY retry_at LIMIT 1`,
    ) as { readonly retry_at: string } | undefined;
    if (row === undefined) return undefined;
    validateUnattendedTimestamp(row.retry_at);
    return row.retry_at;
  }

  listNonterminal(): UnattendedTaskRecord[] {
    return this.#database
      .all(
        `SELECT * FROM unattended_tasks
         WHERE state NOT IN ('completed','failed','cancelled')
         ORDER BY priority DESC, created_at, id`,
      )
      .map((row) => mapUnattendedTask(row as UnattendedTaskRow));
  }

  getActive(): UnattendedTaskRecord | undefined {
    const row = this.#database.get(
      `SELECT * FROM unattended_tasks
       WHERE state IN (
         'starting_worker','running','waiting_for_approval','checkpoint_requested',
         'checkpointing','stopping_worker'
       )
       ORDER BY updated_at, id LIMIT 1`,
    );
    return row === undefined ? undefined : mapUnattendedTask(row as UnattendedTaskRow);
  }

  getStartingWorker(): UnattendedTaskRecord | undefined {
    const row = this.#database.get(
      `SELECT * FROM unattended_tasks
       WHERE state = 'starting_worker'
       ORDER BY updated_at, id LIMIT 1`,
    );
    return row === undefined ? undefined : mapUnattendedTask(row as UnattendedTaskRow);
  }

  listInterruptedWorkers(): UnattendedTaskRecord[] {
    return this.#database
      .all(
        `SELECT * FROM unattended_tasks
       WHERE state = 'attention_required'
          AND reason IN (
            'supervisor_restart_worker_outcome_unknown',
            'supervisor_restart_stopping_worker',
             'owner_cancel_worker_outcome_unknown',
             'emergency_stop_worker_outcome_unknown',
             'host_shutdown_worker_outcome_unknown',
             'execution_gate_closed_worker_outcome_unknown',
            'completed_worker_cleanup_unverified',
           'rotation_worker_stop_unverified'
         )
         AND worker_session_id IS NOT NULL
       ORDER BY updated_at, id`,
      )
      .map((row) => mapUnattendedTask(row as UnattendedTaskRow));
  }

  getUnresolvedWorker(): UnattendedTaskRecord | undefined {
    const row = this.#database.get(
      `SELECT * FROM unattended_tasks
       WHERE state = 'attention_required' AND (
         worker_session_id IS NOT NULL OR reason IN (
           'worker_start_outcome_unknown',
           'worker_start_not_observed',
           'worker_start_reconciliation_failed',
           'owner_cancel_start_outcome_unknown',
           'host_shutdown_start_outcome_unknown'
         )
       )
       ORDER BY updated_at, id LIMIT 1`,
    );
    return row === undefined ? undefined : mapUnattendedTask(row as UnattendedTaskRow);
  }

  transition(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly to: UnattendedTaskState;
    readonly reason: string;
    readonly correlationId: string;
    readonly occurredAt: string;
    readonly workerSessionId?: string | null;
    readonly attempt?: number;
    readonly retryAt?: string | null;
    readonly quotaAttempt?: number;
    readonly usage?: ObservedUsage;
  }): UnattendedTaskRecord {
    validateReason(input.reason);
    validateUnattendedTimestamp(input.occurredAt);
    if (input.retryAt !== undefined && input.retryAt !== null)
      validateUnattendedTimestamp(input.retryAt);
    if (input.workerSessionId !== undefined && input.workerSessionId !== null) {
      validateIdentity(input.workerSessionId, 'worker session identity');
    }
    if (
      input.attempt !== undefined &&
      (!Number.isSafeInteger(input.attempt) || input.attempt < 0)
    ) {
      throw new Error('Unattended task attempt is invalid.');
    }
    if (
      input.quotaAttempt !== undefined &&
      (!Number.isSafeInteger(input.quotaAttempt) || input.quotaAttempt < 0)
    ) {
      throw new Error('Unattended task quota attempt is invalid.');
    }
    const usageJson = input.usage === undefined ? undefined : serializeUnattendedUsage(input.usage);
    return this.#database.transaction(() => {
      const current = this.getRequired(input.id);
      if (current.version !== input.expectedVersion) {
        throw new Error('Unattended task version conflict.');
      }
      if (!canTransitionUnattendedTask(current.state, input.to)) {
        throw new Error(`Invalid unattended task transition: ${current.state} to ${input.to}.`);
      }
      this.#database.run(
        `UPDATE unattended_tasks
         SET state = ?, reason = ?, worker_session_id = ?, attempt = ?, retry_at = ?,
             quota_attempt = ?, usage_json = COALESCE(?, usage_json), updated_at = ?,
             version = version + 1
         WHERE id = ? AND version = ?`,
        input.to,
        input.reason,
        input.workerSessionId === undefined
          ? (current.workerSessionId ?? null)
          : input.workerSessionId,
        input.attempt ?? current.attempt,
        input.retryAt === undefined ? (current.retryAt ?? null) : input.retryAt,
        input.quotaAttempt ?? current.quotaAttempt,
        usageJson ?? null,
        input.occurredAt,
        input.id,
        input.expectedVersion,
      );
      const updated = this.getRequired(input.id);
      if (updated.version !== input.expectedVersion + 1) {
        throw new Error('Unattended task version conflict.');
      }
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.task',
        targetType: 'task',
        targetId: input.id,
        outcome: 'transitioned',
        correlationId: input.correlationId,
        details: { from: current.state, to: input.to, reason: input.reason },
      });
      return updated;
    });
  }

  persistCheckpoint(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly checkpoint: RotationCheckpointContent;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): UnattendedTaskRecord {
    validateRotationCheckpointContent(input.checkpoint);
    validateUnattendedTimestamp(input.occurredAt);
    const checkpointJson = canonicalCheckpointJson(input.checkpoint);
    if (Buffer.byteLength(checkpointJson, 'utf8') > 262_144) {
      throw new Error('Unattended task checkpoint exceeds the bounded size.');
    }
    return this.#database.transaction(() => {
      const current = this.getRequired(input.id);
      if (current.version !== input.expectedVersion) {
        throw new Error('Unattended task version conflict.');
      }
      if (current.state !== 'checkpointing') {
        throw new Error('Unattended task is not checkpointing.');
      }
      if (
        input.checkpoint.taskId !== current.id ||
        input.checkpoint.projectId !== current.projectId ||
        input.checkpoint.sourceSessionId !== current.workerSessionId
      ) {
        throw new Error('Unattended task checkpoint identity does not match.');
      }
      this.#database.run(
        `UPDATE unattended_tasks
         SET reason = 'checkpoint_verified', checkpoint_json = ?,
             checkpoint_hash = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
        checkpointJson,
        unattendedHash(checkpointJson),
        input.occurredAt,
        input.id,
        input.expectedVersion,
      );
      const updated = this.getRequired(input.id);
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.checkpoint',
        targetType: 'task',
        targetId: input.id,
        outcome: 'verified',
        correlationId: input.correlationId,
        details: { sourceSessionId: input.checkpoint.sourceSessionId },
      });
      return updated;
    });
  }

  confirmInterruptedCleanup(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): UnattendedTaskRecord {
    validateUnattendedTimestamp(input.occurredAt);
    return this.#database.transaction(() => {
      const current = this.getRequired(input.id);
      if (
        current.version !== input.expectedVersion ||
        current.state !== 'attention_required' ||
        current.workerSessionId === undefined
      ) {
        throw new Error('Interrupted unattended worker cleanup state is invalid.');
      }
      this.#database.run(
        `UPDATE unattended_tasks
         SET reason = 'supervisor_restart_worker_cleanup_confirmed', worker_session_id = NULL,
             updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
        input.occurredAt,
        input.id,
        input.expectedVersion,
      );
      const updated = this.getRequired(input.id);
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.task',
        targetType: 'task',
        targetId: input.id,
        outcome: 'cleanup_confirmed',
        correlationId: input.correlationId,
        details: { reason: 'supervisor_restart_worker_cleanup_confirmed' },
      });
      return updated;
    });
  }

  confirmRotationCleanup(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): UnattendedTaskRecord {
    validateUnattendedTimestamp(input.occurredAt);
    return this.#database.transaction(() => {
      const current = this.getRequired(input.id);
      if (
        current.version !== input.expectedVersion ||
        current.state !== 'stopping_worker' ||
        current.checkpoint === undefined ||
        current.workerSessionId === undefined
      ) {
        throw new Error('Unattended rotation cleanup state is invalid.');
      }
      this.#database.run(
        `UPDATE unattended_tasks
         SET state = 'ready_to_continue', reason = 'rotation_worker_stop_confirmed',
             worker_session_id = NULL, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
        input.occurredAt,
        input.id,
        input.expectedVersion,
      );
      const updated = this.getRequired(input.id);
      this.#audit.append({
        occurredAt: input.occurredAt,
        operation: 'unattended.task',
        targetType: 'task',
        targetId: input.id,
        outcome: 'transitioned',
        correlationId: input.correlationId,
        details: {
          from: 'stopping_worker',
          to: 'ready_to_continue',
          reason: 'rotation_worker_stop_confirmed',
        },
      });
      return updated;
    });
  }

  recoverInterrupted(correlationId: string, occurredAt: string): UnattendedTaskRecord[] {
    validateUnattendedTimestamp(occurredAt);
    const recovered: UnattendedTaskRecord[] = [];
    for (const task of this.listNonterminal()) {
      if (!unrecoverableInterruptedStates.has(task.state)) continue;
      const interruptedStop = task.state === 'stopping_worker';
      recovered.push(
        this.transition({
          id: task.id,
          expectedVersion: task.version,
          to: 'attention_required',
          reason: interruptedStop
            ? 'supervisor_restart_stopping_worker'
            : 'supervisor_restart_worker_outcome_unknown',
          correlationId,
          occurredAt,
          ...(task.workerSessionId === undefined ? {} : { workerSessionId: task.workerSessionId }),
        }),
      );
    }
    return recovered;
  }

  private getRequired(id: string): UnattendedTaskRecord {
    const task = this.get(id);
    if (task === undefined) throw new Error('Unattended task not found.');
    return task;
  }
}

const unrecoverableInterruptedStates = new Set<UnattendedTaskState>([
  'running',
  'waiting_for_approval',
  'checkpoint_requested',
  'checkpointing',
  'stopping_worker',
]);

function validateDefinition(input: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly instruction: string;
  readonly priority: number;
  readonly maximumAttempts: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly occurredAt: string;
}): void {
  validateIdentity(input.id, 'identity');
  validateIdentity(input.projectId, 'project identity');
  if (input.title.length < 1 || input.title.length > 200 || input.title.includes('\0')) {
    throw new Error('Unattended task title is invalid.');
  }
  if (
    input.instruction.length < 1 ||
    Buffer.byteLength(input.instruction, 'utf8') > 65_536 ||
    input.instruction.includes('\0')
  ) {
    throw new Error('Unattended task instruction is invalid.');
  }
  if (!Number.isSafeInteger(input.priority) || input.priority < 0 || input.priority > 100) {
    throw new Error('Unattended task priority is invalid.');
  }
  if (
    !Number.isSafeInteger(input.maximumAttempts) ||
    input.maximumAttempts < 1 ||
    input.maximumAttempts > 20
  ) {
    throw new Error('Unattended task maximum attempts is invalid.');
  }
  if (
    input.providerId !== 'omniroute' ||
    input.modelId.length < 1 ||
    input.modelId.length > 200 ||
    !/^[A-Za-z0-9._:/-]+$/u.test(input.modelId)
  ) {
    throw new Error('Unattended task cloud route is invalid.');
  }
  validateUnattendedTimestamp(input.occurredAt);
}

function validateIdentity(value: string, label: string): void {
  if (value.length < 1 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/u.test(value)) {
    throw new Error(`Unattended task ${label} is invalid.`);
  }
}

function validateReason(value: string): void {
  if (value.length < 1 || value.length > 256 || value.includes('\0')) {
    throw new Error('Unattended task reason is invalid.');
  }
}
