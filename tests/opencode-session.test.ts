import { rm } from 'node:fs/promises';
import path from 'node:path';

import {
  createOpenCodeSession,
  OpenCodeSessionCreateError,
  type OpenCodeCompatibilityReport,
} from '@agent-control-center/adapter-opencode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OpenCodeSessionService } from '../apps/server/src/sessions/opencode-session-service.js';

const databasePath = path.resolve('.tmp', 'opencode-session-test.sqlite');
const executablePath = String.raw`F:\Tools\opencode.exe`;
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const model = { providerId: 'omniroute', modelId: 'cx/gpt-5.6' };
const occurredAt = '2026-09-21T04:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('createOpenCodeSession', () => {
  it('uses only authenticated loopback with explicit model and deny-all permissions', async () => {
    const request = vi.fn<(input: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(
        Response.json({
          id: 'native_session_1',
          directory: directory.toLowerCase(),
          model: { providerID: model.providerId, id: model.modelId },
        }),
      ),
    );
    await expect(
      createOpenCodeSession(
        {
          endpoint,
          directory,
          title: 'Managed session',
          model,
          signal: new AbortController().signal,
        },
        request,
      ),
    ).resolves.toMatchObject({ id: 'native_session_1', model });

    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(`http://127.0.0.1:41234/session?directory=${encodeURIComponent(directory)}`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    if (init === undefined) throw new Error('Expected an OpenCode request.');
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request body.');
    expect(JSON.parse(init.body)).toEqual({
      title: 'Managed session',
      model: { providerID: model.providerId, id: model.modelId },
      permission: [{ permission: '*', pattern: '*', action: 'deny' }],
    });
    expect((init.headers as Record<string, string>)['authorization']).toMatch(/^Basic /u);
  });

  it('accepts only explicit validated native permission rules', async () => {
    const request = vi.fn<(input: string, init: RequestInit) => Promise<Response>>((_url, init) => {
      if (typeof init.body !== 'string') throw new Error('Expected request body.');
      expect(JSON.parse(init.body)).toMatchObject({
        permission: [
          { permission: '*', pattern: '*', action: 'deny' },
          { permission: 'read', pattern: 'workspace.source*', action: 'allow' },
        ],
      });
      return Promise.resolve(
        Response.json({
          id: 'native_session_1',
          directory,
          model: { providerID: model.providerId, id: model.modelId },
        }),
      );
    });
    await createOpenCodeSession(
      {
        endpoint,
        directory,
        title: 'Managed session',
        model,
        permissionRules: [
          { permission: '*', pattern: '*', action: 'deny' },
          { permission: 'read', pattern: 'workspace.source*', action: 'allow' },
        ],
        signal: new AbortController().signal,
      },
      request,
    );
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    [{ id: 'native_session_1', directory, model: { providerID: 'ollama', id: 'local' } }],
    [{ id: 'native_session_1', directory, model: { providerID: 'omniroute' } }],
    [
      {
        id: 'native_session_1',
        directory: String.raw`F:\Projects\Other`,
        model: { providerID: model.providerId, id: model.modelId },
      },
    ],
  ])('fails closed with unknown outcome for ambiguous native identity', async (body) => {
    await expect(
      createOpenCodeSession(
        {
          endpoint,
          directory,
          title: 'Managed session',
          model,
          signal: new AbortController().signal,
        },
        () => Promise.resolve(Response.json(body)),
      ),
    ).rejects.toMatchObject({ outcome: 'unknown' });
  });

  it('distinguishes definitive rejection from unknown transport and server outcomes', async () => {
    const input = {
      endpoint,
      directory,
      title: 'Managed session',
      model,
      signal: new AbortController().signal,
    };
    await expect(
      createOpenCodeSession(input, () => Promise.resolve(new Response('', { status: 400 }))),
    ).rejects.toMatchObject({ outcome: 'failed' });
    await expect(
      createOpenCodeSession(input, () => Promise.resolve(new Response('', { status: 500 }))),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    await expect(
      createOpenCodeSession(input, () => Promise.reject(new Error('connection reset'))),
    ).rejects.toMatchObject({ outcome: 'unknown' });
  });
});

