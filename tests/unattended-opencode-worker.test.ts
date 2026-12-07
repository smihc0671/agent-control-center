import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { ProcessIdentity, UnattendedTaskDefinition } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OpenCodeUnattendedWorker } from '../apps/server/src/supervisor/opencode-unattended-worker.js';
import { UnattendedWorkerRepository } from '../apps/server/src/supervisor/unattended-worker-repository.js';

const databasePath = path.resolve('.tmp', 'unattended-opencode-worker-test.sqlite');
const occurredAt = '2026-09-23T12:00:00.000Z';
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 49_321,
  username: 'worker_user_123456789',
  password: 'worker_password_123456789',
} as const;
const identity: ProcessIdentity = {
  pid: 42_001,
  startTime: occurredAt,
  executablePath: String.raw`C:\Tools\opencode.exe`,
  runtimeNonce: 'runtime_nonce_123456789',
};
const task: UnattendedTaskDefinition = {
  id: 'task_r3_worker',
  projectId: 'project_r3_worker',
  title: 'Bounded worker task',
  instruction: 'Inspect the disposable fixture and report through the structured protocol.',
  kind: 'backend_feature',
  reasoning: 'medium',
  execution: 'cloud_required',
  priority: 80,
  maximumAttempts: 2,
  providerId: 'omniroute',
  modelId: 'cx/gpt-5.6',
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('production OpenCode unattended worker adapter', () => {
  it('starts one explicitly identified owned runtime and replays only the confirmed same start', async () => {
    await withWorker(async ({ adapter, dependencies, workers }) => {
      const input = startInput();
      await expect(adapter.start(input)).resolves.toEqual({ sessionId: 'worker_session_123456' });
      await expect(adapter.start(input)).resolves.toEqual({ sessionId: 'worker_session_123456' });

      expect(dependencies.runtime.start).toHaveBeenCalledOnce();
      expect(dependencies.nativeSessions.validate).toHaveBeenCalledWith(
        task.projectId,
        input.signal,
      );
      expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'worker_session_123456',
          projectId: task.projectId,
          endpoint,
          denyAllPermissions: true,
        }),
      );
      expect(dependencies.prompts.send).toHaveBeenCalledOnce();
      expect(workers.get('worker_session_123456')).toMatchObject({
        taskId: task.id,
        projectId: task.projectId,
        modelId: task.modelId,
        state: 'running',
        runtimeId: 'runtime_worker_123456',
        processIdentity: identity,
        nativeSessionId: 'native_worker_1',
      });
    });
  });

  it('can use only explicitly composed native permissions without changing the safe default', async () => {
    await withWorker(
      async ({ adapter, dependencies }) => {
        await adapter.start(startInput());
        expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
          expect.objectContaining({ denyAllPermissions: false }),
        );
      },
      { denyAllPermissions: false },
    );
  });

  it('never retries an unresolved or mismatched start identity', async () => {
    await withWorker(async ({ adapter, dependencies, workers }) => {
      const prepared = workers.prepare({
        workerSessionId: 'worker_session_ambiguous',
        taskId: task.id,
        projectId: task.projectId,
        modelId: task.modelId,
        attempt: 1,
        startIdempotencyKey: 'unattended-task_r3_worker-attempt-1',
        occurredAt,
      });
      expect(prepared.state).toBe('starting');

      await expect(adapter.start(startInput())).rejects.toThrow(/cannot be replayed safely/u);
      await expect(adapter.reconcileStart(task, 1, signal())).rejects.toThrow(/unresolved/u);
      expect(dependencies.runtime.start).not.toHaveBeenCalled();
      expect(workers.get(prepared.workerSessionId)).toMatchObject({ state: 'starting' });
    });
  });

  it('reports definitively cleaned pre-launch starts as not started', async () => {
    await withWorker(async ({ adapter, workers }) => {
      const prepared = workers.prepare({
        workerSessionId: 'worker_session_cleaned',
        taskId: task.id,
        projectId: task.projectId,
        modelId: task.modelId,
        attempt: 1,
        startIdempotencyKey: 'unattended-task_r3_worker-attempt-1',
        occurredAt,
      });
      workers.markState(prepared.workerSessionId, prepared.version, 'stopped', occurredAt);

      await expect(adapter.reconcileStart(task, 1, signal())).resolves.toEqual({
        status: 'not_started',
      });
    });
  });

  it('accepts completion only from a strictly validated structured receipt', async () => {
    await withWorker(async ({ adapter, dependencies }) => {
      await adapter.start(startInput());

      expect(() => {
        adapter.ingestProtocolMessage({
          workerSessionId: 'worker_session_123456',
          nativeSessionId: 'native_worker_1',
          sequence: 1,
          message: '{"type":"completed"}',
        });
      }).toThrow(/protocol identity/u);
      expect(() => {
        adapter.ingestProtocolMessage({
          workerSessionId: 'worker_session_123456',
          nativeSessionId: 'native_worker_1',
          sequence: 1,
          message: {
            protocol: 1,
            type: 'completed',
            taskId: 'stale_task',
            summary: 'Wrong task.',
            verifiedTests: [],
          },
        });
      }).toThrow(/protocol identity/u);

      adapter.ingestProtocolMessage({
        workerSessionId: 'worker_session_123456',
        nativeSessionId: 'native_worker_1',
        sequence: 1,
        message: {
          protocol: 1,
          type: 'completed',
          taskId: task.id,
          summary: 'Finished the bounded task.',
          verifiedTests: ['focused worker test'],
        },
      });
      await expect(adapter.observe('worker_session_123456', signal())).resolves.toEqual({
        status: 'completed',
        completionEvidence: 'verified_worker_protocol',
        context: {
          status: 'unknown',
          reason: 'Pinned OpenCode context occupancy is unavailable.',
          observedAt: occurredAt,
        },
      });
      expect(dependencies.reconcile).not.toHaveBeenCalled();
    });
  });

  it('binds structured receipts to the exact native worker session', async () => {
    await withWorker(async ({ adapter, workers }) => {
      await adapter.start(startInput());

      expect(() => {
        adapter.ingestProtocolMessage({
          workerSessionId: 'worker_session_123456',
          nativeSessionId: 'native_worker_other',
          sequence: 1,
          message: {
            protocol: 1,
            type: 'completed',
            taskId: task.id,
            summary: 'Wrong native session.',
            verifiedTests: [],
          },
        });
      }).toThrow(/native session identity does not match/u);
      expect(workers.latestReceipt('worker_session_123456')).toBeUndefined();
    });
  });

  it('returns only a checkpoint bound to the worker, native session, project, and task', async () => {
    await withWorker(async ({ adapter }) => {
      await adapter.start(startInput());
      const checkpoint = {
        projectId: task.projectId,
        taskId: task.id,
        completedWork: ['Completed one bounded step.'],
        currentStep: 'Checkpoint safely.',
        remainingWork: ['Continue in a fresh worker.'],
        unresolvedBlockers: [],
        lastVerifiedTests: ['worker test passed'],
        sourceSessionId: 'worker_session_123456',
        sourceNativeSessionId: 'native_worker_1',
        safeNextAction: 'Start one fresh worker.',
      } as const;
      adapter.ingestProtocolMessage({
        workerSessionId: 'worker_session_123456',
        nativeSessionId: 'native_worker_1',
        sequence: 1,
        message: { protocol: 1, type: 'checkpoint', taskId: task.id, checkpoint },
      });

      await expect(
        adapter.requestCheckpoint('worker_session_123456', task, signal()),
      ).resolves.toEqual(checkpoint);
    });
  });

  it('verifies exact ownership before observation and retains identity after failed cleanup', async () => {
    await withWorker(
      async ({ adapter, dependencies, workers }) => {
        await adapter.start(startInput());
        dependencies.supervisor.owns.mockReturnValueOnce(false);
        await expect(adapter.observe('worker_session_123456', signal())).rejects.toThrow(
          /ownership could not be verified/u,
        );

        dependencies.supervisor.owns.mockReturnValueOnce(true);
        await expect(
          adapter.stop('worker_session_123456', 'emergency_stop', signal()),
        ).resolves.toEqual({ stopped: false });
        expect(workers.get('worker_session_123456')).toMatchObject({
          state: 'unknown',
          runtimeId: 'runtime_worker_123456',
          processIdentity: identity,
          nativeSessionId: 'native_worker_1',
        });
        await expect(adapter.reconcileStop('worker_session_123456', signal())).resolves.toEqual({
          status: 'unknown',
        });
      },
      { stopStatus: 'stop_failed' },
    );
  });

  it('cleans up a partially started owned runtime and fails closed when cleanup is unverified', async () => {
    await withWorker(
      async ({ adapter, dependencies, workers }) => {
        await expect(adapter.start(startInput())).rejects.toThrow(/native create failed/u);
        expect(dependencies.runtime.stop).toHaveBeenCalledWith(
          'runtime_worker_123456',
          identity,
          5_000,
        );
        expect(workers.get('worker_session_123456')).toMatchObject({ state: 'unknown' });
        await expect(adapter.start(startInput())).rejects.toThrow(/cannot be replayed safely/u);
        expect(dependencies.runtime.start).toHaveBeenCalledOnce();
      },
      { createError: new Error('native create failed'), runtimeStopStatus: 'stop_failed' },
    );
  });

  it('persists exact launch identity before health completion and retains it on ambiguous cleanup', async () => {
    await withWorker(
      async ({ adapter, dependencies, workers }) => {
        await expect(adapter.start(startInput())).rejects.toThrow(/runtime health failed/u);
        expect(dependencies.runtime.stop).toHaveBeenCalledWith(
          'runtime_worker_123456',
          identity,
          5_000,
        );
        expect(workers.get('worker_session_123456')).toMatchObject({
          state: 'unknown',
          runtimeId: 'runtime_worker_123456',
          processIdentity: identity,
        });
        await expect(adapter.start(startInput())).rejects.toThrow(/cannot be replayed safely/u);
        expect(dependencies.runtime.start).toHaveBeenCalledOnce();
      },
      { runtimeStartError: new Error('runtime health failed'), runtimeStopStatus: 'stop_failed' },
    );
  });

  it('reconciles cleanup only from the exact retained exit observation', async () => {
    await withWorker(async ({ adapter, dependencies, workers }) => {
      await adapter.start(startInput());
      dependencies.supervisor.owns.mockReturnValue(false);
      dependencies.supervisor.observeExit.mockResolvedValueOnce({
        status: 'not_owned',
        expected: false,
      });
      await expect(adapter.reconcileStop('worker_session_123456', signal())).resolves.toEqual({
        status: 'unknown',
      });
      expect(workers.get('worker_session_123456')).toMatchObject({ state: 'running' });

      dependencies.supervisor.observeExit.mockResolvedValueOnce({
        status: 'exited',
        expected: false,
      });
      await expect(adapter.reconcileStop('worker_session_123456', signal())).resolves.toEqual({
        status: 'stopped',
      });
      expect(dependencies.supervisor.observeExit).toHaveBeenLastCalledWith(
        'runtime_worker_123456',
        identity,
      );
      expect(workers.get('worker_session_123456')).toMatchObject({ state: 'stopped' });
    });
  });

  it('rejects a started runtime whose current retained identity drifted', async () => {
    await withWorker(async ({ adapter, dependencies, workers }) => {
      dependencies.supervisor.identity.mockReturnValueOnce({ ...identity, pid: identity.pid + 1 });

      await expect(adapter.start(startInput())).rejects.toThrow(/ownership could not be verified/u);
      expect(dependencies.runtime.stop).toHaveBeenCalledWith(
        'runtime_worker_123456',
        identity,
        5_000,
      );
      expect(workers.get('worker_session_123456')).toMatchObject({ state: 'stopped' });
    });
  });
});

