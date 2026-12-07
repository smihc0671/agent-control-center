import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { UnattendedSupervisor } from '../apps/server/src/supervisor/unattended-supervisor.js';
import { UnattendedTaskRepository } from '../apps/server/src/supervisor/unattended-task-repository.js';
import type {
  ProviderQuotaAvailability,
  UnattendedWorkerObservation,
} from '../packages/core/src/index.js';

const databasePath = path.resolve('.tmp', 'unattended-supervisor-test.sqlite');
const now = new Date('2026-09-22T12:00:00.000Z');
let taskSequence = 0;

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('durable unattended supervisor', () => {
  it('keeps automatic worker starts disabled until the activation gate is explicitly enabled', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { automaticWorkerStartEnabled: false });
      fixture.enable();
      fixture.enqueue();

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'paused',
        task: {
          state: 'paused_for_owner',
          reason: 'automatic_worker_start_activation_gate_closed',
        },
      });
      expect(fixture.start).not.toHaveBeenCalled();

      const control = fixture.supervisor.control();
      fixture.supervisor.setOwnerControl({
        expectedGeneration: control.generation,
        enabled: true,
        paused: false,
        reason: 'owner_resumed_while_gate_closed',
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'paused',
        task: { state: 'paused_for_owner' },
      });
      expect(fixture.start).not.toHaveBeenCalled();
    });
  });

  it('runs one cloud worker and accepts completion only from the explicit protocol', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        observations: [
          { status: 'idle', context: unknownContext() },
          {
            status: 'completed',
            completionEvidence: 'verified_worker_protocol',
            context: unknownContext(),
            usage: {
              observedAt: now.toISOString(),
              inputTokens: 20,
              outputTokens: 5,
              estimate: false,
            },
          },
        ],
      });
      fixture.enable();
      const task = fixture.enqueue();

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: { state: 'running', workerSessionId: 'worker_session_1234' },
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'waiting',
        task: { state: 'running' },
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: {
          state: 'completed',
          usage: { inputTokens: 20, outputTokens: 5, estimate: false },
        },
      });
      expect(fixture.tasks.get(task.id)).not.toHaveProperty('workerSessionId');
      expect(fixture.start).toHaveBeenCalledOnce();
      expect(fixture.stop).toHaveBeenCalledWith(
        'worker_session_1234',
        'completion',
        expect.any(AbortSignal),
      );
    });
  });

  it('rotates only after a verified checkpoint at the context threshold', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        observations: [
          {
            status: 'running',
            context: {
              status: 'known',
              usedTokens: 60_000,
              limitTokens: 100_000,
              observedAt: now.toISOString(),
            },
          },
        ],
      });
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: {
          state: 'ready_to_continue',
          checkpoint: { taskId: task.id, sourceSessionId: 'worker_session_1234' },
        },
      });
      expect(fixture.requestCheckpoint).toHaveBeenCalledOnce();
      expect(fixture.stop).toHaveBeenCalledWith(
        'worker_session_1234',
        'rotation',
        expect.any(AbortSignal),
      );
    });
  });

  it('keeps missing token telemetry conservative without inventing a threshold', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        observations: [{ status: 'running', context: unknownContext() }],
      });
      fixture.enable();
      fixture.enqueue();
      await fixture.supervisor.tick(signal());

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'waiting',
        task: { state: 'running' },
      });
      expect(fixture.requestCheckpoint).not.toHaveBeenCalled();
    });
  });

  it('gracefully shuts down an owned worker without claiming task completion', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database);
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());

      await expect(fixture.supervisor.shutdown(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: {
          state: 'attention_required',
          reason: 'host_shutdown_without_checkpoint',
        },
      });
      expect(fixture.stop).toHaveBeenCalledWith(
        'worker_session_1234',
        'host_shutdown',
        expect.any(AbortSignal),
      );
      expect(fixture.tasks.get(task.id)).not.toHaveProperty('workerSessionId');
    });
  });

  it('retains worker identity when host-shutdown cleanup cannot be verified', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { stopResult: false });
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());

      await expect(fixture.supervisor.shutdown(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: {
          state: 'attention_required',
          reason: 'host_shutdown_worker_outcome_unknown',
          workerSessionId: 'worker_session_1234',
        },
      });
      expect(fixture.tasks.get(task.id)).toHaveProperty('workerSessionId', 'worker_session_1234');
    });
  });

  it('persists verified quota waiting and resumes only when the retry is due', async () => {
    await withDatabase(async (database) => {
      let current = new Date(now);
      let quota: ProviderQuotaAvailability = {
        status: 'quota_restricted',
        observedAt: current.toISOString(),
      };
      const fixture = createFixture(database, {
        now: () => current,
        quota: () => Promise.resolve(quota),
      });
      fixture.enable();
      fixture.enqueue();

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'waiting',
        task: { state: 'waiting_for_provider_quota', retryAt: '2026-09-22T12:01:00.000Z' },
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({ status: 'idle' });
      expect(fixture.start).not.toHaveBeenCalled();

      current = new Date('2026-09-22T12:01:00.000Z');
      quota = { status: 'available', observedAt: current.toISOString() };
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: { state: 'running' },
      });
    });
  });

  it('does not relabel authentication or unknown provider failures as quota exhaustion', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        quota: () =>
          Promise.resolve({
            status: 'unknown',
            observedAt: now.toISOString(),
            reason: 'provider_authentication_failed',
          }),
      });
      fixture.enable();
      fixture.enqueue();

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: { state: 'attention_required', reason: 'provider_quota_unknown' },
      });
      expect(fixture.start).not.toHaveBeenCalled();
    });
  });

  it('deduplicates concurrent ticks and creates exactly one worker', async () => {
    await withDatabase(async (database) => {
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fixture = createFixture(database, { beforeStart: () => held });
      fixture.enable();
      const task = fixture.enqueue();

      const first = fixture.supervisor.tick(signal());
      const second = fixture.supervisor.tick(signal());
      release?.();
      await Promise.all([first, second]);

      expect(fixture.start).toHaveBeenCalledOnce();
      expect(fixture.tasks.get(task.id)).toMatchObject({ state: 'running', attempt: 1 });
    });
  });

  it('stops a worker if the execution gate closes while start is in flight', async () => {
    await withDatabase(async (database) => {
      let executionAllowed = true;
      const fixture = createFixture(database, {
        executionAllowed: () => executionAllowed,
        afterStart: () => {
          executionAllowed = false;
        },
      });
      fixture.enable();
      fixture.enqueue();

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: { state: 'cancelled', reason: 'execution_gate_closed_worker_stop_confirmed' },
      });
      expect(fixture.stop).toHaveBeenCalledWith(
        'worker_session_1234',
        'emergency_stop',
        expect.any(AbortSignal),
      );
    });
  });

  it('reconciles a restart during handoff without replaying the worker start', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        reconciledStart: { status: 'started', sessionId: 'worker_session_recovered' },
      });
      fixture.enable();
      let task = fixture.enqueue();
      task = fixture.tasks.transition({
        id: task.id,
        expectedVersion: task.version,
        to: 'starting_worker',
        reason: 'worker_start_intent_persisted',
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
        attempt: 1,
      });

      await expect(fixture.supervisor.recover(signal())).resolves.toEqual([
        expect.objectContaining({
          id: task.id,
          state: 'running',
          reason: 'worker_start_reconciled',
          workerSessionId: 'worker_session_recovered',
        }),
      ]);
      expect(fixture.start).not.toHaveBeenCalled();
    });
  });

  it('fails closed when an interrupted start cannot be reconciled', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        reconciledStart: { status: 'not_started' },
      });
      fixture.enable();
      let task = fixture.enqueue();
      task = fixture.tasks.transition({
        id: task.id,
        expectedVersion: task.version,
        to: 'starting_worker',
        reason: 'worker_start_intent_persisted',
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
        attempt: 1,
      });

      await expect(fixture.supervisor.recover(signal())).resolves.toEqual([
        expect.objectContaining({
          id: task.id,
          state: 'attention_required',
          reason: 'worker_start_not_observed',
        }),
      ]);
      expect(fixture.start).not.toHaveBeenCalled();
      expect(fixture.tasks.getUnresolvedWorker()).toMatchObject({
        id: task.id,
        reason: 'worker_start_not_observed',
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: { id: task.id },
      });
    });
  });

  it('reconciles interrupted worker cleanup without adopting or restarting the worker', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { reconciledStop: { status: 'stopped' } });
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());
      const running = fixture.tasks.get(task.id);
      if (running === undefined) throw new Error('Expected running task.');
      fixture.tasks.transition({
        id: running.id,
        expectedVersion: running.version,
        to: 'stopping_worker',
        reason: 'worker_stop_requested',
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
      });

      await expect(fixture.supervisor.recover(signal())).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: task.id,
            state: 'attention_required',
            reason: 'supervisor_restart_worker_cleanup_confirmed',
          }),
        ]),
      );
      expect(fixture.reconcileStop).toHaveBeenCalledWith(
        'worker_session_1234',
        expect.any(AbortSignal),
      );
      expect(fixture.start).toHaveBeenCalledOnce();
      expect(fixture.tasks.get(task.id)).not.toHaveProperty('workerSessionId');
    });
  });

  it('recovers a verified checkpoint after restart only after worker cleanup is observed', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, { reconciledStop: { status: 'stopped' } });
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());
      let current = fixture.tasks.get(task.id);
      if (current === undefined) throw new Error('Expected running task.');
      current = fixture.tasks.transition({
        id: current.id,
        expectedVersion: current.version,
        to: 'checkpoint_requested',
        reason: 'context_rotation_requested',
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
      });
      current = fixture.tasks.transition({
        id: current.id,
        expectedVersion: current.version,
        to: 'checkpointing',
        reason: 'checkpoint_request_persisted',
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
      });
      fixture.tasks.persistCheckpoint({
        id: current.id,
        expectedVersion: current.version,
        checkpoint: checkpoint(task.id),
        correlationId: 'correlation_restart',
        occurredAt: now.toISOString(),
      });

      await expect(fixture.supervisor.recover(signal())).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: task.id,
            state: 'ready_to_continue',
            reason: 'supervisor_restart_rotation_cleanup_confirmed',
          }),
        ]),
      );
      expect(fixture.tasks.get(task.id)).not.toHaveProperty('workerSessionId');
      expect(fixture.start).toHaveBeenCalledOnce();
    });
  });

  it('waits safely on permissions and honors owner pause without stopping the worker', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        observations: [
          {
            status: 'waiting_for_approval',
            pendingApprovalCount: 1,
            context: unknownContext(),
          },
        ],
      });
      fixture.enable();
      fixture.enqueue();
      await fixture.supervisor.tick(signal());

      await expect(fixture.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'waiting',
        task: { state: 'waiting_for_approval' },
      });
      const control = fixture.supervisor.control();
      fixture.supervisor.setOwnerControl({
        expectedGeneration: control.generation,
        enabled: true,
        paused: true,
        reason: 'owner_paused',
      });
      await expect(fixture.supervisor.tick(signal())).resolves.toEqual({ status: 'paused' });
      expect(fixture.stop).not.toHaveBeenCalled();
    });
  });

  it('marks malformed checkpoints and emergency-stop cleanup failures for attention', async () => {
    await withDatabase(async (database) => {
      const malformed = createFixture(database, {
        observations: [
          {
            status: 'running',
            context: {
              status: 'known',
              usedTokens: 80_000,
              limitTokens: 100_000,
              observedAt: now.toISOString(),
            },
          },
        ],
        checkpoint: () => Promise.reject(new Error('malformed checkpoint')),
      });
      malformed.enable();
      malformed.enqueue();
      await malformed.supervisor.tick(signal());
      await expect(malformed.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: { state: 'attention_required', reason: 'checkpoint_outcome_unknown' },
      });
    });

    await withDatabase(async (database) => {
      database.run('DELETE FROM unattended_tasks');
      const emergency = createFixture(database, {
        stopResult: false,
        now: () => new Date('2026-09-22T12:10:00.000Z'),
      });
      emergency.enable();
      const task = emergency.enqueue();
      expect(task).toMatchObject({ state: 'queued' });
      expect(emergency.tasks.nextRunnable('2026-09-22T12:10:00.000Z')).toMatchObject({
        id: task.id,
      });
      await expect(emergency.supervisor.tick(signal())).resolves.toMatchObject({
        task: { state: 'running', workerSessionId: 'worker_session_1234' },
      });
      expect(emergency.tasks.getActive()).toMatchObject({ state: 'running' });

      await expect(emergency.supervisor.emergencyStop(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: { state: 'attention_required', reason: 'emergency_stop_worker_outcome_unknown' },
      });
      expect(emergency.tasks.get(task.id)).toHaveProperty('workerSessionId', 'worker_session_1234');
    });
  });

  it('rejects malformed worker observations and cancels only after verified cleanup', async () => {
    await withDatabase(async (database) => {
      const malformed = createFixture(database, {
        observations: [
          {
            status: 'completed',
            completionEvidence: 'verified_worker_protocol',
            context: {
              status: 'known',
              usedTokens: -1,
              limitTokens: 100,
              observedAt: now.toISOString(),
            },
          },
        ],
      });
      malformed.enable();
      malformed.enqueue();
      await malformed.supervisor.tick(signal());
      await expect(malformed.supervisor.tick(signal())).resolves.toMatchObject({
        status: 'attention_required',
        task: { reason: 'worker_observation_failed' },
      });
    });

    await withDatabase(async (database) => {
      database.run('DELETE FROM unattended_tasks');
      const cancelled = createFixture(database);
      cancelled.enable();
      const task = cancelled.enqueue();
      await cancelled.supervisor.tick(signal());
      await expect(cancelled.supervisor.cancelActive(signal())).resolves.toMatchObject({
        status: 'advanced',
        task: { state: 'cancelled', reason: 'owner_cancelled' },
      });
      expect(cancelled.stop).toHaveBeenCalledWith(
        'worker_session_1234',
        'owner_cancelled',
        expect.any(AbortSignal),
      );
      expect(cancelled.tasks.get(task.id)).not.toHaveProperty('workerSessionId');
    });
  });

  it('reconciles an interrupted host-shutdown cleanup after restart', async () => {
    await withDatabase(async (database) => {
      const fixture = createFixture(database, {
        reconciledStop: { status: 'stopped' },
      });
      fixture.enable();
      const task = fixture.enqueue();
      await fixture.supervisor.tick(signal());
      const running = fixture.tasks.get(task.id);
      if (running === undefined) throw new Error('Expected running task.');
      const stopping = fixture.tasks.transition({
        id: running.id,
        expectedVersion: running.version,
        to: 'stopping_worker',
        reason: 'host_shutdown_requested',
        correlationId: 'correlation_unattended',
        occurredAt: now.toISOString(),
      });
      fixture.tasks.transition({
        id: stopping.id,
        expectedVersion: stopping.version,
        to: 'attention_required',
        reason: 'host_shutdown_worker_outcome_unknown',
        correlationId: 'correlation_unattended',
        occurredAt: now.toISOString(),
      });

      await expect(fixture.supervisor.recover(signal())).resolves.toEqual([
        expect.objectContaining({
          id: task.id,
          state: 'attention_required',
          reason: 'supervisor_restart_worker_cleanup_confirmed',
        }),
      ]);
      expect(fixture.reconcileStop).toHaveBeenCalledWith(
        'worker_session_1234',
        expect.any(AbortSignal),
      );
    });
  });
});

