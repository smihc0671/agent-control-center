import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { ApprovalRepository } from '../apps/server/src/approvals/approval-repository.js';
import {
  RotationCoordinator,
  type RotationBoundaryInspection,
} from '../apps/server/src/rotation/rotation-coordinator.js';
import {
  defaultContextThresholds,
  evaluateContextRotation,
  type ProviderQuotaAvailability,
} from '../packages/core/src/index.js';

const databasePath = path.resolve('.tmp', 'session-rotation-test.sqlite');
const projectId = 'project_1234';
const taskId = 'stage-r1';
const sourceSessionId = 'session_source_1234';
const correlationId = 'correlation_rotation_1234';
const firstTime = new Date('2026-09-22T10:00:00.000Z');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('session rotation foundation', () => {
  it('persists and acknowledges a structured checkpoint before one fake session handoff', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { automaticSessionStartEnabled: true });
      const checkpointed = await prepareCheckpoint(fixture);

      expect(checkpointed.rotation.state).toBe('ready_to_rotate');
      await expect(
        fixture.coordinator.startNextSession(checkpointed.rotation.id, correlationId, signal()),
      ).resolves.toMatchObject({
        state: 'running',
        sourceSessionId,
        nextSessionId: 'session_next_1234',
      });
      expect(fixture.startNextSession).toHaveBeenCalledOnce();
      expect(fixture.startedInputs[0]?.sourceSessionId).toBe(sourceSessionId);
      expect(fixture.startedInputs[0]?.checkpoint).toMatchObject({
        taskId,
        safeNextAction: 'Run the focused Stage R1 tests.',
      });
      expect(new AuditRepository(database).listAfter(0, 20).map((event) => event.outcome)).toEqual(
        expect.arrayContaining([
          'created',
          'transitioned',
          'checkpoint_persisted',
          'checkpoint_acknowledged',
        ]),
      );
    });
  });

  it('reports unavailable context telemetry as unknown and uses conservative thresholds', () => {
    expect(defaultContextThresholds).toEqual({ softTokens: 60_000, hardTokens: 80_000 });
    expect(
      evaluateContextRotation({
        status: 'unknown',
        reason: 'Pinned OpenCode context occupancy is unvalidated.',
        observedAt: firstTime.toISOString(),
      }),
    ).toBe('unknown');
    expect(
      evaluateContextRotation({
        status: 'known',
        usedTokens: 60_000,
        limitTokens: 100_000,
        observedAt: firstTime.toISOString(),
      }),
    ).toBe('request_rotation');
    expect(
      evaluateContextRotation({
        status: 'known',
        usedTokens: 80_000,
        limitTokens: 100_000,
        observedAt: firstTime.toISOString(),
      }),
    ).toBe('block_new_work');
  });

  it('recovers an interruption during checkpointing without assuming success', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database);
      const requested = fixture.coordinator.request(requestInput());
      const checkpointing = await fixture.coordinator.beginCheckpoint(
        requested.id,
        correlationId,
        signal(),
      );

      expect(checkpointing.state).toBe('checkpointing');
      const restarted = createFixture(database).coordinator.recover(
        checkpointing.id,
        correlationId,
      );
      expect(restarted).toMatchObject({ state: 'checkpointing' });
      expect(restarted).not.toHaveProperty('checkpointId');
    });
  });

  it('fails recoverably after process termination during a journaled handoff and blocks replay', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        automaticSessionStartEnabled: true,
        startNextSession: () => Promise.reject(new Error('controlled process termination')),
      });
      const checkpointed = await prepareCheckpoint(fixture);

      await expect(
        fixture.coordinator.startNextSession(checkpointed.rotation.id, correlationId, signal()),
      ).resolves.toMatchObject({
        state: 'failed_recoverably',
        reason: 'next_session_outcome_unknown',
      });
      expect(
        new OperationJournal(database).getByKey(
          `rotation-${checkpointed.rotation.id}-next-session`,
        ),
      ).toMatchObject({ state: 'unknown' });
      expect(fixture.coordinator.request(requestInput())).toMatchObject({
        id: checkpointed.rotation.id,
        state: 'failed_recoverably',
      });
      expect(fixture.startNextSession).toHaveBeenCalledOnce();
    });
  });

  it('deduplicates restart requests and rejects a task rebound to another source session', () => {
    return withDatabase((database) => {
      const fixture = createFixture(database);
      const first = fixture.coordinator.request(requestInput());
      const replay = fixture.coordinator.request(requestInput());

      expect(replay).toEqual(first);
      expect(() =>
        fixture.coordinator.request({ ...requestInput(), sourceSessionId: 'session_other_1234' }),
      ).toThrow(/another source session/u);
    });
  });

  it('waits on verified quota exhaustion without starting and honors retry-after', async () => {
    await withDatabase(async (database) => {
      const retryAt = '2026-09-22T11:00:00.000Z';
      const fixture = createFixture(database, {
        automaticSessionStartEnabled: true,
        quota: { status: 'quota_restricted', observedAt: firstTime.toISOString(), retryAt },
      });
      const checkpointed = await prepareCheckpoint(fixture);

      const waiting = await fixture.coordinator.startNextSession(
        checkpointed.rotation.id,
        correlationId,
        signal(),
      );
      expect(waiting).toMatchObject({
        state: 'waiting_for_provider_quota',
        retryAt,
        quotaAttempt: 1,
      });
      expect(fixture.startNextSession).not.toHaveBeenCalled();
      await expect(
        fixture.coordinator.startNextSession(waiting.id, correlationId, signal()),
      ).resolves.toEqual(waiting);
      expect(fixture.quotaCheck).toHaveBeenCalledOnce();
    });
  });

  it('uses bounded exponential backoff and resumes after quota recovery', async () => {
    await withDatabase(async (database) => {
      let now = new Date(firstTime);
      let quota: ProviderQuotaAvailability = {
        status: 'quota_restricted',
        observedAt: now.toISOString(),
      };
      const fixture = createFixture(database, {
        automaticSessionStartEnabled: true,
        now: () => now,
        quotaCheck: () => Promise.resolve(quota),
      });
      let rotation = (await prepareCheckpoint(fixture)).rotation;

      rotation = await fixture.coordinator.startNextSession(rotation.id, correlationId, signal());
      expect(rotation.retryAt).toBe('2026-09-22T10:01:00.000Z');
      now = new Date('2026-09-22T10:01:00.000Z');
      quota = { status: 'available', observedAt: now.toISOString() };
      rotation = await fixture.coordinator.startNextSession(rotation.id, correlationId, signal());

      expect(rotation).toMatchObject({ state: 'running', nextSessionId: 'session_next_1234' });
      expect(fixture.startNextSession).toHaveBeenCalledOnce();
    });
  });

  it('does not classify unknown provider failure as quota exhaustion', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        automaticSessionStartEnabled: true,
        quota: {
          status: 'unknown',
          observedAt: firstTime.toISOString(),
          reason: 'Unclassified provider failure.',
        },
      });
      const checkpointed = await prepareCheckpoint(fixture);

      await expect(
        fixture.coordinator.startNextSession(checkpointed.rotation.id, correlationId, signal()),
      ).resolves.toMatchObject({ state: 'failed_recoverably', reason: 'provider_quota_unknown' });
      expect(fixture.startNextSession).not.toHaveBeenCalled();
    });
  });

  it('supports owner cancellation', async () => {
    await withDatabase((database) => {
      const cancelled = createFixture(database);
      const requested = cancelled.coordinator.request(requestInput());
      expect(cancelled.coordinator.stop(requested.id, correlationId)).toMatchObject({
        state: 'stopped',
        reason: 'owner_cancelled',
      });
    });
  });

  it('closes on an emergency execution gate during handoff', async () => {
    await withDatabase(async (database) => {
      let executionAllowed = true;
      const emergency = createFixture(database, {
        automaticSessionStartEnabled: true,
        executionAllowed: () => executionAllowed,
        startNextSession: () => {
          executionAllowed = false;
          return Promise.reject(new Error('emergency stop'));
        },
      });
      const checkpointed = await prepareCheckpoint(emergency);

      await expect(
        emergency.coordinator.startNextSession(checkpointed.rotation.id, correlationId, signal()),
      ).resolves.toMatchObject({
        state: 'stopped',
        reason: 'execution_gate_closed_during_handoff',
      });
    });
  });

  it('blocks rotation while an approval is pending and never calls the handoff', async () => {
    await withDatabase(async (database) => {
      new ApprovalRepository(database).create({
        sessionId: sourceSessionId,
        nativeId: 'native_approval_1234',
        action: 'read',
        resources: ['README.md'],
        risk: 'low',
        policyEffect: 'ask',
        expiresAt: '2026-09-22T12:00:00.000Z',
        occurredAt: firstTime.toISOString(),
      });
      const fixture = createFixture(database, { automaticSessionStartEnabled: true });
      const requested = fixture.coordinator.request(requestInput());

      await expect(
        fixture.coordinator.beginCheckpoint(requested.id, correlationId, signal()),
      ).rejects.toThrow(/Pending approvals/u);
      expect(fixture.startNextSession).not.toHaveBeenCalled();
    });
  });

  it('rejects stale acknowledgement and corrupted checkpoints before spawning', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { automaticSessionStartEnabled: true });
      const requested = fixture.coordinator.request(requestInput());
      const checkpointing = await fixture.coordinator.beginCheckpoint(
        requested.id,
        correlationId,
        signal(),
      );
      const persisted = fixture.coordinator.persistCheckpoint(
        checkpointing.id,
        checkpointing.version,
        checkpointContent(),
        correlationId,
      );

      expect(() =>
        fixture.coordinator.acknowledgeCheckpoint(
          persisted.rotation.id,
          persisted.rotation.version,
          '0'.repeat(64),
          correlationId,
        ),
      ).toThrow(/does not match/u);
      database.run(
        `UPDATE rotation_checkpoints SET content_json = ? WHERE id = ?`,
        JSON.stringify({ ...checkpointContent(), currentStep: 'tampered' }),
        persisted.checkpoint.id,
      );
      expect(() =>
        fixture.coordinator.acknowledgeCheckpoint(
          persisted.rotation.id,
          persisted.rotation.version,
          persisted.checkpoint.contentHash,
          correlationId,
        ),
      ).toThrow(/stale or corrupted/u);
      expect(fixture.startNextSession).not.toHaveBeenCalled();
    });
  });

  it('keeps real automatic spawning disabled behind the activation gate', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database);
      const checkpointed = await prepareCheckpoint(fixture);

      await expect(
        fixture.coordinator.startNextSession(checkpointed.rotation.id, correlationId, signal()),
      ).resolves.toMatchObject({
        state: 'paused_for_owner',
        reason: 'automatic_session_start_activation_gate_closed',
      });
      expect(fixture.startNextSession).not.toHaveBeenCalled();
    });
  });
});

