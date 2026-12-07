import { rm } from 'node:fs/promises';
import path from 'node:path';

import { mapOpenCodeEvent, sendOpenCodePrompt } from '@agent-control-center/adapter-opencode';
import type { AdmissionDecision } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { OpenCodeEventService } from '../apps/server/src/events/opencode-event-service.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { ManualSessionViewService } from '../apps/server/src/sessions/manual-session-view-service.js';
import { OpenCodePromptService } from '../apps/server/src/sessions/opencode-prompt-service.js';
import { PromptMutationService } from '../apps/server/src/sessions/prompt-mutation-service.js';
import { PromptOutcomeRepository } from '../apps/server/src/sessions/prompt-outcome-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';

const databasePath = path.resolve('.tmp', 'prompt-outcome-regression-test.sqlite');
const occurredAt = '2026-09-27T12:00:00.000Z';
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

describe('manual prompt outcome regression', () => {
  it('keeps 204 -> user -> busy -> session.error -> idle failed and visible after refresh', async () => {
    await withFixture(async ({ sendPrompt, ingest, view, database, published, nativeRequest }) => {
      const receipt = await sendPrompt('prompt_key_failure_1234');
      expect(receipt.promptId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(nativeRequest).toHaveBeenCalledOnce();

      ingest(userMessage());
      ingest(status('busy'));
      ingest(
        mapOpenCodeEvent({
          type: 'session.error',
          properties: {
            sessionID: 'native_session_1',
            error: {
              message: 'Bearer seeded-native-error-token',
              credentials: 'seeded-native-credential',
            },
          },
        }),
      );
      ingest(
        mapOpenCodeEvent({
          type: 'session.error',
          properties: {
            sessionID: 'native_session_1',
            error: { message: 'second seeded-native-error-token' },
          },
        }),
      );
      ingest(status('idle'));

      const first = await view();
      expect(first).toMatchObject({
        session: { state: 'waiting' },
        latestPrompt: {
          id: receipt.promptId,
          state: 'failed',
          errorCode: 'native_session_error',
        },
      });
      const refreshed = await view();
      expect(refreshed.latestPrompt).toEqual(first.latestPrompt);

      const persisted = JSON.stringify(database.all('SELECT * FROM prompt_outcomes'));
      const streamed = JSON.stringify(published);
      expect(JSON.parse(persisted)).toMatchObject([
        {
          id: receipt.promptId,
          session_id: 'session_12345678',
          state: 'failed',
          error_code: 'native_session_error',
          native_user_message_id: 'user_message_1',
        },
      ]);
      expect(`${persisted}${streamed}`).not.toMatch(
        /seeded-native-error-token|seeded-native-credential/u,
      );
      expect(streamed).toContain('native_session_error');
      expect(streamed).toContain(receipt.promptId);
    });
  });

  it('keeps 204 -> assistant response -> idle successful and returns the session to waiting', async () => {
    await withFixture(async ({ sendPrompt, ingest, view }) => {
      const receipt = await sendPrompt('prompt_key_success_1234');
      ingest(userMessage());
      ingest(status('busy'));
      ingest(
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: {
              id: 'assistant_message_1',
              sessionID: 'native_session_1',
              role: 'assistant',
            },
          },
        }),
      );
      ingest(status('idle'));

      expect(await view()).toMatchObject({
        session: { state: 'waiting' },
        latestPrompt: { id: receipt.promptId, state: 'completed' },
      });
    });
  });
});

async function withFixture(
  operation: (fixture: {
    readonly sendPrompt: (idempotencyKey: string) => ReturnType<PromptMutationService['send']>;
    readonly ingest: (event: ReturnType<typeof mapOpenCodeEvent>) => void;
    readonly view: () => ReturnType<ManualSessionViewService['get']>;
    readonly database: ReturnType<typeof openDatabase>;
    readonly published: unknown[];
    readonly nativeRequest: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    createRunningSession(database);
    let milliseconds = Date.parse(occurredAt);
    const now = () => new Date(milliseconds++);
    const projects = {
      revalidateForOperation: vi.fn(() =>
        Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] }),
      ),
    };
    const nativeRequest = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const nativePrompt = new OpenCodePromptService(database, projects as never, {
      providerId: 'omniroute',
      modelId: 'cx/gpt-5.6-sol-high',
      sendNativePrompt: (input) => sendOpenCodePrompt(input, nativeRequest, now),
      reconcileNativeSession: vi.fn(() =>
        Promise.resolve({
          state: 'waiting' as const,
          nativeStatus: 'idle',
          messages: [],
          approvals: [],
        }),
      ),
      now,
    });
    const prompts = new PromptMutationService(
      database,
      {
        prompts: nativePrompt,
        endpoint: () => endpoint,
        isManuallyAuthorizedProject: () => true,
        resourceAdmission: {
          evaluate: (): AdmissionDecision => ({ allowed: true, level: 'normal', reasons: [] }),
        },
        supervisor: { executionLocked: () => false, executionGeneration: () => 1 },
      },
      { now },
    );
    const published: unknown[] = [];
    const events = new EventRepository(database, (event) => published.push(event));
    const nativeEvents = new OpenCodeEventService(
      events,
      now,
      new PromptOutcomeRepository(database),
    );
    const manualView = new ManualSessionViewService(
      database,
      {
        projects: projects as never,
        endpoint: () => endpoint,
        providerId: 'omniroute',
        modelId: 'cx/gpt-5.6-sol-high',
        reconcile: vi.fn(() =>
          Promise.resolve({
            state: 'waiting' as const,
            nativeStatus: 'idle',
            messages: [],
            approvals: [],
          }),
        ),
        events,
      },
      { now },
    );

    await operation({
      sendPrompt: (idempotencyKey) =>
        prompts.send({
          sessionId: 'session_12345678',
          projectId: 'project_12345678',
          text: 'Review the focused change.',
          idempotencyKey,
          disposable: false,
          authSessionId: 'auth_session_1234',
          correlationId: 'correlation_1234',
          localhost: true,
          authorize: () => true,
          signal: new AbortController().signal,
        }),
      ingest: (event) => {
        nativeEvents.ingest('session_12345678', 'native_session_1', event);
      },
      view: () =>
        manualView.get({
          sessionId: 'session_12345678',
          signal: new AbortController().signal,
        }),
      database,
      published,
      nativeRequest,
    });
  } finally {
    database.close();
  }
}

function createRunningSession(database: ReturnType<typeof openDatabase>): void {
  const sessions = new SessionRepository(database);
  const created = sessions.create({
    id: 'session_12345678',
    projectId: 'project_12345678',
    adapterType: 'opencode',
    modelId: 'acc-strong',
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
  if (identified === undefined) throw new Error('Session fixture setup failed.');
  sessions.updateState(identified.id, identified.version, 'running', 'normal', occurredAt);
}

function userMessage() {
  return mapOpenCodeEvent({
    type: 'message.updated',
    properties: {
      info: { id: 'user_message_1', sessionID: 'native_session_1', role: 'user' },
    },
  });
}

function status(type: 'busy' | 'idle') {
  return mapOpenCodeEvent({
    type: 'session.status',
    properties: { sessionID: 'native_session_1', status: { type } },
  });
}
