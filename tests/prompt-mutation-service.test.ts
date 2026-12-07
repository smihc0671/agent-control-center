import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { AdmissionDecision } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import {
  PromptMutationError,
  PromptMutationService,
} from '../apps/server/src/sessions/prompt-mutation-service.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';

const databasePath = path.resolve('.tmp', 'prompt-mutation-service-test.sqlite');
const occurredAt = '2026-09-21T16:00:00.000Z';
const receipt = {
  sentAt: '2026-09-21T16:00:00.010Z',
  acceptedAt: '2026-09-21T16:00:00.020Z',
};

afterEach(async () => {
  await removeDatabase();
});

async function removeDatabase(): Promise<void> {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
}

describe('PromptMutationService', () => {
  it('validates state, acquires heavy work, audits without prompt text, and sends once', async () => {
    await withService(async ({ service, database, dependencies }) => {
      const result = await service.send(request());
      expect(result).toMatchObject({
        sessionId: 'session_12345678',
        ...receipt,
        replayed: false,
      });
      expect(result.promptId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(dependencies.prompts.send).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session_12345678',
          projectId: 'project_12345678',
          nativeSessionId: 'native_session_1',
          text: 'Review this change.',
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        }),
      );
      expect(
        new SafetyRepository(database).acquireLease('heavy_agent', 'other', occurredAt),
      ).toBeUndefined();
      expect(new OperationJournal(database).getByKey('prompt_key_123456')).toMatchObject({
        operationType: 'prompt.mutation',
        state: 'confirmed',
      });
      const promptOperation = new OperationJournal(database).getByKey('prompt_key_123456');
      expect(new SafetyRepository(database).getLease('heavy_agent')?.ownerId).toBe(
        promptOperation?.id,
      );
      const audit = new AuditRepository(database).listAfter(0, 20);
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operation: 'prompt.send', outcome: 'attempted' }),
          expect.objectContaining({ operation: 'prompt.send', outcome: 'accepted' }),
        ]),
      );
      expect(JSON.stringify(audit)).not.toContain('Review this change');
    });
  });

  it('returns a confirmed replay without a second native submission', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.send(request());
      await expect(service.send(request())).resolves.toMatchObject({ replayed: true, ...receipt });
      await expect(service.send(request({ text: 'A different prompt.' }))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(dependencies.prompts.send).toHaveBeenCalledOnce();
    });
  });

  it('rejects a legacy or unknown Combo before native prompt submission', async () => {
    await withService(
      async ({ service, dependencies }) => {
        await expect(service.send(request())).rejects.toMatchObject({ code: 'conflict' });
        expect(dependencies.prompts.send).not.toHaveBeenCalled();
      },
      { sessionModelId: 'legacy-model' },
    );
  });

  it('rechecks authorization, session state, resources, and emergency generation before delivery', async () => {
    await withService(async ({ service, dependencies, database }) => {
      dependencies.prompts.send.mockImplementationOnce((input) => {
        database.run("UPDATE managed_sessions SET state = 'stopped' WHERE id = 'session_12345678'");
        input.beforeSend();
        return Promise.resolve(receipt);
      });
      await expect(service.send(request())).rejects.toMatchObject({ code: 'service_unavailable' });
      expect(new OperationJournal(database).getByKey('prompt_key_123456')).toMatchObject({
        state: 'failed',
      });
    });

    await removeDatabase();
    await withService(async ({ service, dependencies }) => {
      dependencies.prompts.send.mockImplementationOnce((input) => {
        dependencies.supervisor.executionGeneration.mockReturnValue(2);
        input.beforeSend();
        return Promise.resolve(receipt);
      });
      await expect(service.send(request())).rejects.toMatchObject({ code: 'service_unavailable' });
    });

    await removeDatabase();
    await withService(async ({ service, dependencies }) => {
      dependencies.prompts.send.mockImplementationOnce((input) => {
        dependencies.resourceAdmission.evaluate.mockReturnValue({
          allowed: false,
          level: 'critical',
          reasons: ['RAM'],
        });
        input.beforeSend();
        return Promise.resolve(receipt);
      });
      await expect(service.send(request())).rejects.toMatchObject({ code: 'service_unavailable' });
    });
  });

  it('rejects invalid scope, state, authorization, and critical resources before sending', async () => {
    await withService(async ({ service, dependencies, database }) => {
      await expect(service.send(request({ text: ' '.repeat(5) }))).rejects.toMatchObject({
        code: 'invalid_request',
      });
      await expect(service.send(request({ localhost: false }))).rejects.toMatchObject({
        code: 'forbidden',
      });
      dependencies.isDisposableProject.mockReturnValueOnce(false);
      await expect(service.send(request())).rejects.toMatchObject({ code: 'forbidden' });
      dependencies.resourceAdmission.evaluate.mockReturnValueOnce({
        allowed: false,
        level: 'critical',
        reasons: ['RAM'],
      });
      await expect(service.send(request())).rejects.toMatchObject({ code: 'resource_unavailable' });
      database.run("UPDATE managed_sessions SET state = 'stopped' WHERE id = 'session_12345678'");
      await expect(service.send(request())).rejects.toMatchObject({ code: 'conflict' });
      expect(dependencies.prompts.send).not.toHaveBeenCalled();
    });
  });

  it('releases heavy work after definitive rejection but retains it for unknown outcome', async () => {
    await withService(
      async ({ service, database }) => {
        await expect(service.send(request())).rejects.toBeInstanceOf(PromptMutationError);
        expect(new OperationJournal(database).getByKey('prompt_key_123456')).toMatchObject({
          state: 'failed',
        });
        expect(
          new SafetyRepository(database).acquireLease('heavy_agent', 'other', occurredAt),
        ).toBeDefined();
      },
      { nativeState: 'failed' },
    );
    await removeDatabase();
    await withService(
      async ({ service, database }) => {
        await expect(service.send(request())).rejects.toMatchObject({
          code: 'service_unavailable',
        });
        expect(new OperationJournal(database).getByKey('prompt_key_123456')).toMatchObject({
          state: 'unknown',
        });
        expect(
          new SafetyRepository(database).acquireLease('heavy_agent', 'other', occurredAt),
        ).toBeUndefined();
        await expect(service.send(request())).rejects.toMatchObject({ code: 'conflict' });
      },
      { nativeState: 'unknown' },
    );
  });
});

