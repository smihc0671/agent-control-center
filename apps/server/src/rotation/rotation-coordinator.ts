import { randomUUID } from 'node:crypto';

import {
  type ProviderQuotaAvailabilityPort,
  type RotationCheckpointContent,
  validateProviderQuotaAvailability,
} from '@agent-control-center/core';

import { OperationJournal } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SafetyRepository } from '../safety/safety-repository.js';
import {
  RotationRepository,
  type RotationCheckpoint,
  type RotationRun,
} from './rotation-repository.js';

export const rotationBoundaryBlockers = [
  'active_stream',
  'active_tool_operation',
  'active_security_decision',
  'active_database_operation',
  'unknown_runtime_activity',
] as const;

export type RotationBoundaryBlocker = (typeof rotationBoundaryBlockers)[number];

export interface RotationBoundaryInspection {
  readonly status: 'safe' | 'blocked' | 'unknown';
  readonly blockers: readonly RotationBoundaryBlocker[];
}

export interface RotationBoundaryPort {
  inspect(sourceSessionId: string, signal: AbortSignal): Promise<RotationBoundaryInspection>;
}

export interface RotationSessionStarter {
  startNextSession(input: {
    readonly rotationId: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly sourceSessionId: string;
    readonly checkpoint: RotationCheckpoint;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly sessionId: string }>;
}

export interface RotationCoordinatorOptions {
  readonly now?: () => Date;
  readonly rotationId?: () => string;
  readonly automaticSessionStartEnabled?: boolean;
  readonly baseQuotaBackoffMs?: number;
  readonly maximumQuotaBackoffMs?: number;
  readonly maximumTrustedRetryAfterMs?: number;
  readonly executionAllowed?: () => boolean;
}

export class RotationCoordinator {
  readonly #database: DatabaseConnection;
  readonly #rotations: RotationRepository;
  readonly #journal: OperationJournal;
  readonly #safety: SafetyRepository;
  readonly #boundary: RotationBoundaryPort;
  readonly #quota: ProviderQuotaAvailabilityPort;
  readonly #starter: RotationSessionStarter;
  readonly #now: () => Date;
  readonly #rotationId: () => string;
  readonly #automaticSessionStartEnabled: boolean;
  readonly #baseQuotaBackoffMs: number;
  readonly #maximumQuotaBackoffMs: number;
  readonly #maximumTrustedRetryAfterMs: number;
  readonly #executionAllowed: () => boolean;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly boundary: RotationBoundaryPort;
      readonly quota: ProviderQuotaAvailabilityPort;
      readonly starter: RotationSessionStarter;
    },
    options: RotationCoordinatorOptions = {},
  ) {
    this.#database = database;
    this.#rotations = new RotationRepository(database);
    this.#journal = new OperationJournal(database);
    this.#safety = new SafetyRepository(database);
    this.#boundary = dependencies.boundary;
    this.#quota = dependencies.quota;
    this.#starter = dependencies.starter;
    this.#now = options.now ?? (() => new Date());
    this.#rotationId = options.rotationId ?? randomUUID;
    this.#automaticSessionStartEnabled = options.automaticSessionStartEnabled ?? false;
    this.#baseQuotaBackoffMs = boundedDuration(
      options.baseQuotaBackoffMs ?? 60_000,
      'base quota backoff',
    );
    this.#maximumQuotaBackoffMs = boundedDuration(
      options.maximumQuotaBackoffMs ?? 3_600_000,
      'maximum quota backoff',
    );
    this.#maximumTrustedRetryAfterMs = boundedDuration(
      options.maximumTrustedRetryAfterMs ?? 604_800_000,
      'maximum trusted retry-after',
    );
    if (this.#maximumQuotaBackoffMs < this.#baseQuotaBackoffMs) {
      throw new Error('Rotation quota backoff range is invalid.');
    }
    this.#executionAllowed = options.executionAllowed ?? (() => true);
  }

  request(input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly sourceSessionId: string;
    readonly reason: string;
    readonly correlationId: string;
  }): RotationRun {
    const existing = this.#rotations.getByTask(input.projectId, input.taskId);
    if (existing !== undefined) {
      if (existing.sourceSessionId !== input.sourceSessionId) {
        throw new Error('Rotation task is already bound to another source session.');
      }
      return existing;
    }
    const occurredAt = this.#timestamp();
    const created = this.#rotations.create({
      id: this.#rotationId(),
      ...input,
      occurredAt,
    });
    return this.#rotations.transition({
      id: created.id,
      expectedVersion: created.version,
      to: 'rotation_requested',
      reason: input.reason,
      correlationId: input.correlationId,
      occurredAt,
    });
  }

  async beginCheckpoint(
    rotationId: string,
    correlationId: string,
    signal: AbortSignal,
  ): Promise<RotationRun> {
    const rotation = this.#requireState(rotationId, ['rotation_requested']);
    this.#requireExecutionAllowed();
    const boundary = await this.#boundary.inspect(rotation.sourceSessionId, signal);
    throwIfAborted(signal);
    validateBoundary(boundary);
    if (boundary.status !== 'safe' || boundary.blockers.length > 0) {
      return this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'paused_for_owner',
        reason:
          boundary.status === 'unknown' ? 'rotation_boundary_unknown' : 'rotation_boundary_blocked',
        correlationId,
        occurredAt: this.#timestamp(),
      });
    }
    this.#requireExecutionAllowed();
    this.#requirePersistedBoundary(rotation.sourceSessionId);
    return this.#rotations.transition({
      id: rotation.id,
      expectedVersion: rotation.version,
      to: 'checkpointing',
      reason: 'safe_rotation_boundary_confirmed',
      correlationId,
      occurredAt: this.#timestamp(),
    });
  }

  persistCheckpoint(
    rotationId: string,
    expectedVersion: number,
    content: RotationCheckpointContent,
    correlationId: string,
  ): { readonly rotation: RotationRun; readonly checkpoint: RotationCheckpoint } {
    this.#requireExecutionAllowed();
    return this.#rotations.persistCheckpoint(
      rotationId,
      expectedVersion,
      content,
      correlationId,
      this.#timestamp(),
    );
  }

  acknowledgeCheckpoint(
    rotationId: string,
    expectedVersion: number,
    expectedCheckpointHash: string,
    correlationId: string,
  ): { readonly rotation: RotationRun; readonly checkpoint: RotationCheckpoint } {
    this.#requireExecutionAllowed();
    return this.#rotations.acknowledgeCheckpoint(
      rotationId,
      expectedVersion,
      expectedCheckpointHash,
      correlationId,
      this.#timestamp(),
    );
  }

  async startNextSession(
    rotationId: string,
    correlationId: string,
    signal: AbortSignal,
  ): Promise<RotationRun> {
    let rotation = this.#requireState(rotationId, [
      'ready_to_rotate',
      'waiting_for_provider_quota',
    ]);
    const checkpoint = this.#rotations.requireAcknowledgedCheckpoint(rotation);
    this.#requireExecutionAllowed();
    throwIfAborted(signal);

    if (rotation.state === 'waiting_for_provider_quota' && !retryDue(rotation, this.#now())) {
      return rotation;
    }
    if (rotation.state === 'waiting_for_provider_quota') {
      rotation = this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'ready_to_rotate',
        reason: 'provider_quota_recheck_due',
        correlationId,
        occurredAt: this.#timestamp(),
      });
    }

    let availability;
    try {
      availability = validateProviderQuotaAvailability(await this.#quota.check(signal));
    } catch {
      if (signal.aborted) throw signal.reason;
      return this.#failRecoverably(rotation, correlationId, 'provider_quota_unknown');
    }
    throwIfAborted(signal);
    this.#requireExecutionAllowed();

    if (availability.status === 'unknown') {
      return this.#failRecoverably(rotation, correlationId, 'provider_quota_unknown');
    }
    if (availability.status === 'quota_restricted') {
      const quotaAttempt = rotation.quotaAttempt + 1;
      return this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'waiting_for_provider_quota',
        reason: 'verified_provider_quota_restriction',
        correlationId,
        occurredAt: this.#timestamp(),
        retryAt: this.#retryAt(availability.retryAt, quotaAttempt),
        quotaAttempt,
      });
    }

    if (!this.#automaticSessionStartEnabled) {
      return this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'paused_for_owner',
        reason: 'automatic_session_start_activation_gate_closed',
        correlationId,
        occurredAt: this.#timestamp(),
      });
    }

    this.#requireExecutionAllowed();
    this.#requirePersistedBoundary(rotation.sourceSessionId);
    const idempotencyKey = `rotation-${rotation.id}-next-session`;
    const existing = this.#journal.getByKey(idempotencyKey);
    if (existing !== undefined) {
      throw new Error('Next-session creation is already journaled and cannot be replayed.');
    }
    let entry = this.#database.transaction(() => {
      let prepared = this.#journal.prepare({
        idempotencyKey,
        operationType: 'rotation.next_session',
        targetId: rotation.id,
        occurredAt: this.#timestamp(),
      });
      prepared = this.#journal.transition(prepared.id, prepared.version, 'sent', this.#timestamp());
      return prepared;
    });
    rotation = this.#rotations.transition({
      id: rotation.id,
      expectedVersion: rotation.version,
      to: 'starting_next_session',
      reason: 'next_session_start_journaled',
      correlationId,
      occurredAt: this.#timestamp(),
    });

    try {
      const started = await this.#starter.startNextSession({
        rotationId: rotation.id,
        projectId: rotation.projectId,
        taskId: rotation.taskId,
        sourceSessionId: rotation.sourceSessionId,
        checkpoint,
        idempotencyKey,
        signal,
      });
      validateSessionId(started.sessionId);
      this.#requireExecutionAllowed();
      entry = this.#journal.transition(
        entry.id,
        entry.version,
        'confirmed',
        this.#timestamp(),
        started.sessionId,
      );
      return this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'running',
        reason: 'next_session_confirmed',
        correlationId,
        occurredAt: this.#timestamp(),
        nextSessionId: started.sessionId,
        quotaAttempt: 0,
      });
    } catch {
      try {
        this.#journal.transition(entry.id, entry.version, 'unknown', this.#timestamp());
      } catch {
        // Sent journal state is already fail-closed against replay.
      }
      if (!this.#executionAllowed()) {
        return this.#rotations.transition({
          id: rotation.id,
          expectedVersion: rotation.version,
          to: 'stopped',
          reason: 'execution_gate_closed_during_handoff',
          correlationId,
          occurredAt: this.#timestamp(),
        });
      }
      return this.#failRecoverably(rotation, correlationId, 'next_session_outcome_unknown');
    }
  }

  recover(rotationId: string, correlationId: string): RotationRun {
    const rotation = this.#requireState(rotationId, ['checkpointing', 'starting_next_session']);
    if (rotation.state === 'starting_next_session') {
      return this.#failRecoverably(rotation, correlationId, 'restart_during_session_handoff');
    }
    try {
      const checkpoint = this.#rotations.getCheckpointByRotation(rotation.id);
      if (checkpoint === undefined) return rotation;
      if (checkpoint.acknowledgedAt === undefined) return rotation;
      return this.#rotations.transition({
        id: rotation.id,
        expectedVersion: rotation.version,
        to: 'ready_to_rotate',
        reason: 'acknowledged_checkpoint_recovered',
        correlationId,
        occurredAt: this.#timestamp(),
      });
    } catch {
      return this.#failRecoverably(rotation, correlationId, 'checkpoint_recovery_failed');
    }
  }

  stop(rotationId: string, correlationId: string, reason = 'owner_cancelled'): RotationRun {
    const rotation = this.#rotations.get(rotationId);
    if (rotation === undefined) throw new Error('Rotation not found.');
    if (rotation.state === 'stopped') return rotation;
    return this.#rotations.transition({
      id: rotation.id,
      expectedVersion: rotation.version,
      to: 'stopped',
      reason,
      correlationId,
      occurredAt: this.#timestamp(),
    });
  }

  #requirePersistedBoundary(sourceSessionId: string): void {
    const pendingApproval = this.#database.get(
      `SELECT 1 FROM approvals
       WHERE session_id = ? AND (state = 'pending' OR native_delivery = 'unknown') LIMIT 1`,
      sourceSessionId,
    );
    if (pendingApproval !== undefined) throw new Error('Pending approvals block session rotation.');
    const unresolved = this.#journal.getUnresolvedByTarget(sourceSessionId);
    if (unresolved !== undefined) throw new Error('Unresolved operations block session rotation.');
    if (this.#safety.getLease('heavy_agent') !== undefined) {
      throw new Error('Active heavy work blocks session rotation.');
    }
  }

  #requireState(rotationId: string, states: readonly RotationRun['state'][]): RotationRun {
    const rotation = this.#rotations.get(rotationId);
    if (rotation === undefined) throw new Error('Rotation not found.');
    if (!states.includes(rotation.state)) {
      throw new Error(`Rotation state ${rotation.state} is not eligible for this operation.`);
    }
    return rotation;
  }

  #failRecoverably(rotation: RotationRun, correlationId: string, reason: string): RotationRun {
    return this.#rotations.transition({
      id: rotation.id,
      expectedVersion: rotation.version,
      to: 'failed_recoverably',
      reason,
      correlationId,
      occurredAt: this.#timestamp(),
    });
  }

  #retryAt(trustedRetryAt: string | undefined, attempt: number): string {
    const now = this.#now().getTime();
    if (trustedRetryAt !== undefined) {
      const trusted = Date.parse(trustedRetryAt);
      if (trusted > now && trusted - now <= this.#maximumTrustedRetryAfterMs) {
        return new Date(trusted).toISOString();
      }
    }
    const exponent = Math.min(attempt - 1, 30);
    const delay = Math.min(this.#baseQuotaBackoffMs * 2 ** exponent, this.#maximumQuotaBackoffMs);
    return new Date(now + delay).toISOString();
  }

  #requireExecutionAllowed(): void {
    if (!this.#executionAllowed() || this.#safety.getLatch().locked) {
      throw new Error('Execution gate blocks session rotation.');
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function retryDue(rotation: RotationRun, now: Date): boolean {
  return rotation.retryAt !== undefined && Date.parse(rotation.retryAt) <= now.getTime();
}

function validateBoundary(value: RotationBoundaryInspection): void {
  if (
    !['safe', 'blocked', 'unknown'].includes(value.status) ||
    !Array.isArray(value.blockers) ||
    value.blockers.some((blocker) => !isRotationBoundaryBlocker(blocker)) ||
    new Set(value.blockers).size !== value.blockers.length ||
    (value.status === 'safe' && value.blockers.length > 0)
  ) {
    throw new Error('Rotation boundary inspection is invalid.');
  }
}

function isRotationBoundaryBlocker(value: unknown): value is RotationBoundaryBlocker {
  return (
    typeof value === 'string' && (rotationBoundaryBlockers as readonly string[]).includes(value)
  );
}

function validateSessionId(value: string): void {
  if (value.length < 1 || value.length > 256 || !/^[A-Za-z0-9._:-]+$/u.test(value)) {
    throw new Error('Next session identity is invalid.');
  }
}

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 604_800_000) {
    throw new Error(`Rotation ${label} is invalid.`);
  }
  return value;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}
