import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { ProcessIdentity } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { EmergencyStopService } from '../apps/server/src/safety/emergency-stop-service.js';
import type { EmergencyPersistenceMarker } from '../apps/server/src/safety/safety-repository.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import {
  ProcessSupervisor,
  type ManagedProcess,
} from '../apps/server/src/sessions/process-supervisor.js';

const databasePath = path.resolve('.tmp', 'emergency-stop-service-test.sqlite');
const occurredAt = '2026-09-21T12:00:00.000Z';
const runtimeId = 'runtime_1234567890123456';
const definition = {
  executablePath: String.raw`C:\fixed\agent.exe`,
  arguments: ['serve'],
  workingDirectory: String.raw`C:\fixed\workspace`,
  environment: {},
} as const;

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('EmergencyStopService', () => {
  it('locks first, terminates retained ownership once, and fully audits repeated requests', async () => {
    await withService(async ({ service, process, database, marker }) => {
      const authorize = vi.fn(() => true);
      const first = service.stop(request(authorize));
      const repeated = service.stop(request(authorize));

      await expect(first).resolves.toMatchObject({
        status: 'stopped',
        latchPersisted: true,
        replayed: false,
        targets: [{ runtimeId, status: 'stopped' }],
      });
      await expect(repeated).resolves.toMatchObject({ status: 'stopped', replayed: true });
      expect(process.terminate).toHaveBeenCalledOnce();
      expect(new SafetyRepository(database).getLatch()).toMatchObject({
        locked: true,
        reason: 'emergency_stop',
      });
      expect(marker.markFailed.mock.calls).toHaveLength(1);
      expect(marker.clear.mock.calls).toHaveLength(1);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(new AuditRepository(database).listAfter(0, 10).slice(0, 2)).toMatchObject([
        { operation: 'emergency.stop', outcome: 'attempted' },
        { operation: 'emergency.stop', outcome: 'stopped' },
      ]);
      expect(new AuditRepository(database).listAfter(0, 10).at(-1)).toMatchObject({
        operation: 'emergency.stop',
        outcome: 'replayed',
      });
      expect(new OperationJournal(database).getByKey('emergency_key_1234')).toMatchObject({
        operationType: 'emergency.stop',
        state: 'confirmed',
      });
    });
  });

  it('still terminates retained Jobs when latch persistence and audit fail', async () => {
    const process = fakeProcess();
    const supervisor = createSupervisor(process);
    supervisor.launch('opencode');
    const marker = memoryMarker();
    const database = failingDatabase();
    const service = new EmergencyStopService(database, supervisor, marker, {
      now: () => new Date(occurredAt),
    });

    await expect(service.stop(request())).resolves.toMatchObject({
      status: 'stopped',
      latchPersisted: false,
    });
    expect(process.terminate).toHaveBeenCalledOnce();
    expect(marker.markFailed.mock.calls).toHaveLength(1);
    expect(marker.exists()).toBe(true);
    expect(() => supervisor.launch('opencode')).toThrow(/Emergency execution lock/u);
  });

  it('keeps attention required when termination cannot be verified', async () => {
    await withService(
      async ({ service, process, supervisor }) => {
        await expect(service.stop(request())).resolves.toMatchObject({
          status: 'attention_required',
          targets: [{ status: 'stop_failed' }],
        });
        expect(process.releaseAfterExit).not.toHaveBeenCalled();
        expect(supervisor.executionLocked()).toBe(true);
      },
      fakeProcess({ terminate: vi.fn(() => Promise.resolve(false)) }),
    );
  });

  it('does not target unrelated or already-exited processes', async () => {
    const unrelated = fakeProcess({
      identity: { ...identity(), pid: 9999, runtimeNonce: 'unrelated_1234567890123456' },
    });
    await withService(async ({ service, process }) => {
      await service.stop(request());
      expect(process.terminate).toHaveBeenCalledOnce();
      expect(unrelated.terminate).not.toHaveBeenCalled();
    });
  });

  it('treats a process observed exited before the emergency snapshot as already safe', async () => {
    const process = fakeProcess({ waitForExit: vi.fn(() => Promise.resolve(true)) });
    await withService(async ({ service }) => {
      await Promise.resolve();
      await expect(service.stop(request())).resolves.toMatchObject({
        status: 'stopped',
        targets: [],
      });
      expect(process.terminate).not.toHaveBeenCalled();
    }, process);
  });

  it('attempts bounded graceful abort before authoritative Job termination', async () => {
    await withService(async ({ service, process }) => {
      const order: string[] = [];
      process.terminate.mockImplementation(() => {
        order.push('force');
        return Promise.resolve(true);
      });
      await service.stop({
        ...request(),
        gracefulAbort: () => {
          order.push('abort');
          return Promise.resolve();
        },
      });
      expect(order).toEqual(['abort', 'force']);
    });
  });

  it('starts a new emergency campaign after explicit unlock generation change', async () => {
    const first = fakeProcess();
    const secondRuntimeId = 'runtime_5678901234567890';
    const second = fakeProcess({
      identity: { ...identity(), pid: 5678, runtimeNonce: secondRuntimeId },
    });
    const launch = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const supervisor = new ProcessSupervisor(
      new Map([['opencode', definition]]),
      { launch },
      runtimeIds(runtimeId, secondRuntimeId),
      { initiallyLocked: false },
    );
    supervisor.launch('opencode');
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new EmergencyStopService(database, supervisor, memoryMarker(), {
        now: () => new Date(occurredAt),
      });
      await service.stop(request());
      supervisor.unlockExecution();
      supervisor.launch('opencode');
      await service.stop({ ...request(), idempotencyKey: 'emergency_key_5678' });
      expect(first.terminate).toHaveBeenCalledOnce();
      expect(launch).toHaveBeenCalledTimes(2);
      expect(second.terminate).toHaveBeenCalledOnce();
    } finally {
      database.close();
    }
  });

  it('rejects a confirmed stale key before locking or terminating new work', async () => {
    const first = fakeProcess();
    const secondRuntimeId = 'runtime_5678901234567890';
    const second = fakeProcess({
      identity: { ...identity(), pid: 5678, runtimeNonce: secondRuntimeId },
    });
    const supervisor = new ProcessSupervisor(
      new Map([['opencode', definition]]),
      { launch: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second) },
      runtimeIds(runtimeId, secondRuntimeId),
      { initiallyLocked: false },
    );
    supervisor.launch('opencode');
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const service = new EmergencyStopService(database, supervisor, memoryMarker(), {
        now: () => new Date(occurredAt),
      });
      await service.stop(request());
      supervisor.unlockExecution();
      supervisor.launch('opencode');

      expect(() => service.stop(request())).toThrow(/idempotency conflict/u);
      expect(supervisor.executionLocked()).toBe(false);
      expect(second.terminate).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it('rejects authorization failure before locking or termination', async () => {
    await withService(({ service, process, supervisor }) => {
      expect(() => service.stop(request(() => false))).toThrow(/authorization failed/u);
      expect(supervisor.executionLocked()).toBe(false);
      expect(process.terminate).not.toHaveBeenCalled();
      return Promise.resolve();
    });
  });
  it('binds in-memory replay to the original authenticated owner session', async () => {
    await withService(async ({ service, process }) => {
      await service.stop(request());
      expect(() => service.stop({ ...request(), authSessionId: 'another_auth_session' })).toThrow(
        'idempotency conflict',
      );
      expect(process.terminate).toHaveBeenCalledTimes(1);
    });
  });
  it('attempts every owned target and returns attention required if one supervisor call throws', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const targets = [
        { runtimeId, identity: identity() },
        {
          runtimeId: 'second_runtime_12345',
          identity: { ...identity(), runtimeNonce: 'second_runtime_12345', pid: 5678 },
        },
      ];
      const terminate = vi
        .fn()
        .mockRejectedValueOnce(new Error('fixture failure'))
        .mockResolvedValueOnce({ status: 'stopped', forced: true });
      const service = new EmergencyStopService(
        database,
        {
          lockExecutionAndSnapshot: () => targets,
          executionGeneration: () => 1,
          emergencyStop: terminate,
        },
        memoryMarker(),
      );
      const result = await service.stop(request());
      expect(result.status).toBe('attention_required');
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(result.targets.map((target) => target.status)).toEqual(['stop_failed', 'stopped']);
      expect(new SafetyRepository(database).getLatch().locked).toBe(true);
    } finally {
      database.close();
    }
  });
});

