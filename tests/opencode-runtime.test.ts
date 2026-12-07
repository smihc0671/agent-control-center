import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OpenCodeRuntimeService } from '../apps/server/src/sessions/opencode-runtime-service.js';

const databasePath = path.resolve('.tmp', 'opencode-runtime-test.sqlite');
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const occurredAt = '2026-09-21T03:00:00.000Z';
const identity = {
  pid: 1234,
  startTime: occurredAt,
  executablePath: String.raw`F:\Tools\opencode.exe`,
  runtimeNonce: 'runtime_1234567890123456',
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('OpenCodeRuntimeService', () => {
  it('journals spawn separately and confirms only after authenticated health', async () => {
    await withRuntime(async ({ service, supervisor, journal, health }) => {
      const runtime = await service.start({
        targetId: 'session_1',
        idempotencyKey: 'runtime-start-1',
        endpoint,
        signal: new AbortController().signal,
        onLaunch: (launched) => {
          expect(health).not.toHaveBeenCalled();
          expect(launched).toMatchObject({
            runtimeId: 'runtime_1234567890123456',
            identity,
          });
        },
      });

      expect(runtime.runtimeId).toBe('runtime_1234567890123456');
      expect(supervisor.launch).toHaveBeenCalledWith('opencode', {
        arguments: ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '41234'],
        environment: {
          OPENCODE_SERVER_USERNAME: endpoint.username,
          OPENCODE_SERVER_PASSWORD: endpoint.password,
        },
      });
      expect(health).toHaveBeenCalledWith(endpoint, 2_000, expect.any(AbortSignal));
      expect(journal.getByKey('runtime-start-1')).toMatchObject({
        operationType: 'runtime.spawn',
        state: 'confirmed',
        safeReference: runtime.runtimeId,
      });
    });
  });

  it('force-stops unhealthy runtimes and records definitive cleanup failure', async () => {
    await withRuntime(
      async ({ service, supervisor, journal }) => {
        await expect(
          service.start({
            targetId: 'session_1',
            idempotencyKey: 'runtime-start-failed',
            endpoint,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow(/health failed/u);
        expect(supervisor.stop).toHaveBeenCalledWith({
          runtimeId: 'runtime_1234567890123456',
          expectedIdentity: identity,
          mode: 'force',
          gracefulTimeoutMilliseconds: 0,
          forceTimeoutMilliseconds: 5_000,
        });
        expect(journal.getByKey('runtime-start-failed')).toMatchObject({ state: 'failed' });
      },
      { healthError: new Error('health failed') },
    );
  });

  it('records unknown and refuses replay when unhealthy runtime cleanup is unverifiable', async () => {
    await withRuntime(
      async ({ service, journal }) => {
        const input = {
          targetId: 'session_1',
          idempotencyKey: 'runtime-start-unknown',
          endpoint,
          signal: new AbortController().signal,
        };
        await expect(service.start(input)).rejects.toThrow(/health failed/u);
        expect(journal.getByKey(input.idempotencyKey)).toMatchObject({ state: 'unknown' });
        await expect(service.start(input)).rejects.toThrow(/cannot be replayed/u);
      },
      { healthError: new Error('health failed'), stopStatus: 'stop_failed' },
    );
  });

  it('records unknown when cleanup itself throws', async () => {
    await withRuntime(
      async ({ service, supervisor, journal }) => {
        supervisor.stop.mockRejectedValueOnce(new Error('native stop failed'));
        await expect(
          service.start({
            targetId: 'session_1',
            idempotencyKey: 'runtime-start-stop-error',
            endpoint,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow(/health failed/u);
        expect(journal.getByKey('runtime-start-stop-error')).toMatchObject({ state: 'unknown' });
      },
      { healthError: new Error('health failed') },
    );
  });
});

async function withRuntime(
  operation: (context: {
    service: OpenCodeRuntimeService;
    supervisor: ReturnType<typeof fakeSupervisor>;
    journal: OperationJournal;
    health: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  options: { healthError?: Error; stopStatus?: 'stopped' | 'stop_failed' } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const supervisor = fakeSupervisor(options.stopStatus);
    const health = vi.fn(() =>
      options.healthError === undefined ? Promise.resolve() : Promise.reject(options.healthError),
    );
    await operation({
      service: new OpenCodeRuntimeService(database, supervisor, {
        definitionId: 'opencode',
        healthTimeoutMilliseconds: 2_000,
        now: () => new Date(occurredAt),
        health,
      }),
      supervisor,
      journal: new OperationJournal(database),
      health,
    });
  } finally {
    database.close();
  }
}

function fakeSupervisor(stopStatus: 'stopped' | 'stop_failed' = 'stopped') {
  return {
    launch: vi.fn(() => ({
      runtimeId: 'runtime_1234567890123456',
      identity,
      exit: new Promise<never>(() => undefined),
    })),
    stop: vi.fn(() => Promise.resolve({ status: stopStatus, forced: true } as const)),
  };
}
