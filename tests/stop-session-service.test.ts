import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { ProcessIdentity } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import type { OpenCodeStopService } from '../apps/server/src/sessions/opencode-stop-service.js';
import {
  StopSessionError,
  StopSessionService,
} from '../apps/server/src/sessions/stop-session-service.js';

const databasePath = path.resolve('.tmp', 'stop-session-service-test.sqlite');
const occurredAt = '2026-09-21T17:00:00.000Z';
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const identity: ProcessIdentity = {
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

describe('StopSessionService', () => {
  it('journals and audits before stopping, then reports only observed exit and replays once', async () => {
    await withService(async ({ service, database, dependencies }) => {
      dependencies.stops.stop.mockImplementationOnce((input) => {
        expect(new OperationJournal(database).getByKey('stop_key_12345678')).toMatchObject({
          state: 'sent',
        });
        expect(new SessionRepository(database).get('session_12345678')).toMatchObject({
          controlStatus: 'reconciling',
        });
        input.beforeStop?.();
        return Promise.resolve({ status: 'stopped', forced: false });
      });

      await expect(service.stop(request())).resolves.toMatchObject({
        status: 'stopped',
        forced: false,
        replayed: false,
        session: { state: 'stopped', controlStatus: 'normal' },
      });
      await expect(service.stop(request())).resolves.toMatchObject({
        status: 'stopped',
        replayed: true,
      });
      expect(dependencies.stops.stop).toHaveBeenCalledOnce();
      expect(dependencies.stops.stop).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session_12345678',
          projectId: 'project_12345678',
          nativeSessionId: 'native_session_1',
          runtimeId: identity.runtimeNonce,
          expectedIdentity: identity,
          endpoint,
        }),
      );
      expect(new SafetyRepository(database).getLease('managed_session')).toBeUndefined();
      expect(new SafetyRepository(database).getLease('heavy_agent')).toBeUndefined();
      expect(new OperationJournal(database).getByKey('stop_key_12345678')).toMatchObject({
        state: 'confirmed',
      });
      expect(new AuditRepository(database).listAfter(0, 20).map((event) => event.outcome)).toEqual(
        expect.arrayContaining(['attempted', 'stopped', 'replayed']),
      );
    });
  });

  it('marks stop_failed, locks admission and latch, retains leases, and blocks retry', async () => {
    await withService(
      async ({ service, database, dependencies }) => {
        await expect(service.stop(request())).resolves.toMatchObject({
          status: 'stop_failed',
          forced: true,
          latchLocked: true,
          session: { state: 'running', controlStatus: 'stop_failed' },
        });
        expect(dependencies.supervisor.lockExecution).toHaveBeenCalledOnce();
        expect(new SafetyRepository(database).getLatch()).toMatchObject({
          locked: true,
          reason: 'normal_stop_failed',
        });
        expect(new SafetyRepository(database).getLease('managed_session')).toBeDefined();
        expect(new SafetyRepository(database).getLease('heavy_agent')).toBeDefined();
        expect(new OperationJournal(database).getByKey('stop_key_12345678')).toMatchObject({
          state: 'unknown',
        });
        await expect(service.stop(request())).rejects.toMatchObject({ code: 'conflict' });
        await expect(
          service.stop(request({ idempotencyKey: 'stop_key_different1', expectedVersion: 4 })),
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(dependencies.stops.stop).toHaveBeenCalledOnce();
      },
      { stopResult: { status: 'stop_failed', forced: true } },
    );
  });

  it('preserves an existing emergency latch on a failed normal stop', async () => {
    await withService(
      async ({ service, database }) => {
        const safety = new SafetyRepository(database);
        const emergency = safety.lock('emergency_stop', occurredAt);
        await service.stop(request());
        expect(safety.getLatch()).toMatchObject({
          locked: true,
          generation: emergency.generation,
          reason: 'emergency_stop',
        });
      },
      { stopResult: { status: 'stop_failed', forced: true } },
    );
  });

  it('force-stops the exact owned Job when native abort fails before process control', async () => {
    await withService(async ({ service, dependencies, database }) => {
      dependencies.stops.stop.mockRejectedValueOnce(new Error('project identity changed'));
      await expect(service.stop(request())).resolves.toMatchObject({
        status: 'stopped',
        forced: true,
        session: { state: 'stopped' },
      });
      expect(dependencies.supervisor.stop).toHaveBeenCalledWith({
        runtimeId: identity.runtimeNonce,
        expectedIdentity: identity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 500,
      });
      expect(new OperationJournal(database).getByKey('stop_key_12345678')).toMatchObject({
        state: 'confirmed',
      });
    });
  });

  it('reconciles concurrent natural exit after an ambiguous native abort without forcing', async () => {
    await withService(async ({ service, dependencies, database }) => {
      dependencies.stops.stop.mockImplementationOnce(() => {
        dependencies.supervisor.owns.mockReturnValue(false);
        const current = new SessionRepository(database).get('session_12345678');
        if (current === undefined) throw new Error('Expected session.');
        new SessionRepository(database).updateState(
          current.id,
          current.version,
          'failed',
          'normal',
          occurredAt,
        );
        return Promise.reject(new Error('native outcome unknown'));
      });
      await expect(service.stop(request())).resolves.toMatchObject({
        status: 'already_exited',
        session: { state: 'failed' },
      });
      expect(dependencies.supervisor.stop).not.toHaveBeenCalled();
    });
  });

  it('does not treat missing ownership as exit proof while the session is still live', async () => {
    await withService(
      async ({ service, dependencies, database }) => {
        dependencies.stops.stop.mockImplementationOnce(() => {
          dependencies.supervisor.owns.mockReturnValue(false);
          return Promise.reject(new Error('native outcome unknown'));
        });
        await expect(service.stop(request())).rejects.toMatchObject({ code: 'conflict' });
        expect(new SessionRepository(database).get('session_12345678')).toMatchObject({
          state: 'running',
          controlStatus: 'normal',
        });
      },
      { stopResult: { status: 'not_owned', forced: false } },
    );
  });

  it('rejects stale project, session version, owner, and action-time identity without process control', async () => {
    await withService(async ({ service, dependencies }) => {
      await expect(service.stop(request({ projectId: 'project_other' }))).rejects.toMatchObject({
        code: 'conflict',
      });
      await expect(service.stop(request({ expectedVersion: 99 }))).rejects.toMatchObject({
        code: 'conflict',
      });
      dependencies.supervisor.owns.mockReturnValueOnce(false);
      await expect(service.stop(request())).rejects.toMatchObject({ code: 'conflict' });
      expect(dependencies.stops.stop).not.toHaveBeenCalled();
    });

    await removeDatabase();
    await withService(async ({ service, dependencies, database }) => {
      dependencies.stops.stop.mockImplementationOnce((input) => {
        database.run(
          "UPDATE managed_sessions SET native_session_id = 'native_stale' WHERE id = 'session_12345678'",
        );
        input.beforeStop?.();
        return Promise.resolve({ status: 'stopped', forced: false });
      });
      await expect(service.stop(request())).rejects.toMatchObject({ code: 'conflict' });
      expect(dependencies.supervisor.lockExecution).not.toHaveBeenCalled();
      expect(new SessionRepository(database).get('session_12345678')).toMatchObject({
        state: 'running',
        controlStatus: 'normal',
      });
      expect(new OperationJournal(database).getByKey('stop_key_12345678')).toMatchObject({
        state: 'failed',
      });
    });
  });

  it('handles an already exited session without native abort or process termination', async () => {
    await withService(
      async ({ service, dependencies }) => {
        await expect(service.stop(request())).resolves.toMatchObject({
          status: 'already_exited',
          replayed: false,
          session: { state: 'failed' },
        });
        expect(dependencies.stops.stop).not.toHaveBeenCalled();
      },
      { state: 'failed', owned: false, leases: false },
    );
  });

  it('treats database failure before durable intent as no side effect', async () => {
    await withService(async ({ service, database, dependencies }) => {
      database.run('DROP TABLE audit_events');
      await expect(service.stop(request())).rejects.toBeInstanceOf(StopSessionError);
      expect(dependencies.stops.stop).not.toHaveBeenCalled();
      expect(new SessionRepository(database).get('session_12345678')).toMatchObject({
        controlStatus: 'normal',
      });
      expect(new OperationJournal(database).getByKey('stop_key_12345678')).toBeUndefined();
    });
  });
});

