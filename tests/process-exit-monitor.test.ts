import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { ProcessIdentity } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { ProcessExitMonitor } from '../apps/server/src/sessions/process-exit-monitor.js';
import { SafetyRepository, type WorkLease } from '../apps/server/src/safety/safety-repository.js';
import {
  ProcessSupervisor,
  type ManagedProcess,
} from '../apps/server/src/sessions/process-supervisor.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { SessionTransitionService } from '../apps/server/src/sessions/session-transition-service.js';

const databasePath = path.resolve('.tmp', 'process-exit-monitor-test.sqlite');
const occurredAt = '2026-09-21T01:00:00.000Z';
const runtimeId = 'runtime_1234567890123456';
const definition = {
  executablePath: 'C:\\fixed\\agent.exe',
  arguments: ['serve'],
  workingDirectory: 'C:\\fixed\\workspace',
  environment: { SystemRoot: 'C:\\Windows' },
} as const;

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('ProcessExitMonitor', () => {
  it('transitions and audits an unexpected exit as failed', async () => {
    await withMonitor(async ({ process, monitor, sessions, audit }) => {
      const monitored = monitor.monitor('session_1234', runtimeId, process.identity);
      process.exit.resolve(true);

      await expect(monitored).resolves.toMatchObject({ state: 'failed', controlStatus: 'normal' });
      expect(audit.listAfter(0, 10).at(-1)).toMatchObject({
        operation: 'session.transition',
        details: { cause: 'unexpected_process_exit', from: 'running', to: 'failed' },
      });
      expect(sessions.get('session_1234')).toMatchObject({ state: 'failed' });
    });
  });

  it('transitions an observed exit after stop intent as stopped', async () => {
    await withMonitor(async ({ process, supervisor, monitor }) => {
      const monitored = monitor.monitor('session_1234', runtimeId, process.identity);
      const stopped = supervisor.stop({
        runtimeId,
        expectedIdentity: process.identity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 50,
      });
      process.exit.resolve(true);

      await expect(stopped).resolves.toEqual({ status: 'stopped', forced: true });
      await expect(monitored).resolves.toMatchObject({ state: 'stopped' });
    });
  });

  it('does not transition from persisted identity when runtime ownership is absent', async () => {
    await withMonitor(async ({ process, monitor, sessions }) => {
      await expect(
        monitor.monitor('session_1234', 'persisted-runtime-nonce', process.identity),
      ).resolves.toBeUndefined();
      expect(sessions.get('session_1234')).toMatchObject({ state: 'running' });
    });
  });

  it('releases the captured managed lease when another observer already persisted exit', async () => {
    await withMonitor(async ({ process, supervisor, monitor, sessions, safety, lease }) => {
      const monitored = monitor.monitor('session_1234', runtimeId, process.identity, lease);
      const current = sessions.get('session_1234');
      if (current === undefined) throw new Error('Expected session.');
      sessions.updateState(current.id, current.version, 'stopped', 'normal', occurredAt);
      process.exit.resolve(true);

      await expect(monitored).resolves.toMatchObject({ state: 'stopped' });
      expect(safety.getLease('managed_session')).toBeUndefined();
      expect(supervisor.identity(runtimeId)).toBeUndefined();
    }, true);
  });

  it('settles lease cleanup before graceful host shutdown completes', async () => {
    await withMonitor(async ({ process, monitor, safety, lease }) => {
      void monitor.monitor('session_1234', runtimeId, process.identity, lease);
      const settled = monitor.settle();
      process.exit.resolve(true);

      await expect(settled).resolves.toBeUndefined();
      expect(safety.getLease('managed_session')).toBeUndefined();
    }, true);
  });
});

async function withMonitor(
  operation: (context: {
    process: ReturnType<typeof fakeProcess>;
    supervisor: ProcessSupervisor;
    monitor: ProcessExitMonitor;
    sessions: SessionRepository;
    audit: AuditRepository;
    safety: SafetyRepository;
    lease: WorkLease;
  }) => Promise<void>,
  createLease = false,
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const sessions = new SessionRepository(database);
    const created = sessions.create({
      id: 'session_1234',
      projectId: 'project_1234',
      adapterType: 'fake',
      occurredAt,
    });
    new SessionTransitionService(database).transition({
      sessionId: created.id,
      expectedVersion: created.version,
      to: 'running',
      cause: 'runtime_ready',
      correlationId: 'runtime-ready',
      occurredAt,
    });
    const process = fakeProcess();
    const supervisor = new ProcessSupervisor(
      new Map([['opencode', definition]]),
      { launch: () => process },
      () => runtimeId,
      { initiallyLocked: false },
    );
    supervisor.launch('opencode');
    const safety = new SafetyRepository(database);
    const lease = createLease
      ? safety.acquireLease('managed_session', 'session_1234', occurredAt)
      : undefined;
    if (createLease && lease === undefined) throw new Error('Expected managed lease.');
    await operation({
      process,
      supervisor,
      monitor: new ProcessExitMonitor(database, supervisor, {
        now: () => new Date(occurredAt),
        correlationId: () => 'process-exit',
      }),
      sessions,
      audit: new AuditRepository(database),
      safety,
      lease: lease ?? {
        kind: 'managed_session',
        ownerId: 'unused',
        generation: 1,
        acquiredAt: occurredAt,
      },
    });
  } finally {
    database.close();
  }
}

function fakeProcess(): ManagedProcess & { exit: ReturnType<typeof deferred<boolean>> } {
  const exit = deferred<boolean>();
  const identity: ProcessIdentity = {
    pid: 1234,
    startTime: occurredAt,
    executablePath: definition.executablePath,
    runtimeNonce: runtimeId,
  };
  return {
    identity,
    exit,
    waitForExit: vi.fn(() => exit.promise),
    terminate: vi.fn(() => exit.promise),
    releaseAfterExit: vi.fn(),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}
