import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdmissionDecision } from '@agent-control-center/core';

import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import {
  StartSessionError,
  StartSessionService,
} from '../apps/server/src/sessions/start-session-service.js';
import type { PromptMutationService } from '../apps/server/src/sessions/prompt-mutation-service.js';

const databasePath = path.resolve('.tmp', 'start-session-service-test.sqlite');
const occurredAt = '2026-09-21T15:00:00.000Z';
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
let currentTestDatabase: ReturnType<typeof openDatabase> | undefined;
const identity = {
  pid: 1234,
  startTime: occurredAt,
  executablePath: String.raw`F:\Tools\opencode.exe`,
  runtimeNonce: 'runtime_1234567890123456',
};
const runtimeExit = new Promise<never>(() => undefined);

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('StartSessionService', () => {
  it('atomically reserves one live session and confirms manual owner startup', async () => {
    await withService(async ({ service, database, dependencies }) => {
      const result = await service.start(request({ disposable: false }));

      expect(result).toMatchObject({
        replayed: false,
        session: {
          id: 'session_1234567890',
          projectId: 'project_12345678',
          state: 'running',
          modelId: 'acc-strong',
        },
      });
      expect(dependencies.nativeSessions.validate).toHaveBeenCalledBefore(
        dependencies.runtime.start,
      );
      expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          denyAllPermissions: false,
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        }),
      );
      expect(dependencies.events.start).toHaveBeenCalledWith({
        controlSessionId: 'session_1234567890',
        nativeSessionId: 'native_session_1',
        directory: String.raw`F:\Projects\Fixture`,
        endpoint,
        runtimeExit,
      });
      expect(
        new SafetyRepository(database).acquireLease('managed_session', 'other', occurredAt),
      ).toBeUndefined();
      expect(new OperationJournal(database).getByKey('start_key_123456')).toMatchObject({
        operationType: 'session.start',
        state: 'confirmed',
      });
      expect(new AuditRepository(database).listAfter(0, 20)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operation: 'session.start', outcome: 'attempted' }),
          expect.objectContaining({ operation: 'session.start', outcome: 'succeeded' }),
        ]),
      );
    });
  });

  it('returns a confirmed replay without starting another runtime', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.start(request());
      const replay = await service.start(request());
      expect(replay.replayed).toBe(true);
      expect(dependencies.runtime.start).toHaveBeenCalledOnce();
      expect(dependencies.nativeSessions.create).toHaveBeenCalledOnce();
      expect(dependencies.prompts.send).toHaveBeenCalledTimes(2);
      expect(dependencies.prompts.send.mock.calls[0]?.[0].idempotencyKey).toBe(
        dependencies.prompts.send.mock.calls[1]?.[0].idempotencyKey,
      );
    });
  });

  it('rejects an explicit selection with the same start key after freezing another route', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.start(request({ modelChoice: 'strong' }));
      await expect(service.start(request({ modelChoice: 'simple' }))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(dependencies.runtime.start).toHaveBeenCalledOnce();
      expect(dependencies.prompts.send).toHaveBeenCalledOnce();
    });
  });

  it('rejects the same start key when permission semantics change', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.start(request({ disposable: false }));
      await expect(service.start(request({ disposable: true }))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(dependencies.runtime.start).toHaveBeenCalledOnce();
    });
  });

  it('does not submit the first prompt again when the prompt service reports a replay', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.start(request());
      const replay = await service.start(request());
      expect(replay).toMatchObject({
        replayed: true,
        firstPrompt: { promptId: 'prompt_1234567890' },
      });
      expect(dependencies.nativeSessions.create).toHaveBeenCalledOnce();
    });
  });

  it('keeps a started session available when initial prompt delivery fails safely', async () => {
    await withService(async ({ service, database, dependencies }) => {
      dependencies.prompts.send.mockRejectedValueOnce(new Error('prompt rejected'));
      await expect(service.start(request())).rejects.toMatchObject({ code: 'service_unavailable' });
      expect(new SessionRepository(database).get('session_1234567890')).toMatchObject({
        state: 'running',
        modelId: 'acc-strong',
      });
      expect(dependencies.runtime.stop).not.toHaveBeenCalled();
      expect(new OperationJournal(database).getByKey('start_key_123456')).toMatchObject({
        state: 'confirmed',
      });
    });
  });

  it('selects and freezes an explicit manual route before runtime launch', async () => {
    await withService(async ({ service, dependencies }) => {
      const result = await service.start(request({ modelChoice: 'balanced' }));
      expect(result.session.modelId).toBe('acc-balanced');
      expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-medium' },
        }),
      );
      expect(dependencies.runtime.start).toHaveBeenCalledBefore(dependencies.nativeSessions.create);
    });
  });

  it('classifies Auto from the first prompt before runtime launch', async () => {
    await withService(async ({ service, dependencies }) => {
      const result = await service.start(
        request({ firstPrompt: 'Add a unit test for the parser.' }),
      );
      expect(result.session.modelId).toBe('acc-balanced');
      expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-medium' },
        }),
      );
      expect(dependencies.prompts.send).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ['simple', 'acc-simple', 'cx/gpt-5.6-sol-low'],
    ['balanced', 'acc-balanced', 'cx/gpt-5.6-sol-medium'],
    ['strong', 'acc-strong', 'cx/gpt-5.6-sol-high'],
  ] as const)(
    'uses the verified native model for explicit %s',
    async (choice, combo, nativeModel) => {
      await withService(async ({ service, dependencies }) => {
        const result = await service.start(request({ modelChoice: choice }));
        expect(result.session.modelId).toBe(combo);
        expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            model: { providerId: 'omniroute', modelId: nativeModel },
          }),
        );
        expect(nativeModel.startsWith('acc-')).toBe(false);
      });
    },
  );

  it('uses conservative Strong for an unclassified Auto prompt', async () => {
    await withService(async ({ service, dependencies }) => {
      await service.start(request({ firstPrompt: 'Make this better.' }));
      expect(dependencies.nativeSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        }),
      );
    });
  });

  it('rejects an unconfigured Combo before runtime launch', async () => {
    await withService(
      async ({ service, dependencies }) => {
        await expect(service.start(request({ modelChoice: 'simple' }))).rejects.toMatchObject({
          code: 'unsupported_capability',
        });
        expect(dependencies.nativeSessions.validate).not.toHaveBeenCalled();
        expect(dependencies.runtime.start).not.toHaveBeenCalled();
        expect(dependencies.nativeSessions.create).not.toHaveBeenCalled();
      },
      { selectedModelRoute: 'acc-local' },
    );
  });

  it('blocks non-local, unauthorized, locked, resource-denied, and incompatible starts', async () => {
    await withService(async ({ service, dependencies }) => {
      await expect(service.start(request({ localhost: false }))).rejects.toMatchObject({
        code: 'forbidden',
      });
      dependencies.isManuallyAuthorizedProject.mockReturnValueOnce(false);
      await expect(service.start(request())).rejects.toMatchObject({ code: 'forbidden' });
      dependencies.supervisor.executionLocked.mockReturnValueOnce(true);
      await expect(service.start(request())).rejects.toMatchObject({ code: 'conflict' });
      dependencies.resourceAdmission.evaluate.mockReturnValueOnce({
        allowed: false,
        level: 'critical',
        reasons: ['RAM usage is critical.'],
      });
      await expect(service.start(request())).rejects.toMatchObject({
        code: 'resource_unavailable',
      });
      dependencies.nativeSessions.validate.mockRejectedValueOnce(new Error('version drift'));
      await expect(service.start(request())).rejects.toMatchObject({
        code: 'unsupported_capability',
      });
      expect(dependencies.runtime.start).not.toHaveBeenCalled();
    });
  });

  it('rejects invalid explicit selections and first prompts before side effects', async () => {
    await withService(async ({ service, dependencies }) => {
      await expect(service.start(request({ modelChoice: 'local' }))).rejects.toMatchObject({
        code: 'invalid_request',
      });
      await expect(service.start(request({ firstPrompt: ' ' }))).rejects.toMatchObject({
        code: 'invalid_request',
      });
      await expect(service.start(request({ firstPrompt: `bad\0prompt` }))).rejects.toMatchObject({
        code: 'invalid_request',
      });
      expect(dependencies.nativeSessions.validate).not.toHaveBeenCalled();
      expect(dependencies.runtime.start).not.toHaveBeenCalled();
    });
  });

  it('releases the lease after definitive native failure and refuses failed replay', async () => {
    await withService(
      async ({ service, database, dependencies }) => {
        await expect(service.start(request())).rejects.toBeInstanceOf(StartSessionError);
        expect(dependencies.runtime.stop).toHaveBeenCalledWith(
          'runtime_1234567890123456',
          identity,
          5_000,
        );
        expect(new OperationJournal(database).getByKey('start_key_123456')).toMatchObject({
          state: 'failed',
        });
        expect(new SessionRepository(database).get('session_1234567890')).toMatchObject({
          state: 'failed',
        });
        expect(
          new SafetyRepository(database).acquireLease('managed_session', 'other', occurredAt),
        ).toBeDefined();
        await expect(service.start(request())).rejects.toMatchObject({ code: 'conflict' });
      },
      { nativeError: new Error('native rejected') },
    );
  });

  it('retains the lease and attention state when runtime cleanup is unverifiable', async () => {
    await withService(
      async ({ service, database }) => {
        await expect(service.start(request())).rejects.toMatchObject({
          code: 'service_unavailable',
        });
        expect(new OperationJournal(database).getByKey('start_key_123456')).toMatchObject({
          state: 'unknown',
        });
        expect(new SessionRepository(database).get('session_1234567890')).toMatchObject({
          state: 'failed',
          controlStatus: 'attention_required',
        });
        expect(
          new SafetyRepository(database).acquireLease('managed_session', 'other', occurredAt),
        ).toBeUndefined();
      },
      { nativeError: new Error('unknown native outcome'), stopStatus: 'stop_failed' },
    );
  });

  it('preserves outer startup uncertainty when native creation was sent ambiguously', async () => {
    await withService(
      async ({ service, database }) => {
        await expect(service.start(request())).rejects.toMatchObject({
          code: 'service_unavailable',
        });
        expect(new OperationJournal(database).getByKey('start_key_123456_native')).toMatchObject({
          state: 'unknown',
        });
        expect(new OperationJournal(database).getByKey('start_key_123456')).toMatchObject({
          state: 'unknown',
        });
        expect(new SafetyRepository(database).getLease('managed_session')).toBeDefined();
      },
      { nativeError: new Error('native outcome unknown'), nativeJournalState: 'unknown' },
    );
  });

  it('aborts startup when the emergency execution generation changes after launch', async () => {
    await withService(async ({ service, database, dependencies }) => {
      dependencies.supervisor.executionGeneration
        .mockReturnValueOnce(1)
        .mockReturnValueOnce(1)
        .mockReturnValueOnce(2);
      await expect(service.start(request())).rejects.toMatchObject({
        code: 'service_unavailable',
      });
      expect(dependencies.runtime.stop).toHaveBeenCalledWith(
        'runtime_1234567890123456',
        identity,
        5_000,
      );
      expect(dependencies.nativeSessions.create).not.toHaveBeenCalled();
      expect(new SessionRepository(database).get('session_1234567890')).toMatchObject({
        state: 'failed',
      });
    });
  });
});

