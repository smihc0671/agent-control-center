import { rm } from 'node:fs/promises';
import path from 'node:path';

import { abortOpenCodeSession } from '@agent-control-center/adapter-opencode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OpenCodeStopService } from '../apps/server/src/sessions/opencode-stop-service.js';
import type { ProcessSupervisor } from '../apps/server/src/sessions/process-supervisor.js';

const databasePath = path.resolve('.tmp', 'opencode-stop-test.sqlite');
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const occurredAt = '2026-09-21T07:00:00.000Z';
const identity = {
  pid: 1234,
  startTime: occurredAt,
  executablePath: String.raw`F:\Tools\opencode.exe`,
  runtimeNonce: 'runtime_1',
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('abortOpenCodeSession', () => {
  it('uses the fixed authenticated loopback endpoint and requires true acknowledgement', async () => {
    const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(Response.json(true)),
    );
    await abortOpenCodeSession(
      {
        endpoint,
        directory,
        nativeSessionId: 'native/session 1',
        signal: new AbortController().signal,
      },
      request,
    );
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(
      `http://127.0.0.1:41234/session/native%2Fsession%201/abort?directory=${encodeURIComponent(directory)}`,
    );
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    await expect(
      abortOpenCodeSession(
        {
          endpoint,
          directory,
          nativeSessionId: 'native_session_1',
          signal: new AbortController().signal,
        },
        () => Promise.resolve(Response.json(false)),
      ),
    ).rejects.toThrow(/ambiguous/u);
  });
});

describe('OpenCodeStopService', () => {
  it('journals abort and confirms only supervisor-observed stopped outcome', async () => {
    await withService(async ({ service, supervisor, abortNative, journal }) => {
      await expect(service.stop(stopInput('abort-confirmed'))).resolves.toEqual({
        status: 'stopped',
        forced: true,
      });
      expect(supervisor.stop).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: 'runtime_1',
          expectedIdentity: identity,
          mode: 'graceful',
          gracefulTimeoutMilliseconds: 100,
          forceTimeoutMilliseconds: 500,
        }),
      );
      const stopCall = supervisor.stop.mock.calls[0]?.[0];
      if (stopCall?.gracefulAbort === undefined) throw new Error('Expected native abort callback.');
      await stopCall.gracefulAbort(new AbortController().signal);
      expect(abortNative).toHaveBeenCalledWith(
        expect.objectContaining({ directory, nativeSessionId: 'native_session_1' }),
      );
      expect(journal.getByKey('abort-confirmed')).toMatchObject({
        state: 'confirmed',
        safeReference: 'runtime_1',
      });
    });
  });

  it('records unknown when tree exit is not proven and refuses replay', async () => {
    await withService(async ({ service, journal }) => {
      const input = stopInput('abort-unknown');
      await expect(service.stop(input)).resolves.toEqual({
        status: 'stop_failed',
        forced: true,
      });
      expect(journal.getByKey(input.idempotencyKey)).toMatchObject({ state: 'unknown' });
      await expect(service.stop(input)).rejects.toThrow(/cannot be replayed/u);
    }, 'stop_failed');
  });

  it('blocks project identity failure before journal or process control', async () => {
    await withService(
      async ({ service, supervisor, journal }) => {
        await expect(service.stop(stopInput('abort-drift'))).rejects.toThrow(/identity changed/u);
        expect(supervisor.stop).not.toHaveBeenCalled();
        expect(journal.getByKey('abort-drift')).toBeUndefined();
      },
      'stopped',
      new Error('identity changed'),
    );
  });
});

function stopInput(idempotencyKey: string) {
  return {
    sessionId: 'session_1',
    projectId: 'project_1',
    nativeSessionId: 'native_session_1',
    runtimeId: 'runtime_1',
    expectedIdentity: identity,
    idempotencyKey,
    endpoint,
    gracefulTimeoutMilliseconds: 100,
    forceTimeoutMilliseconds: 500,
  };
}

async function withService(
  operation: (context: {
    service: OpenCodeStopService;
    supervisor: {
      stop: ReturnType<
        typeof vi.fn<
          (input: Parameters<ProcessSupervisor['stop']>[0]) => Promise<{
            status: 'stopped' | 'stop_failed';
            forced: boolean;
          }>
        >
      >;
    };
    abortNative: ReturnType<typeof vi.fn>;
    journal: OperationJournal;
  }) => Promise<void>,
  status: 'stopped' | 'stop_failed' = 'stopped',
  projectError?: Error,
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const projects = {
      revalidateForOperation: vi.fn(() =>
        projectError === undefined
          ? Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] })
          : Promise.reject(projectError),
      ),
    };
    const supervisor = {
      stop: vi.fn<
        (input: Parameters<ProcessSupervisor['stop']>[0]) => Promise<{
          status: 'stopped' | 'stop_failed';
          forced: boolean;
        }>
      >(() => Promise.resolve({ status, forced: true })),
    };
    const abortNative = vi.fn(() => Promise.resolve());
    await operation({
      service: new OpenCodeStopService(database, projects as never, supervisor, {
        abortNative,
        now: () => new Date(occurredAt),
      }),
      supervisor,
      abortNative,
      journal: new OperationJournal(database),
    });
  } finally {
    database.close();
  }
}