function createFixture(
  database: DatabaseConnection,
  options: {
    readonly automaticSessionStartEnabled?: boolean;
    readonly boundary?: RotationBoundaryInspection;
    readonly quota?: ProviderQuotaAvailability;
    readonly quotaCheck?: () => Promise<ProviderQuotaAvailability>;
    readonly startNextSession?: () => Promise<{ readonly sessionId: string }>;
    readonly now?: () => Date;
    readonly executionAllowed?: () => boolean;
  } = {},
) {
  const defaultBoundary: RotationBoundaryInspection = { status: 'safe', blockers: [] };
  const defaultQuota: ProviderQuotaAvailability = {
    status: 'available',
    observedAt: firstTime.toISOString(),
  };
  const boundaryInspect = vi.fn((): Promise<RotationBoundaryInspection> =>
    Promise.resolve(options.boundary ?? defaultBoundary),
  );
  const quotaCheck = vi.fn<() => Promise<ProviderQuotaAvailability>>(
    options.quotaCheck ?? (() => Promise.resolve(options.quota ?? defaultQuota)),
  );
  type StartInput = Parameters<
    ConstructorParameters<typeof RotationCoordinator>[1]['starter']['startNextSession']
  >[0];
  const startedInputs: StartInput[] = [];
  const startImplementation =
    options.startNextSession ?? (() => Promise.resolve({ sessionId: 'session_next_1234' }));
  const startNextSession = vi.fn((input: StartInput) => {
    startedInputs.push(input);
    return startImplementation();
  });
  return {
    coordinator: new RotationCoordinator(
      database,
      {
        boundary: { inspect: boundaryInspect },
        quota: { check: quotaCheck },
        starter: { startNextSession },
      },
      {
        now: options.now ?? (() => firstTime),
        rotationId: () => 'rotation_1234567890123456',
        ...(options.automaticSessionStartEnabled === undefined
          ? {}
          : { automaticSessionStartEnabled: options.automaticSessionStartEnabled }),
        ...(options.executionAllowed === undefined
          ? {}
          : { executionAllowed: options.executionAllowed }),
        baseQuotaBackoffMs: 60_000,
        maximumQuotaBackoffMs: 600_000,
      },
    ),
    boundaryInspect,
    quotaCheck,
    startNextSession,
    startedInputs,
  };
}