describe('OpenCodeSessionService', () => {
  it('fails definitively without native delivery when a grant is revoked during path validation', async () => {
    let authorized = true;
    await withService(
      async ({ service, createNative, journal }) => {
        await expect(
          service.create({
            sessionId: 'session_1',
            projectId: 'project_1',
            idempotencyKey: 'revoked-native-create',
            endpoint,
            signal: new AbortController().signal,
            beforeSend: () => {
              if (!authorized) throw new Error('grant_revoked');
            },
          }),
        ).rejects.toThrow('grant_revoked');
        expect(createNative).not.toHaveBeenCalled();
        expect(journal.getByKey('revoked-native-create')).toMatchObject({ state: 'failed' });
      },
      {
        onProjectValidation: () => {
          authorized = false;
        },
      },
    );
  });
  it('revalidates runtime and project before separately journaled native creation', async () => {
    await withService(async ({ service, projects, detectRuntime, createNative, journal }) => {
      const session = await service.create({
        sessionId: 'session_1',
        projectId: 'project_1',
        idempotencyKey: 'native-create-1',
        endpoint,
        signal: new AbortController().signal,
      });
      expect(session.id).toBe('native_session_1');
      expect(detectRuntime).toHaveBeenCalledWith(executablePath, expect.any(AbortSignal));
      expect(projects.revalidateForOperation).toHaveBeenCalledWith('project_1', true);
      expect(createNative).toHaveBeenCalledWith(
        expect.objectContaining({ directory, endpoint, model }),
      );
      expect(journal.getByKey('native-create-1')).toMatchObject({
        operationType: 'native_session.create',
        state: 'confirmed',
        safeReference: 'native_session_1',
      });
    });
  });

  it('uses a resolved native model override instead of a logical Combo alias', async () => {
    await withService(async ({ service, createNative }) => {
      await service.create({
        sessionId: 'session_1',
        projectId: 'project_1',
        idempotencyKey: 'native-resolved-model',
        endpoint,
        model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        signal: new AbortController().signal,
      });
      expect(createNative).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        }),
      );
      expect(JSON.stringify(createNative.mock.calls)).not.toContain('acc-strong');
    });
  });

  it('reuses an owner-token compatibility validation during later native creation', async () => {
    await withService(async ({ service, detectRuntime, createNative }) => {
      const signal = new AbortController().signal;
      await service.validate('project_1', signal);
      await service.create({
        sessionId: 'session_1',
        projectId: 'project_1',
        idempotencyKey: 'validated-before-runtime-launch',
        endpoint,
        signal,
      });
      expect(detectRuntime).toHaveBeenCalledTimes(1);
      expect(createNative).toHaveBeenCalledTimes(1);
    });
  });

  it('uses exact prevalidated owner-token evidence without a second version process', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const projects = {
        revalidateForOperation: vi.fn(() =>
          Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] }),
        ),
      };
      const detectRuntime = vi.fn(() => Promise.reject(new Error('must not run')));
      const createNative = vi.fn(() =>
        Promise.resolve({ id: 'native_session_1', directory, model }),
      );
      const service = new OpenCodeSessionService(database, projects as never, {
        executablePath,
        providerId: model.providerId,
        modelId: model.modelId,
        detectRuntime,
        createNativeSession: createNative,
        compatibilityEvidence: compatibleRuntime(),
      });
      await service.create({
        sessionId: 'session_1',
        projectId: 'project_1',
        idempotencyKey: 'prevalidated-owner-version',
        endpoint,
        signal: new AbortController().signal,
      });
      expect(detectRuntime).not.toHaveBeenCalled();
      expect(createNative).toHaveBeenCalledOnce();
    } finally {
      database.close();
    }
  });

  it('passes composition-time compiled permissions to native session creation', async () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const projects = {
        revalidateForOperation: vi.fn(() =>
          Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] }),
        ),
      };
      const createNative = vi.fn(() =>
        Promise.resolve({ id: 'native_session_1', directory, model }),
      );
      const rules = [
        { permission: '*', pattern: '*', action: 'deny' as const },
        { permission: 'read', pattern: 'workspace.source*', action: 'allow' as const },
      ];
      const service = new OpenCodeSessionService(database, projects as never, {
        executablePath,
        providerId: model.providerId,
        modelId: model.modelId,
        permissionRules: rules,
        detectRuntime: vi.fn(() => Promise.resolve(compatibleRuntime())),
        createNativeSession: createNative,
      });
      await service.create({
        sessionId: 'session_1',
        projectId: 'project_1',
        idempotencyKey: 'compiled-permissions',
        endpoint,
        signal: new AbortController().signal,
      });
      expect(createNative).toHaveBeenCalledWith(
        expect.objectContaining({ permissionRules: rules }),
      );
    } finally {
      database.close();
    }
  });

  it('does not prepare or send when runtime or project identity is invalid', async () => {
    await withService(
      async ({ service, createNative, journal }) => {
        await expect(
          service.create({
            sessionId: 'session_1',
            projectId: 'project_1',
            idempotencyKey: 'runtime-drift',
            endpoint,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow(/runtime identity/u);
        expect(createNative).not.toHaveBeenCalled();
        expect(journal.getByKey('runtime-drift')).toBeUndefined();
      },
      { compatibility: { ...compatibleRuntime(), version: '1.18.30', compatible: false } },
    );

    await withService(
      async ({ service, createNative, journal }) => {
        await expect(
          service.create({
            sessionId: 'session_1',
            projectId: 'project_1',
            idempotencyKey: 'project-drift',
            endpoint,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow(/project identity changed/u);
        expect(createNative).not.toHaveBeenCalled();
        expect(journal.getByKey('project-drift')).toBeUndefined();
      },
      { projectError: new Error('project identity changed') },
    );
  });

  it('journals unknown delivery and refuses an automatic replay', async () => {
    await withService(
      async ({ service, journal }) => {
        const input = {
          sessionId: 'session_1',
          projectId: 'project_1',
          idempotencyKey: 'native-unknown',
          endpoint,
          signal: new AbortController().signal,
        };
        await expect(service.create(input)).rejects.toThrow(/unknown delivery/u);
        expect(journal.getByKey(input.idempotencyKey)).toMatchObject({ state: 'unknown' });
        await expect(service.create(input)).rejects.toThrow(/cannot be replayed/u);
      },
      {
        createError: new OpenCodeSessionCreateError('unknown delivery', 'unknown'),
      },
    );
  });

  it('does not reuse an idempotency key prepared for another target', async () => {
    await withService(async ({ service, createNative, journal }) => {
      journal.prepare({
        idempotencyKey: 'misbound-key',
        operationType: 'native_session.create',
        targetId: 'session_other',
        occurredAt,
      });
      await expect(
        service.create({
          sessionId: 'session_1',
          projectId: 'project_1',
          idempotencyKey: 'misbound-key',
          endpoint,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/cannot be replayed/u);
      expect(createNative).not.toHaveBeenCalled();
    });
  });

  it('records a definitive native rejection as failed', async () => {
    await withService(
      async ({ service, journal }) => {
        await expect(
          service.create({
            sessionId: 'session_1',
            projectId: 'project_1',
            idempotencyKey: 'native-failed',
            endpoint,
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow(/rejected/u);
        expect(journal.getByKey('native-failed')).toMatchObject({ state: 'failed' });
      },
      { createError: new OpenCodeSessionCreateError('rejected', 'failed') },
    );
  });

  it('rejects local or ambiguous provider configuration at composition time', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      expect(
        () =>
          new OpenCodeSessionService(
            database,
            { revalidateForOperation: vi.fn() },
            { executablePath, providerId: 'ollama', modelId: 'local-model' },
          ),
      ).toThrow(/approved OmniRoute cloud model/u);
    } finally {
      database.close();
    }
  });
});

async function withService(
  operation: (context: {
    service: OpenCodeSessionService;
    projects: { revalidateForOperation: ReturnType<typeof vi.fn> };
    detectRuntime: ReturnType<typeof vi.fn>;
    createNative: ReturnType<typeof vi.fn>;
    journal: OperationJournal;
  }) => Promise<void>,
  options: {
    compatibility?: OpenCodeCompatibilityReport;
    projectError?: Error;
    createError?: Error;
    onProjectValidation?: () => void;
  } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const projects = {
      revalidateForOperation: vi.fn(() => {
        options.onProjectValidation?.();
        return options.projectError === undefined
          ? Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] })
          : Promise.reject(options.projectError);
      }),
    };
    const detectRuntime = vi.fn(() =>
      Promise.resolve(options.compatibility ?? compatibleRuntime()),
    );
    const createNative = vi.fn(() =>
      options.createError === undefined
        ? Promise.resolve({ id: 'native_session_1', directory, model })
        : Promise.reject(options.createError),
    );
    await operation({
      service: new OpenCodeSessionService(database, projects as never, {
        executablePath,
        providerId: model.providerId,
        modelId: model.modelId,
        detectRuntime,
        createNativeSession: createNative,
        now: () => new Date(occurredAt),
      }),
      projects,
      detectRuntime,
      createNative,
      journal: new OperationJournal(database),
    });
  } finally {
    database.close();
  }
}

function compatibleRuntime(): OpenCodeCompatibilityReport {
  return {
    available: true,
    compatible: true,
    executablePath,
    version: '1.18.31',
    capabilities: {
      prompt: { level: 'supported' },
      liveEvents: { level: 'supported' },
      approvals: { level: 'supported' },
      approveAlways: { level: 'unsupported', reason: 'Excluded.' },
      pause: { level: 'unsupported', reason: 'Unavailable.' },
      resume: { level: 'unsupported', reason: 'Unavailable.' },
      modelInfo: { level: 'supported' },
      tokenUsage: { level: 'supported' },
      gracefulAbort: { level: 'supported' },
    },
  };
}