function createFixture(
  database: DatabaseConnection,
  options: {
    readonly automaticWorkerStartEnabled?: boolean;
    readonly observations?: UnattendedWorkerObservation[];
    readonly quota?: () => Promise<ProviderQuotaAvailability>;
    readonly checkpoint?: () => Promise<ReturnType<typeof checkpoint>>;
    readonly reconciledStart?:
      | { readonly status: 'not_started' }
      | { readonly status: 'started'; readonly sessionId: string };
    readonly reconciledStop?: { readonly status: 'stopped' } | { readonly status: 'unknown' };
    readonly beforeStart?: () => Promise<void>;
    readonly afterStart?: () => void;
    readonly stopResult?: boolean;
    readonly now?: () => Date;
    readonly executionAllowed?: () => boolean;
  } = {},
) {
  const tasks = new UnattendedTaskRepository(database);
  taskSequence += 1;
  const taskId = `task_r1_${String(taskSequence)}`;
  const observations = [...(options.observations ?? [])];
  const start = vi.fn(async () => {
    await options.beforeStart?.();
    options.afterStart?.();
    return { sessionId: 'worker_session_1234' };
  });
  const observe = vi.fn((): Promise<UnattendedWorkerObservation> => {
    const fallback: UnattendedWorkerObservation = {
      status: 'running',
      context: unknownContext(),
    };
    return Promise.resolve(observations.shift() ?? fallback);
  });
  const requestCheckpoint = vi.fn(
    options.checkpoint ?? (() => Promise.resolve(checkpoint(taskId))),
  );
  const reconcileStart = vi.fn(() =>
    Promise.resolve(options.reconciledStart ?? { status: 'not_started' as const }),
  );
  const reconcileStop = vi.fn(() =>
    Promise.resolve(options.reconciledStop ?? { status: 'unknown' as const }),
  );
  const stop = vi.fn(() => Promise.resolve({ stopped: options.stopResult ?? true }));
  const defaultQuota = (): Promise<ProviderQuotaAvailability> =>
    Promise.resolve({
      status: 'available',
      observedAt: (options.now ?? (() => now))().toISOString(),
    });
  const quota = vi.fn<() => Promise<ProviderQuotaAvailability>>(options.quota ?? defaultQuota);
  const supervisor = new UnattendedSupervisor(
    tasks,
    {
      safety: new SafetyRepository(database),
      worker: { start, observe, requestCheckpoint, reconcileStart, reconcileStop, stop },
      quota: { check: quota },
    },
    {
      now: options.now ?? (() => now),
      correlationId: () => 'correlation_unattended',
      ...(options.executionAllowed === undefined
        ? {}
        : { executionAllowed: options.executionAllowed }),
      automaticWorkerStartEnabled: options.automaticWorkerStartEnabled ?? true,
      baseQuotaBackoffMs: 60_000,
      maximumQuotaBackoffMs: 600_000,
    },
  );
  return {
    tasks,
    supervisor,
    start,
    observe,
    requestCheckpoint,
    reconcileStop,
    stop,
    quota,
    enable: () => {
      const control = supervisor.control();
      supervisor.setOwnerControl({
        expectedGeneration: control.generation,
        enabled: true,
        paused: false,
        reason: 'test_activation',
      });
    },
    enqueue: () =>
      tasks.enqueue({
        id: taskId,
        projectId: 'project_1234',
        title: 'Bounded Stage R1 task',
        instruction: 'Perform one bounded task and return the structured completion protocol.',
        kind: 'backend_feature',
        priority: 80,
        maximumAttempts: 2,
        providerId: 'omniroute',
        modelId: 'cx/gpt-5.6',
        correlationId: 'correlation_unattended',
        occurredAt: (options.now ?? (() => now))().toISOString(),
      }),
  };
}

function checkpoint(taskId: string) {
  return {
    projectId: 'project_1234',
    taskId,
    completedWork: ['Completed the bounded first step.'],
    currentStep: 'Rotate after a safe boundary.',
    remainingWork: ['Continue the same task.'],
    unresolvedBlockers: [],
    lastVerifiedTests: ['Focused tests passed.'],
    sourceSessionId: 'worker_session_1234',
    safeNextAction: 'Start one fresh worker with this checkpoint.',
  } as const;
}

function unknownContext() {
  return {
    status: 'unknown',
    reason: 'Pinned OpenCode context occupancy is unavailable.',
    observedAt: now.toISOString(),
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