function request(overrides: Partial<Parameters<PromptMutationService['send']>[0]> = {}) {
  return {
    sessionId: 'session_12345678',
    projectId: 'project_12345678',
    text: 'Review this change.',
    idempotencyKey: 'prompt_key_123456',
    disposable: true,
    authSessionId: 'auth_session_1234',
    correlationId: 'correlation_1234',
    localhost: true,
    authorize: () => true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function withService(
  operation: (context: {
    service: PromptMutationService;
    database: ReturnType<typeof openDatabase>;
    dependencies: ReturnType<typeof dependencies>;
  }) => Promise<void>,
  options: { nativeState?: 'failed' | 'unknown'; sessionModelId?: string } = {},
) {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const sessions = new SessionRepository(database);
    const created = sessions.create({
      id: 'session_12345678',
      projectId: 'project_12345678',
      adapterType: 'opencode',
      modelId: options.sessionModelId ?? 'acc-strong',
      occurredAt,
    });
    const identified = sessions.setRuntimeIdentity(
      created.id,
      created.version,
      {
        pid: 1234,
        startTime: occurredAt,
        executablePath: String.raw`F:\Tools\opencode.exe`,
        runtimeNonce: 'runtime_1234567890123456',
      },
      'native_session_1',
      occurredAt,
    );
    if (identified === undefined) throw new Error('fixture setup failed');
    sessions.updateState(identified.id, identified.version, 'running', 'normal', occurredAt);
    const deps = dependencies(database, options);
    await operation({
      service: new PromptMutationService(database, deps, { now: () => new Date(occurredAt) }),
      database,
      dependencies: deps,
    });
  } finally {
    database.close();
  }
}

function dependencies(
  database: ReturnType<typeof openDatabase>,
  options: { nativeState?: 'failed' | 'unknown'; sessionModelId?: string },
) {
  return {
    prompts: {
      send: vi.fn((input: { idempotencyKey: string; beforeSend: () => void }) => {
        if (options.nativeState === undefined) return Promise.resolve(receipt);
        let entry = new OperationJournal(database).prepare({
          idempotencyKey: input.idempotencyKey,
          operationType: 'prompt.submit',
          targetId: 'session_12345678',
          occurredAt,
        });
        entry = new OperationJournal(database).transition(
          entry.id,
          entry.version,
          'sent',
          occurredAt,
        );
        new OperationJournal(database).transition(
          entry.id,
          entry.version,
          options.nativeState,
          occurredAt,
        );
        return Promise.reject(new Error(options.nativeState));
      }),
    },
    endpoint: vi.fn(() => ({
      port: 41_234,
      username: 'user_1234567890123456',
      password: 'password_1234567890123456',
    })),
    isDisposableProject: vi.fn(() => true),
    resourceAdmission: {
      evaluate: vi.fn<() => AdmissionDecision>(() => ({
        allowed: true,
        level: 'normal',
        reasons: [],
      })),
    },
    supervisor: {
      executionLocked: vi.fn(() => false),
      executionGeneration: vi.fn(() => 1),
    },
  };
}