async function withService(
  operation: (context: {
    service: EmergencyStopService;
    process: ReturnType<typeof fakeProcess>;
    supervisor: ProcessSupervisor;
    database: DatabaseConnection;
    marker: ReturnType<typeof memoryMarker>;
  }) => Promise<void>,
  process = fakeProcess(),
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const supervisor = createSupervisor(process);
    supervisor.launch('opencode');
    const marker = memoryMarker();
    await operation({
      service: new EmergencyStopService(database, supervisor, marker, {
        now: () => new Date(occurredAt),
      }),
      process,
      supervisor,
      database,
      marker,
    });
  } finally {
    database.close();
  }
}

function createSupervisor(process: ManagedProcess): ProcessSupervisor {
  return new ProcessSupervisor(
    new Map([['opencode', definition]]),
    { launch: () => process },
    () => runtimeId,
    { initiallyLocked: false },
  );
}

function request(authorize: () => boolean = () => true) {
  return {
    authSessionId: 'auth_session_1234',
    correlationId: 'correlation_1234',
    idempotencyKey: 'emergency_key_1234',
    authorize,
    gracefulTimeoutMilliseconds: 0,
    forceTimeoutMilliseconds: 25,
  };
}

function fakeProcess(overrides: Partial<ManagedProcess> = {}) {
  return {
    identity: overrides.identity ?? identity(),
    waitForExit: vi.fn(overrides.waitForExit ?? (() => Promise.resolve(false))),
    terminate: vi.fn(overrides.terminate ?? (() => Promise.resolve(true))),
    releaseAfterExit: vi.fn(overrides.releaseAfterExit ?? (() => undefined)),
  };
}

function identity(): ProcessIdentity {
  return {
    pid: 1234,
    startTime: occurredAt,
    executablePath: definition.executablePath,
    runtimeNonce: runtimeId,
  };
}

function runtimeIds(...ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? ids.at(-1) ?? runtimeId;
}

function memoryMarker(): EmergencyPersistenceMarker & {
  markFailed: ReturnType<typeof vi.fn<() => void>>;
  clear: ReturnType<typeof vi.fn<() => void>>;
} {
  let marked = false;
  return {
    markFailed: vi.fn(() => {
      marked = true;
    }),
    clear: vi.fn(() => {
      marked = false;
    }),
    exists: () => marked,
  };
}

function failingDatabase(): DatabaseConnection {
  const failure = (): never => {
    throw new Error('database unavailable');
  };
  return {
    raw: undefined as never,
    close: () => undefined,
    execute: failure,
    run: failure,
    get: failure,
    all: failure,
    transaction: failure,
  };
}