async function removeDatabase(): Promise<void> {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
}

function request(overrides: Partial<Parameters<StopSessionService['stop']>[0]> = {}) {
  return {
    sessionId: 'session_12345678',
    projectId: 'project_12345678',
    expectedVersion: 3,
    idempotencyKey: 'stop_key_12345678',
    authSessionId: 'auth_session_1234',
    correlationId: 'correlation_1234',
    authorize: () => true,
    signal: new AbortController().signal,
    gracefulTimeoutMilliseconds: 100,
    forceTimeoutMilliseconds: 500,
    ...overrides,
  };
}

async function withService(
  operation: (context: {
    service: StopSessionService;
    database: DatabaseConnection;
    dependencies: ReturnType<typeof dependencies>;
  }) => Promise<void>,
  options: {
    stopResult?: { status: 'stopped' | 'stop_failed' | 'not_owned'; forced: boolean };
    state?: 'running' | 'failed';
    owned?: boolean;
    leases?: boolean;
  } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    seedSession(database, options.state ?? 'running', options.leases ?? true);
    const deps = dependencies(options.stopResult, options.owned ?? true);
    await operation({
      service: new StopSessionService(database, deps, { now: () => new Date(occurredAt) }),
      database,
      dependencies: deps,
    });
  } finally {
    database.close();
  }
}

function seedSession(
  database: DatabaseConnection,
  state: 'running' | 'failed',
  leases: boolean,
): void {
  const sessions = new SessionRepository(database);
  const created = sessions.create({
    id: 'session_12345678',
    projectId: 'project_12345678',
    adapterType: 'opencode',
    occurredAt,
  });
  const identified = sessions.setRuntimeIdentity(
    created.id,
    created.version,
    identity,
    'native_session_1',
    occurredAt,
  );
  if (identified === undefined) throw new Error('Fixture identity failed.');
  const current = sessions.updateState(
    identified.id,
    identified.version,
    state,
    'normal',
    occurredAt,
  );
  if (current === undefined) throw new Error('Fixture state failed.');
  if (leases) {
    const safety = new SafetyRepository(database);
    safety.acquireLease('managed_session', current.id, occurredAt);
    safety.acquireLease('heavy_agent', 'prompt_operation', occurredAt);
  }
}

function dependencies(
  stopResult: { status: 'stopped' | 'stop_failed' | 'not_owned'; forced: boolean } = {
    status: 'stopped',
    forced: false,
  },
  owned = true,
) {
  return {
    stops: {
      stop: vi.fn<OpenCodeStopService['stop']>(() => Promise.resolve(stopResult)),
    },
    endpoint: vi.fn(() => endpoint),
    supervisor: {
      owns: vi.fn(() => owned),
      lockExecution: vi.fn(),
      stop: vi.fn(() => Promise.resolve(stopResult)),
    },
  };
}