async function prepareCheckpoint(fixture: ReturnType<typeof createFixture>) {
  const requested = fixture.coordinator.request(requestInput());
  const checkpointing = await fixture.coordinator.beginCheckpoint(
    requested.id,
    correlationId,
    signal(),
  );
  const persisted = fixture.coordinator.persistCheckpoint(
    checkpointing.id,
    checkpointing.version,
    checkpointContent(),
    correlationId,
  );
  return fixture.coordinator.acknowledgeCheckpoint(
    persisted.rotation.id,
    persisted.rotation.version,
    persisted.checkpoint.contentHash,
    correlationId,
  );
}

function requestInput() {
  return {
    projectId,
    taskId,
    sourceSessionId,
    reason: 'soft_context_threshold_reached',
    correlationId,
  } as const;
}

function checkpointContent() {
  return {
    projectId,
    taskId,
    completedWork: ['Persisted rotation request.'],
    currentStep: 'Checkpoint the bounded Stage R1 implementation.',
    remainingWork: ['Run focused validation.'],
    unresolvedBlockers: ['Production OpenCode context telemetry remains unknown.'],
    lastVerifiedTests: ['Prior supervisor tests passed.'],
    sourceSessionId,
    sourceNativeSessionId: 'native_session_1234',
    safeNextAction: 'Run the focused Stage R1 tests.',
  } as const;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

async function withDatabase(
  operation: (database: DatabaseConnection) => void | Promise<void>,
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    await operation(database);
  } finally {
    database.close();
  }
}
