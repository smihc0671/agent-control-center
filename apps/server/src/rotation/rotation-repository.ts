import { createHash, randomUUID } from 'node:crypto';

import {
  canTransitionRotation,
  type RotationCheckpointContent,
  type RotationState,
  validateRotationCheckpointContent,
} from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import type { DatabaseConnection } from '../persistence/database.js';

export interface RotationRun {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly sourceSessionId: string;
  readonly nextSessionId?: string;
  readonly state: RotationState;
  readonly reason: string;
  readonly checkpointId?: string;
  readonly retryAt?: string;
  readonly quotaAttempt: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface RotationCheckpoint extends RotationCheckpointContent {
  readonly id: string;
  readonly rotationId: string;
  readonly schemaVersion: 1;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly acknowledgedAt?: string;
  readonly invalidatedAt?: string;
  readonly version: number;
}

export class RotationRepository {
  readonly #database: DatabaseConnection;
  readonly #audit: AuditRepository;

  constructor(database: DatabaseConnection) {
    this.#database = database;
    this.#audit = new AuditRepository(database);
  }

  create(input: {
    readonly id: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly sourceSessionId: string;
    readonly reason: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): RotationRun {
    validateIdentity(input.id, 'rotation identity');
    validateIdentity(input.projectId, 'project identity');
    validateIdentity(input.taskId, 'task identity');
    validateIdentity(input.sourceSessionId, 'source session identity');
    validateReason(input.reason);
    validateTimestamp(input.occurredAt);
    return this.#database.transaction(() => {
      this.#database.run(
        `INSERT INTO session_rotation_runs (
           id, project_id, task_id, source_session_id, state, reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
        input.id,
        input.projectId,
        input.taskId,
        input.sourceSessionId,
        input.reason,
        input.occurredAt,
        input.occurredAt,
      );
      this.#appendAudit(input.id, 'created', input.correlationId, input.occurredAt, {
        projectId: input.projectId,
        taskId: input.taskId,
        sourceSessionId: input.sourceSessionId,
      });
      return this.getRequired(input.id);
    });
  }

  get(id: string): RotationRun | undefined {
    const row = this.#database.get('SELECT * FROM session_rotation_runs WHERE id = ?', id);
    return row === undefined ? undefined : mapRotation(row as RotationRow);
  }

  getByTask(projectId: string, taskId: string): RotationRun | undefined {
    const row = this.#database.get(
      'SELECT * FROM session_rotation_runs WHERE project_id = ? AND task_id = ?',
      projectId,
      taskId,
    );
    return row === undefined ? undefined : mapRotation(row as RotationRow);
  }

  transition(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly to: RotationState;
    readonly reason: string;
    readonly correlationId: string;
    readonly occurredAt: string;
    readonly retryAt?: string;
    readonly quotaAttempt?: number;
    readonly nextSessionId?: string;
  }): RotationRun {
    validateReason(input.reason);
    validateTimestamp(input.occurredAt);
    if (input.retryAt !== undefined) validateTimestamp(input.retryAt);
    if (
      input.quotaAttempt !== undefined &&
      (!Number.isSafeInteger(input.quotaAttempt) || input.quotaAttempt < 0)
    ) {
      throw new Error('Rotation quota attempt is invalid.');
    }
    if (input.nextSessionId !== undefined)
      validateIdentity(input.nextSessionId, 'next session identity');
    return this.#database.transaction(() => {
      const current = this.getRequired(input.id);
      if (current.version !== input.expectedVersion) throw new Error('Rotation version conflict.');
      if (!canTransitionRotation(current.state, input.to)) {
        throw new Error(`Invalid rotation transition: ${current.state} to ${input.to}.`);
      }
      this.#database.run(
        `UPDATE session_rotation_runs
         SET state = ?, reason = ?, retry_at = ?, quota_attempt = ?, next_session_id = ?,
             updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
        input.to,
        input.reason,
        input.retryAt ?? null,
        input.quotaAttempt ?? current.quotaAttempt,
        input.nextSessionId ?? current.nextSessionId ?? null,
        input.occurredAt,
        input.id,
        input.expectedVersion,
      );
      const updated = this.getRequired(input.id);
      if (updated.version !== input.expectedVersion + 1)
        throw new Error('Rotation version conflict.');
      this.#appendAudit(input.id, 'transitioned', input.correlationId, input.occurredAt, {
        from: current.state,
        to: input.to,
        reason: input.reason,
      });
      return updated;
    });
  }

  persistCheckpoint(
    rotationId: string,
    expectedVersion: number,
    content: RotationCheckpointContent,
    correlationId: string,
    occurredAt: string,
  ): { readonly rotation: RotationRun; readonly checkpoint: RotationCheckpoint } {
    validateRotationCheckpointContent(content);
    validateTimestamp(occurredAt);
    const contentJson = canonicalCheckpointJson(content);
    if (Buffer.byteLength(contentJson, 'utf8') > 262_144) {
      throw new Error('Rotation checkpoint exceeds the bounded size.');
    }
    return this.#database.transaction(() => {
      const rotation = this.getRequired(rotationId);
      if (rotation.version !== expectedVersion) throw new Error('Rotation version conflict.');
      if (rotation.state !== 'checkpointing') {
        throw new Error('Rotation is not accepting a checkpoint.');
      }
      if (
        rotation.projectId !== content.projectId ||
        rotation.taskId !== content.taskId ||
        rotation.sourceSessionId !== content.sourceSessionId
      ) {
        throw new Error('Rotation checkpoint identity does not match.');
      }
      if (this.getCheckpointByRotation(rotationId) !== undefined) {
        throw new Error('Rotation checkpoint already exists.');
      }
      const checkpointId = randomUUID();
      this.#database.run(
        `INSERT INTO rotation_checkpoints (
           id, rotation_id, schema_version, project_id, task_id, source_session_id,
           source_native_session_id, content_json, content_hash, created_at
         ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        checkpointId,
        rotationId,
        content.projectId,
        content.taskId,
        content.sourceSessionId,
        content.sourceNativeSessionId ?? null,
        contentJson,
        hash(contentJson),
        occurredAt,
      );
      this.#database.run(
        `UPDATE session_rotation_runs
         SET checkpoint_id = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
        checkpointId,
        occurredAt,
        rotationId,
        expectedVersion,
      );
      this.#appendAudit(rotationId, 'checkpoint_persisted', correlationId, occurredAt, {
        checkpointId,
        schemaVersion: 1,
      });
      return {
        rotation: this.getRequired(rotationId),
        checkpoint: this.getCheckpointRequired(checkpointId),
      };
    });
  }

  acknowledgeCheckpoint(
    rotationId: string,
    expectedRotationVersion: number,
    expectedCheckpointHash: string,
    correlationId: string,
    occurredAt: string,
  ): { readonly rotation: RotationRun; readonly checkpoint: RotationCheckpoint } {
    validateTimestamp(occurredAt);
    return this.#database.transaction(() => {
      const rotation = this.getRequired(rotationId);
      if (rotation.version !== expectedRotationVersion)
        throw new Error('Rotation version conflict.');
      if (rotation.state !== 'checkpointing') throw new Error('Rotation is not checkpointing.');
      const checkpoint = this.requireValidCheckpoint(rotation);
      if (checkpoint.contentHash !== expectedCheckpointHash) {
        throw new Error('Rotation checkpoint acknowledgement does not match.');
      }
      this.#database.run(
        `UPDATE rotation_checkpoints
         SET acknowledged_at = ?, version = version + 1
         WHERE id = ? AND version = ? AND acknowledged_at IS NULL AND invalidated_at IS NULL`,
        occurredAt,
        checkpoint.id,
        checkpoint.version,
      );
      this.#database.run(
        `UPDATE session_rotation_runs
         SET state = 'ready_to_rotate', reason = 'checkpoint_acknowledged', updated_at = ?,
             version = version + 1
         WHERE id = ? AND version = ?`,
        occurredAt,
        rotationId,
        expectedRotationVersion,
      );
      const acknowledged = this.getCheckpointRequired(checkpoint.id);
      const updated = this.getRequired(rotationId);
      if (acknowledged.acknowledgedAt === undefined || updated.state !== 'ready_to_rotate') {
        throw new Error('Rotation checkpoint acknowledgement was not persisted.');
      }
      this.#appendAudit(rotationId, 'checkpoint_acknowledged', correlationId, occurredAt, {
        checkpointId: checkpoint.id,
      });
      return { rotation: updated, checkpoint: acknowledged };
    });
  }

  requireAcknowledgedCheckpoint(rotation: RotationRun): RotationCheckpoint {
    const checkpoint = this.requireValidCheckpoint(rotation);
    if (checkpoint.acknowledgedAt === undefined) {
      throw new Error('Rotation checkpoint is not acknowledged.');
    }
    return checkpoint;
  }

  getCheckpointByRotation(rotationId: string): RotationCheckpoint | undefined {
    const row = this.#database.get(
      'SELECT * FROM rotation_checkpoints WHERE rotation_id = ?',
      rotationId,
    );
    return row === undefined ? undefined : mapCheckpoint(row as CheckpointRow);
  }

  private requireValidCheckpoint(rotation: RotationRun): RotationCheckpoint {
    if (rotation.checkpointId === undefined) throw new Error('Rotation checkpoint is missing.');
    const checkpoint = this.getCheckpointRequired(rotation.checkpointId);
    if (
      checkpoint.rotationId !== rotation.id ||
      checkpoint.projectId !== rotation.projectId ||
      checkpoint.taskId !== rotation.taskId ||
      checkpoint.sourceSessionId !== rotation.sourceSessionId ||
      checkpoint.invalidatedAt !== undefined ||
      hash(canonicalCheckpointJson(checkpoint)) !== checkpoint.contentHash
    ) {
      throw new Error('Rotation checkpoint is stale or corrupted.');
    }
    return checkpoint;
  }

  private getRequired(id: string): RotationRun {
    const rotation = this.get(id);
    if (rotation === undefined) throw new Error('Rotation not found.');
    return rotation;
  }

  private getCheckpointRequired(id: string): RotationCheckpoint {
    const row = this.#database.get('SELECT * FROM rotation_checkpoints WHERE id = ?', id);
    if (row === undefined) throw new Error('Rotation checkpoint not found.');
    return mapCheckpoint(row as CheckpointRow);
  }

  #appendAudit(
    rotationId: string,
    outcome: string,
    correlationId: string,
    occurredAt: string,
    details: Readonly<Record<string, unknown>>,
  ): void {
    this.#audit.append({
      occurredAt,
      operation: 'session.rotation',
      targetType: 'rotation',
      targetId: rotationId,
      outcome,
      correlationId,
      details,
    });
  }
}