function request(overrides: Partial<Parameters<StartSessionService['start']>[0]> = {}) {
  return {
    projectId: 'project_12345678',
    idempotencyKey: 'start_key_123456',
    disposable: true,
    modelChoice: 'auto' as const,
    firstPrompt: 'Make this better.',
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
    service: StartSessionService;
    database: ReturnType<typeof openDatabase>;
    dependencies: ReturnType<typeof fakeDependencies>;
  }) => Promise<void>,
  options: {
    nativeError?: Error;
    stopStatus?: 'stopped' | 'stop_failed';
    selectedModelRoute?: 'acc-local';
    nativeJournalState?: 'unknown';
  } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  currentTestDatabase = database;
  try {
    applyMigrations(database);
    const dependencies = fakeDependencies(options);
    const selectModelRoute = options.selectedModelRoute;
    const service = new StartSessionService(
      database,
      {
        ...dependencies,
        ...(selectModelRoute === undefined ? {} : { selectModelRoute: () => selectModelRoute }),
      },
      {
        now: () => new Date(occurredAt),
        sessionId: () => 'session_1234567890',
      },
    );
    await operation({ service, database, dependencies });
  } finally {
    currentTestDatabase = undefined;
    database.close();
  }
}

function fakeDependencies(options: {
  nativeError?: Error;
  stopStatus?: 'stopped' | 'stop_failed';
  nativeJournalState?: 'unknown';
}) {
  return {
    projects: {
      revalidateForOperation: vi.fn(() =>
        Promise.resolve({
          id: 'project_12345678',
          displayName: 'Fixture',
          userPath: String.raw`F:\Projects\Fixture`,
          canonicalRoot: String.raw`F:\Projects\Fixture`,
          allowedRoot: String.raw`F:\Projects\Fixture`,
          rootIdentity: {
            canonicalPath: String.raw`F:\Projects\Fixture`,
            volumeSerial: 1,
            fileId: '1:2',
          },
          enabledAdapters: ['opencode'],
          version: 1,
        }),
      ),
    },
    runtime: {
      start: vi.fn(() =>
        Promise.resolve({
          runtimeId: 'runtime_1234567890123456',
          identity,
          endpoint,
          exit: runtimeExit,
        }),
      ),
      stop: vi.fn(() =>
        Promise.resolve({ status: options.stopStatus ?? 'stopped', forced: true } as const),
      ),
    },
    nativeSessions: {
      validate: vi.fn(() => Promise.resolve()),
      create: vi.fn(() => {
        if (options.nativeJournalState === 'unknown') {
          const database = currentTestDatabase;
          if (database === undefined) throw new Error('Test database unavailable.');
          const journal = new OperationJournal(database);
          let entry = journal.prepare({
            idempotencyKey: 'start_key_123456_native',
            operationType: 'native_session.create',
            targetId: 'session_1234567890',
            occurredAt,
          });
          entry = journal.transition(entry.id, entry.version, 'sent', occurredAt);
          journal.transition(entry.id, entry.version, 'unknown', occurredAt);
        }
        return options.nativeError === undefined
          ? Promise.resolve({
              id: 'native_session_1',
              directory: String.raw`F:\Projects\Fixture`,
              model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6' },
            })
          : Promise.reject(options.nativeError);
      }),
    },
    supervisor: {
      executionLocked: vi.fn(() => false),
      executionGeneration: vi.fn(() => 1),
      identity: vi.fn(() => identity),
    },
    exitMonitor: { monitor: vi.fn(() => new Promise<never>(() => undefined)) },
    events: { start: vi.fn() },
    prompts: (() => {
      let idempotencyKey: string | undefined;
      return {
        send: vi.fn((input: Parameters<PromptMutationService['send']>[0]) => {
          if (typeof input.idempotencyKey !== 'string') throw new Error('invalid test key');
          const replayed = idempotencyKey === input.idempotencyKey;
          idempotencyKey = input.idempotencyKey;
          return Promise.resolve({
            promptId: 'prompt_1234567890',
            sessionId: 'session_1234567890',
            sentAt: occurredAt,
            acceptedAt: occurredAt,
            replayed,
          });
        }),
      };
    })(),
    resourceAdmission: {
      evaluate: vi.fn<() => AdmissionDecision>(() => ({
        allowed: true,
        level: 'normal',
        reasons: [],
      })),
    },
    endpoint: () => endpoint,
    isManuallyAuthorizedProject: vi.fn(() => true),
  };
}
