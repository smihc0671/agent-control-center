import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { SessionTransitionService } from '../apps/server/src/sessions/session-transition-service.js';
import { StartupReconciliationService } from '../apps/server/src/sessions/startup-reconciliation.js';
import { PromptOutcomeRepository } from '../apps/server/src/sessions/prompt-outcome-repository.js';

const databasePath = path.resolve('.tmp', 'startup-reconciliation-test.sqlite');
const occurredAt = '2026-09-21T02:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('StartupReconciliationService', () => {
  it('fails every persisted live session and audits restart reconciliation', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const transitions = new SessionTransitionService(database);
      create(sessions, 'session_starting');
      const running = create(sessions, 'session_running');
      transitions.transition({
        sessionId: running.id,
        expectedVersion: running.version,
        to: 'running',
        cause: 'runtime_ready',
        correlationId: 'ready',
        occurredAt,
      });

      const result = new StartupReconciliationService(database, {
        now: () => new Date(occurredAt),
        correlationId: () => 'startup-reconciliation',
      }).reconcile();

      expect(result.reconciled.map(({ id, state }) => ({ id, state }))).toEqual([
        { id: 'session_running', state: 'failed' },
        { id: 'session_starting', state: 'failed' },
      ]);
      expect(new AuditRepository(database).listAfter(0, 10).at(-1)).toMatchObject({
        operation: 'session.transition',
        details: { cause: 'control_server_restart_runtime_not_owned', to: 'failed' },
      });
    });
  });

  it('does not adopt or act on persisted PID diagnostics', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const created = create(sessions, 'session_with_pid');
      sessions.setProcessIdentity(
        created.id,
        created.version,
        {
          pid: process.pid,
          startTime: occurredAt,
          executablePath: process.execPath,
          runtimeNonce: 'persisted_runtime_1234567890',
        },
        occurredAt,
      );

      expect(new StartupReconciliationService(database).reconcile().reconciled).toMatchObject([
        { id: created.id, state: 'failed' },
      ]);
      expect(process.kill(process.pid, 0)).toBe(true);
    });
  });

  it('leaves terminal sessions unchanged and is idempotent', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const transitions = new SessionTransitionService(database);
      const created = create(sessions, 'session_terminal');
      transitions.transition({
        sessionId: created.id,
        expectedVersion: created.version,
        to: 'failed',
        cause: 'already_failed',
        correlationId: 'failure',
        occurredAt,
      });
      const service = new StartupReconciliationService(database);

      expect(service.reconcile()).toEqual({ reconciled: [], blockers: [] });
      expect(service.reconcile()).toEqual({ reconciled: [], blockers: [] });
      expect(sessions.get(created.id)).toMatchObject({ state: 'failed', version: 2 });
    });
  });

  it('fails a formerly live session and releases its exact lease after verified exit', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const created = identifiedSession(sessions, 'session_restart');
      const lease = safety.acquireLease('managed_session', created.id, occurredAt);
      expect(lease).toBeDefined();

      const result = service(database, 'exited').reconcile();

      expect(result).toMatchObject({
        reconciled: [{ id: created.id, state: 'failed' }],
        releasedLease: lease,
        blockers: [],
      });
      expect(safety.getLease('managed_session')).toBeUndefined();
      expect(new AuditRepository(database).listAfter(0, 20).at(-1)).toMatchObject({
        operation: 'managed_session.lease_reconciliation',
        outcome: 'released',
        details: { generation: lease?.generation, reason: 'verified_process_exit' },
      });
    });
  });

  it('releases a start lease when durable journals prove runtime launch was never attempted', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const created = create(sessions, 'session_prelaunch_crash');
      const lease = safety.acquireLease('managed_session', created.id, occurredAt);
      if (lease === undefined) throw new Error('Expected managed lease.');
      const journal = new OperationJournal(database);
      const start = journal.prepare({
        idempotencyKey: 'start_prelaunch_key_1234',
        operationType: 'session.start',
        targetId: created.id,
        occurredAt,
      });
      journal.transition(start.id, start.version, 'sent', occurredAt);

      const result = service(database, 'unverifiable').reconcile();

      expect(result).toMatchObject({ releasedLease: lease, blockers: [] });
      expect(safety.getLease('managed_session')).toBeUndefined();
      expect(sessions.get(created.id)).toMatchObject({ state: 'failed' });
    });
  });

  it('preserves a start lease after runtime launch intent when process identity is missing', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const created = create(sessions, 'session_launch_ambiguous');
      const lease = safety.acquireLease('managed_session', created.id, occurredAt);
      if (lease === undefined) throw new Error('Expected managed lease.');
      const journal = new OperationJournal(database);
      const start = journal.prepare({
        idempotencyKey: 'start_launch_key_12345',
        operationType: 'session.start',
        targetId: created.id,
        occurredAt,
      });
      journal.transition(start.id, start.version, 'sent', occurredAt);
      const runtime = journal.prepare({
        idempotencyKey: 'start_launch_key_12345_runtime',
        operationType: 'runtime.spawn',
        targetId: created.id,
        occurredAt,
      });
      journal.transition(runtime.id, runtime.version, 'sent', occurredAt);

      expect(service(database, 'exited').reconcile()).toMatchObject({
        blockers: [
          expect.objectContaining({
            reason: 'process_exit_unverifiable',
            detail: 'process_identity_missing',
          }),
        ],
      });
      expect(safety.getLease('managed_session')).toEqual(lease);
    });
  });

  it('recovers an already-failed session stale lease and repeated reconciliation is inert', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const identified = identifiedSession(sessions, 'session_failed_lease');
      const failed = new SessionTransitionService(database).transition({
        sessionId: identified.id,
        expectedVersion: identified.version,
        to: 'failed',
        cause: 'prior_restart',
        correlationId: 'prior-restart',
        occurredAt,
      });
      const lease = safety.acquireLease('managed_session', failed.id, occurredAt);
      if (lease === undefined) throw new Error('Expected managed lease.');
      const reconciliation = service(database, 'exited');

      expect(reconciliation.reconcile()).toMatchObject({ releasedLease: lease, blockers: [] });
      expect(reconciliation.reconcile()).toEqual({ reconciled: [], blockers: [] });
      expect(sessions.get(failed.id)).toMatchObject({ state: 'failed', version: failed.version });
      expect(
        new AuditRepository(database)
          .listAfter(0, 20)
          .filter((event) => event.operation === 'managed_session.lease_reconciliation'),
      ).toHaveLength(1);
    });
  });

  it('preserves the lease when the exact associated process is active', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const created = identifiedSession(sessions, 'session_active_process');
      const lease = safety.acquireLease('managed_session', created.id, occurredAt);
      if (lease === undefined) throw new Error('Expected managed lease.');

      expect(service(database, 'active').reconcile()).toMatchObject({
        reconciled: [{ id: created.id, state: 'failed' }],
        blockers: [
          {
            sessionId: created.id,
            leaseGeneration: lease.generation,
            reason: 'associated_process_active',
          },
        ],
      });
      expect(safety.getLease('managed_session')).toEqual(lease);
    });
  });

  it('preserves the lease and reports an unresolved emergency operation', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const created = identifiedSession(sessions, 'session_emergency');
      const lease = safety.acquireLease('managed_session', created.id, occurredAt);
      if (lease === undefined) throw new Error('Expected managed lease.');
      new OperationJournal(database).prepare({
        idempotencyKey: 'emergency_reconciliation_key',
        operationType: 'emergency.stop',
        targetId: 'managed_processes',
        occurredAt,
      });

      expect(service(database, 'exited').reconcile()).toMatchObject({
        blockers: [
          {
            sessionId: created.id,
            leaseGeneration: lease.generation,
            reason: 'unresolved_emergency_operation',
          },
        ],
      });
      expect(safety.getLease('managed_session')).toEqual(lease);
    });
  });

  it('reconciles a prompt lease only after the exact runtime exit is verified', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const session = identifiedSession(sessions, 'session_prompt_restart');
      let operation = new OperationJournal(database).prepare({
        idempotencyKey: 'prompt_restart_key_1234',
        operationType: 'prompt.mutation',
        targetId: session.id,
        occurredAt,
      });
      operation = new OperationJournal(database).transition(
        operation.id,
        operation.version,
        'sent',
        occurredAt,
      );
      new PromptOutcomeRepository(database).create({
        id: operation.id,
        sessionId: session.id,
        occurredAt,
      });
      const lease = safety.acquireLease('heavy_agent', operation.id, occurredAt);
      if (lease === undefined) throw new Error('Expected heavy lease.');

      const result = service(database, 'exited').reconcile();

      expect(result.releasedHeavyLease).toEqual(lease);
      expect(safety.getLease('heavy_agent')).toBeUndefined();
      expect(new PromptOutcomeRepository(database).get(operation.id)).toMatchObject({
        state: 'failed',
        errorCode: 'native_session_error',
      });
      expect(new OperationJournal(database).get(operation.id)).toMatchObject({
        state: 'reconciled',
        safeReference: 'runtime_exit_verified',
      });
    });
  });

  it('preserves a prompt lease while its exact runtime remains active', () => {
    withDatabase((database) => {
      const sessions = new SessionRepository(database);
      const safety = new SafetyRepository(database);
      const session = identifiedSession(sessions, 'session_prompt_active');
      const operation = new OperationJournal(database).prepare({
        idempotencyKey: 'prompt_active_key_12345',
        operationType: 'prompt.mutation',
        targetId: session.id,
        occurredAt,
      });
      new PromptOutcomeRepository(database).create({
        id: operation.id,
        sessionId: session.id,
        occurredAt,
      });
      const lease = safety.acquireLease('heavy_agent', operation.id, occurredAt);

      expect(service(database, 'active').reconcile()).toMatchObject({
        blockers: [expect.objectContaining({ reason: 'associated_process_active' })],
      });
      expect(safety.getLease('heavy_agent')).toEqual(lease);
    });
  });
});

function create(sessions: SessionRepository, id: string) {
  return sessions.create({ id, projectId: `project_${id}`, adapterType: 'fake', occurredAt });
}

function identifiedSession(sessions: SessionRepository, id: string) {
  const created = create(sessions, id);
  const identified = sessions.setProcessIdentity(
    created.id,
    created.version,
    {
      pid: 12_345,
      startTime: occurredAt,
      executablePath: String.raw`F:\Tools\opencode.exe`,
      runtimeNonce: `runtime_${id}_1234567890`,
    },
    occurredAt,
  );
  if (identified === undefined) throw new Error('Expected identified session.');
  return identified;
}

function service(
  database: ReturnType<typeof openDatabase>,
  status: 'active' | 'exited' | 'unverifiable',
): StartupReconciliationService {
  return new StartupReconciliationService(database, {
    now: () => new Date(occurredAt),
    correlationId: () => 'startup-reconciliation',
    inspectProcess: () =>
      status === 'unverifiable' ? { status, reason: 'controlled_inspection_failure' } : { status },
  });
}

function withDatabase(operation: (database: ReturnType<typeof openDatabase>) => void): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation(database);
  } finally {
    database.close();
  }
}
