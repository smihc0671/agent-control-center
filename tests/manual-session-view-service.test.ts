import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import {
  ManualSessionViewService,
  ManualSessionViewError,
} from '../apps/server/src/sessions/manual-session-view-service.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { PromptOutcomeRepository } from '../apps/server/src/sessions/prompt-outcome-repository.js';
import { ApprovalRepository } from '../apps/server/src/approvals/approval-repository.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';

const databasePath = path.resolve('.tmp', 'manual-session-view-service-test.sqlite');
const occurredAt = '2026-09-26T15:00:00.000Z';
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('ManualSessionViewService', () => {
  it('reconciles state and returns bounded message text for a managed session', async () => {
    await withService(async ({ service, reconcile, database }) => {
      const safety = new SafetyRepository(database);
      const journal = new OperationJournal(database);
      let operation = journal.prepare({
        idempotencyKey: 'prompt_key_12345678',
        operationType: 'prompt.mutation',
        targetId: 'session_12345678',
        occurredAt,
      });
      operation = journal.transition(operation.id, operation.version, 'sent', occurredAt);
      journal.transition(operation.id, operation.version, 'confirmed', occurredAt);
      const outcomes = new PromptOutcomeRepository(database);
      outcomes.create({ id: operation.id, sessionId: 'session_12345678', occurredAt });
      outcomes.markAccepted(operation.id, occurredAt);
      outcomes.recordActivity('session_12345678', occurredAt, {
        id: 'assistant_message_1',
        role: 'assistant',
      });
      expect(safety.acquireLease('heavy_agent', operation.id, occurredAt)).toBeDefined();
      const result = await service.get({
        sessionId: 'session_12345678',
        signal: new AbortController().signal,
      });
      expect(result).toMatchObject({
        session: { state: 'waiting', version: 4 },
        messages: [{ id: 'message_1', role: 'assistant', text: 'Ready.' }],
      });
      expect(reconcile).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint,
          directory,
          nativeSessionId: 'native_session_1',
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-medium' },
        }),
      );
      expect(safety.getLease('heavy_agent')).toBeUndefined();
    });
  });

  it('does not release a newer or unresolved heavy-work lease from a waiting snapshot', async () => {
    await withService(async ({ service, database }) => {
      const safety = new SafetyRepository(database);
      const lease = safety.acquireLease('heavy_agent', 'unresolved_prompt_operation', occurredAt);
      expect(lease).toBeDefined();

      await service.get({
        sessionId: 'session_12345678',
        signal: new AbortController().signal,
      });

      expect(safety.getLease('heavy_agent')).toEqual(lease);
    });
  });

  it('reconciles an unknown approval delivery when the native request disappears', async () => {
    await withService(async ({ service, database }) => {
      const approvals = new ApprovalRepository(database);
      const approval = approvals.create({
        sessionId: 'session_12345678',
        nativeId: 'native_permission_unknown',
        action: 'read',
        resources: ['src/file.ts'],
        risk: 'elevated',
        policyEffect: 'ask',
        expiresAt: '2026-09-26T15:05:00.000Z',
        occurredAt,
      });
      approvals.transition({
        id: approval.id,
        expectedVersion: approval.version,
        state: 'pending',
        nativeDelivery: 'unknown',
        occurredAt,
      });
      const journal = new OperationJournal(database);
      let operation = journal.prepare({
        idempotencyKey: 'approval_unknown_key_1234',
        operationType: 'approval.once',
        targetId: approval.id,
        occurredAt,
      });
      operation = journal.transition(operation.id, operation.version, 'sent', occurredAt);
      journal.transition(operation.id, operation.version, 'unknown', occurredAt);

      await service.get({
        sessionId: 'session_12345678',
        signal: new AbortController().signal,
      });

      expect(approvals.getRequired(approval.id)).toMatchObject({
        state: 'expired',
        nativeDelivery: 'unknown',
      });
      expect(journal.getByKey('approval_unknown_key_1234')).toMatchObject({
        state: 'reconciled',
        safeReference: `native_request_absent:${approval.id}`,
      });
    });
  });

  it('retains unknown approval delivery while the native request remains pending', async () => {
    await withService(
      async ({ service, database }) => {
        const approvals = new ApprovalRepository(database);
        const approval = approvals.create({
          sessionId: 'session_12345678',
          nativeId: 'native_permission_unknown',
          action: 'read',
          resources: ['src/file.ts'],
          risk: 'elevated',
          policyEffect: 'ask',
          expiresAt: '2026-09-26T15:05:00.000Z',
          occurredAt,
        });
        const unknown = approvals.transition({
          id: approval.id,
          expectedVersion: approval.version,
          state: 'pending',
          nativeDelivery: 'unknown',
          occurredAt,
        });

        await service.get({
          sessionId: 'session_12345678',
          signal: new AbortController().signal,
        });

        expect(approvals.getRequired(approval.id)).toEqual(unknown);
      },
      { nativeApproval: true },
    );
  });

  it('fails closed when the runtime endpoint is absent', async () => {
    await withService(
      async ({ service, reconcile }) => {
        await expect(
          service.get({
            sessionId: 'session_12345678',
            signal: new AbortController().signal,
          }),
        ).rejects.toBeInstanceOf(ManualSessionViewError);
        expect(reconcile).not.toHaveBeenCalled();
      },
      { endpointAvailable: false },
    );
  });
});

async function withService(
  operation: (input: {
    service: ManualSessionViewService;
    reconcile: ReturnType<typeof vi.fn>;
    database: ReturnType<typeof openDatabase>;
  }) => Promise<void>,
  options: { endpointAvailable?: boolean; nativeApproval?: boolean } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const sessions = new SessionRepository(database);
    let session = sessions.create({
      id: 'session_12345678',
      projectId: 'project_12345678',
      adapterType: 'opencode',
      modelId: 'acc-balanced',
      occurredAt,
    });
    const identified = sessions.setRuntimeIdentity(
      session.id,
      session.version,
      {
        pid: 1234,
        startTime: occurredAt,
        executablePath: String.raw`F:\Tools\opencode.exe`,
        runtimeNonce: 'runtime_1234567890123456',
      },
      'native_session_1',
      occurredAt,
    );
    if (identified === undefined) throw new Error('Session fixture identity update failed.');
    session = identified;
    sessions.updateState(session.id, session.version, 'running', 'normal', occurredAt);
    const reconcile = vi.fn(() =>
      Promise.resolve({
        state: 'waiting' as const,
        nativeStatus: 'idle',
        messages: [{ id: 'message_1', role: 'assistant', text: 'Ready.' }],
        approvals:
          options.nativeApproval === true
            ? [
                {
                  id: 'native_permission_unknown',
                  action: 'read',
                  resources: ['src/file.ts'],
                  metadataPresent: false,
                },
              ]
            : [],
        observedModel: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
      }),
    );
    const service = new ManualSessionViewService(
      database,
      {
        projects: {
          revalidateForOperation: vi.fn(() =>
            Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] }),
          ),
        } as never,
        endpoint: () => (options.endpointAvailable === false ? undefined : endpoint),
        providerId: 'omniroute',
        modelId: 'cx/gpt-5.6-sol-high',
        reconcile,
      },
      { now: () => new Date(occurredAt) },
    );
    await operation({ service, reconcile, database });
  } finally {
    database.close();
  }
}