async function withWorker(
  operation: (context: {
    adapter: OpenCodeUnattendedWorker;
    workers: UnattendedWorkerRepository;
    dependencies: ReturnType<typeof fakeDependencies>;
  }) => Promise<void>,
  options: {
    readonly createError?: Error;
    readonly runtimeStartError?: Error;
    readonly runtimeStopStatus?: 'stopped' | 'stop_failed';
    readonly stopStatus?: 'stopped' | 'stop_failed';
    readonly denyAllPermissions?: boolean;
  } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const workers = new UnattendedWorkerRepository(database);
    const dependencies = fakeDependencies(options);
    const adapter = new OpenCodeUnattendedWorker(workers, dependencies as never, {
      now: () => new Date(occurredAt),
      workerSessionId: () => 'worker_session_123456',
      reconcile: dependencies.reconcile,
      ...(options.denyAllPermissions === undefined
        ? {}
        : { denyAllPermissions: options.denyAllPermissions }),
    });
    await operation({ adapter, workers, dependencies });
  } finally {
    database.close();
  }
}

function fakeDependencies(options: {
  readonly createError?: Error;
  readonly runtimeStartError?: Error;
  readonly runtimeStopStatus?: 'stopped' | 'stop_failed';
  readonly stopStatus?: 'stopped' | 'stop_failed';
}) {
  const supervisor = {
    identity: vi.fn(() => identity),
    owns: vi.fn(() => true),
    observeExit: vi.fn<
      () => Promise<
        | { readonly status: 'not_owned'; readonly expected: boolean }
        | { readonly status: 'exited'; readonly expected: boolean }
      >
    >(() => Promise.resolve({ status: 'not_owned', expected: false })),
  };
  return {
    projects: {
      revalidateForOperation: vi.fn(() =>
        Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] }),
      ),
    },
    runtime: {
      start: vi.fn((input: { readonly onLaunch?: (runtime: unknown) => void }) => {
        const launched = {
          runtimeId: 'runtime_worker_123456',
          identity,
          endpoint,
          exit: new Promise<never>(() => undefined),
        };
        input.onLaunch?.(launched);
        return options.runtimeStartError === undefined
          ? Promise.resolve(launched)
          : Promise.reject(options.runtimeStartError);
      }),
      stop: vi.fn(() =>
        Promise.resolve({ status: options.runtimeStopStatus ?? 'stopped', forced: true } as const),
      ),
    },
    nativeSessions: {
      validate: vi.fn(() => Promise.resolve()),
      create: vi.fn(() =>
        options.createError === undefined
          ? Promise.resolve({
              id: 'native_worker_1',
              directory,
              model: { providerId: task.providerId, modelId: task.modelId },
            })
          : Promise.reject(options.createError),
      ),
    },
    prompts: {
      send: vi.fn((input: { readonly beforeSend: () => void }) => {
        input.beforeSend();
        return Promise.resolve({ sentAt: occurredAt, acceptedAt: occurredAt });
      }),
    },
    stops: {
      stop: vi.fn(() =>
        Promise.resolve({ status: options.stopStatus ?? 'stopped', forced: true } as const),
      ),
    },
    supervisor,
    endpoint: () => endpoint,
    reconcile: vi.fn(() =>
      Promise.resolve({
        state: 'running' as const,
        nativeStatus: 'busy',
        messages: [],
        approvals: [],
        observedModel: { providerId: task.providerId, modelId: task.modelId },
      }),
    ),
  };
}

function startInput() {
  return {
    task,
    idempotencyKey: 'unattended-task_r3_worker-attempt-1',
    signal: signal(),
  } as const;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}