interface RotationRow {
  readonly id: string;
  readonly project_id: string;
  readonly task_id: string;
  readonly source_session_id: string;
  readonly next_session_id: string | null;
  readonly state: RotationState;
  readonly reason: string;
  readonly checkpoint_id: string | null;
  readonly retry_at: string | null;
  readonly quota_attempt: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly version: number;
}

interface CheckpointRow {
  readonly id: string;
  readonly rotation_id: string;
  readonly schema_version: number;
  readonly project_id: string;
  readonly task_id: string;
  readonly source_session_id: string;
  readonly source_native_session_id: string | null;
  readonly content_json: string;
  readonly content_hash: string;
  readonly created_at: string;
  readonly acknowledged_at: string | null;
  readonly invalidated_at: string | null;
  readonly version: number;
}

function mapRotation(row: RotationRow): RotationRun {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    sourceSessionId: row.source_session_id,
    ...(row.next_session_id === null ? {} : { nextSessionId: row.next_session_id }),
    state: row.state,
    reason: row.reason,
    ...(row.checkpoint_id === null ? {} : { checkpointId: row.checkpoint_id }),
    ...(row.retry_at === null ? {} : { retryAt: row.retry_at }),
    quotaAttempt: row.quota_attempt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function mapCheckpoint(row: CheckpointRow): RotationCheckpoint {
  if (row.schema_version !== 1) throw new Error('Rotation checkpoint schema is unsupported.');
  let content: unknown;
  try {
    content = JSON.parse(row.content_json) as unknown;
  } catch (error) {
    throw new Error('Stored rotation checkpoint is invalid.', { cause: error });
  }
  validateRotationCheckpointContent(content);
  const checkpoint = content as RotationCheckpointContent;
  if (
    checkpoint.projectId !== row.project_id ||
    checkpoint.taskId !== row.task_id ||
    checkpoint.sourceSessionId !== row.source_session_id ||
    checkpoint.sourceNativeSessionId !== (row.source_native_session_id ?? undefined)
  ) {
    throw new Error('Stored rotation checkpoint identity is invalid.');
  }
  return {
    id: row.id,
    rotationId: row.rotation_id,
    schemaVersion: 1,
    ...checkpoint,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    ...(row.acknowledged_at === null ? {} : { acknowledgedAt: row.acknowledged_at }),
    ...(row.invalidated_at === null ? {} : { invalidatedAt: row.invalidated_at }),
    version: row.version,
  };
}

function canonicalCheckpointJson(content: RotationCheckpointContent): string {
  return JSON.stringify({
    projectId: content.projectId,
    taskId: content.taskId,
    completedWork: [...content.completedWork],
    currentStep: content.currentStep,
    remainingWork: [...content.remainingWork],
    unresolvedBlockers: [...content.unresolvedBlockers],
    lastVerifiedTests: [...content.lastVerifiedTests],
    sourceSessionId: content.sourceSessionId,
    ...(content.sourceNativeSessionId === undefined
      ? {}
      : { sourceNativeSessionId: content.sourceNativeSessionId }),
    safeNextAction: content.safeNextAction,
  });
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validateIdentity(value: string, label: string): void {
  if (value.length < 1 || value.length > 256 || !/^[A-Za-z0-9._:/-]+$/u.test(value)) {
    throw new Error(`Rotation ${label} is invalid.`);
  }
}

function validateReason(value: string): void {
  if (value.length < 1 || value.length > 256 || value.includes('\0')) {
    throw new Error('Rotation reason is invalid.');
  }
}

function validateTimestamp(value: string): void {
  if (value.length > 35 || !Number.isFinite(Date.parse(value))) {
    throw new Error('Rotation timestamp is invalid.');
  }
}
