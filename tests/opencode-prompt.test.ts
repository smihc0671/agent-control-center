import { rm } from 'node:fs/promises';
import path from 'node:path';

import { OpenCodePromptError, sendOpenCodePrompt } from '@agent-control-center/adapter-opencode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OpenCodePromptService } from '../apps/server/src/sessions/opencode-prompt-service.js';

const databasePath = path.resolve('.tmp', 'opencode-prompt-test.sqlite');
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const model = { providerId: 'omniroute', modelId: 'cx/gpt-5.6' };
const sentTime = new Date('2026-09-21T05:00:00.000Z');
const acceptedTime = new Date('2026-09-21T05:00:00.100Z');
const timestamps = [sentTime, acceptedTime];

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('sendOpenCodePrompt', () => {
  it('maps the validated async acknowledgement to transport timestamps', async () => {
    const request = vi.fn<(input: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    let clockIndex = 0;
    const receipt = await sendOpenCodePrompt(
      {
        endpoint,
        directory,
        nativeSessionId: 'native/session 1',
        text: 'Review the current change.',
        model,
        signal: new AbortController().signal,
      },
      request,
      () => timestamps[clockIndex++] ?? acceptedTime,
    );
    expect(receipt).toEqual({
      sentAt: timestamps[0]?.toISOString(),
      acceptedAt: timestamps[1]?.toISOString(),
    });
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(
      `http://127.0.0.1:41234/session/native%2Fsession%201/prompt_async?directory=${encodeURIComponent(directory)}`,
    );
    if (init === undefined || typeof init.body !== 'string') {
      throw new Error('Expected an OpenCode JSON request.');
    }
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(init.body)).toEqual({
      model: { providerID: model.providerId, modelID: model.modelId },
      parts: [{ type: 'text', text: 'Review the current change.' }],
    });
  });

  it('rejects missing, oversized, or local-model prompts before sending', async () => {
    const request = vi.fn();
    const base = {
      endpoint,
      directory,
      nativeSessionId: 'native_session_1',
      text: 'prompt',
      model,
      signal: new AbortController().signal,
    };
    await expect(sendOpenCodePrompt({ ...base, text: '   ' }, request)).rejects.toMatchObject({
      outcome: 'failed',
    });
    await expect(
      sendOpenCodePrompt({ ...base, text: 'x'.repeat(64 * 1024 + 1) }, request),
    ).rejects.toMatchObject({ outcome: 'failed' });
    await expect(
      sendOpenCodePrompt({ ...base, model: { providerId: 'ollama', modelId: 'local' } }, request),
    ).rejects.toMatchObject({ outcome: 'failed' });
    expect(request).not.toHaveBeenCalled();
  });

  it('classifies 4xx as failed and transport, 5xx, or incompatible success as unknown', async () => {
    const input = {
      endpoint,
      directory,
      nativeSessionId: 'native_session_1',
      text: 'prompt',
      model,
      signal: new AbortController().signal,
    };
    await expect(
      sendOpenCodePrompt(input, () => Promise.resolve(new Response('', { status: 400 }))),
    ).rejects.toMatchObject({ outcome: 'failed' });
    for (const response of [new Response('', { status: 500 }), Response.json({ accepted: true })]) {
      await expect(
        sendOpenCodePrompt(input, () => Promise.resolve(response)),
      ).rejects.toMatchObject({ outcome: 'unknown' });
    }
    await expect(
      sendOpenCodePrompt(input, () => Promise.reject(new Error('connection reset'))),
    ).rejects.toMatchObject({ outcome: 'unknown' });
  });
});

describe('OpenCodePromptService', () => {
  it('revalidates the project, journals independently, and confirms a 204 receipt', async () => {
    await withService(async ({ service, projects, sender, journal }) => {
      const receipt = await service.send(promptInput('prompt-1'));
      expect(receipt.acceptedAt).toBe(timestamps[1]?.toISOString());
      expect(projects.revalidateForOperation).toHaveBeenCalledWith('project_1', true);
      expect(sender).toHaveBeenCalledWith(
        expect.objectContaining({ directory, nativeSessionId: 'native_session_1', model }),
      );
      expect(journal.getByKey('prompt-1')).toMatchObject({
        operationType: 'prompt.submit',
        targetId: 'session_1',
        state: 'confirmed',
        safeReference: 'native_session_1',
      });
    });
  });

  it('uses the session-frozen resolved native model for every prompt', async () => {
    await withService(async ({ service, sender }) => {
      await service.send({
        ...promptInput('prompt-resolved-model'),
        model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
      });
      expect(sender).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
        }),
      );
      expect(JSON.stringify(sender.mock.calls)).not.toContain('acc-strong');
    });
  });

  it('records unknown delivery and never blindly replays it', async () => {
    await withService(
      async ({ service, journal }) => {
        const input = promptInput('prompt-unknown');
        await expect(service.send(input)).rejects.toThrow(/unknown/u);
        expect(journal.getByKey(input.idempotencyKey)).toMatchObject({ state: 'unknown' });
        await expect(service.send(input)).rejects.toThrow(/cannot be replayed/u);
      },
      { senderError: new OpenCodePromptError('unknown', 'unknown') },
    );
  });

  it('reconciles one new user message after an ambiguous acknowledgement', async () => {
    const snapshots: ReconciliationFixture[] = [
      { state: 'waiting', nativeStatus: 'idle', messages: [], approvals: [] },
      {
        state: 'running',
        nativeStatus: 'busy',
        messages: [
          {
            id: 'message_user_1',
            role: 'user',
            text: 'Review the current change.',
            sourceAt: sentTime.toISOString(),
          },
        ],
        approvals: [],
      },
    ];
    await withService(
      async ({ service, journal }) => {
        const result = await service.send(promptInput('prompt-reconciled'));
        expect(result.sentAt).toBe(sentTime.toISOString());
        expect(result.acceptedAt).toBe(sentTime.toISOString());
        expect(journal.getByKey('prompt-reconciled')).toMatchObject({
          state: 'reconciled',
          safeReference: 'message_user_1',
        });
      },
      {
        senderError: new OpenCodePromptError('unknown', 'unknown'),
        reconciliationSnapshots: [...snapshots],
      },
    );
  });

  it('keeps delivery unknown when a different user message appears after ambiguity', async () => {
    await withService(
      async ({ service, journal }) => {
        await expect(service.send(promptInput('prompt-unrelated-message'))).rejects.toThrow(
          /unknown/u,
        );
        expect(journal.getByKey('prompt-unrelated-message')).toMatchObject({ state: 'unknown' });
      },
      {
        senderError: new OpenCodePromptError('unknown', 'unknown'),
        reconciliationSnapshots: [
          { state: 'waiting', nativeStatus: 'idle', messages: [], approvals: [] },
          {
            state: 'running',
            nativeStatus: 'busy',
            messages: [{ id: 'message_other', role: 'user', text: 'Different prompt.' }],
            approvals: [],
          },
        ],
      },
    );
  });

  it('records definitive rejection and blocks project drift before journaling', async () => {
    await withService(
      async ({ service, journal }) => {
        await expect(service.send(promptInput('prompt-failed'))).rejects.toThrow(/rejected/u);
        expect(journal.getByKey('prompt-failed')).toMatchObject({ state: 'failed' });
      },
      { senderError: new OpenCodePromptError('rejected', 'failed') },
    );
    await withService(
      async ({ service, sender, journal }) => {
        await expect(service.send(promptInput('prompt-drift'))).rejects.toThrow(
          /identity changed/u,
        );
        expect(sender).not.toHaveBeenCalled();
        expect(journal.getByKey('prompt-drift')).toBeUndefined();
      },
      { projectError: new Error('project identity changed') },
    );
  });
});

function promptInput(idempotencyKey: string) {
  return {
    sessionId: 'session_1',
    projectId: 'project_1',
    nativeSessionId: 'native_session_1',
    idempotencyKey,
    endpoint,
    text: 'Review the current change.',
    signal: new AbortController().signal,
    beforeSend: () => undefined,
  };
}

async function withService(
  operation: (context: {
    service: OpenCodePromptService;
    projects: { revalidateForOperation: ReturnType<typeof vi.fn> };
    sender: ReturnType<typeof vi.fn>;
    journal: OperationJournal;
  }) => Promise<void>,
  options: {
    projectError?: Error;
    senderError?: Error;
    reconciliationSnapshots?: ReconciliationFixture[];
  } = {},
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const projects = {
      revalidateForOperation: vi.fn(() =>
        options.projectError === undefined
          ? Promise.resolve({ canonicalRoot: directory, enabledAdapters: ['opencode'] })
          : Promise.reject(options.projectError),
      ),
    };
    const sender = vi.fn(() =>
      options.senderError === undefined
        ? Promise.resolve({
            sentAt: sentTime.toISOString(),
            acceptedAt: acceptedTime.toISOString(),
          })
        : Promise.reject(options.senderError),
    );
    const reconciliationSnapshots = options.reconciliationSnapshots ?? [
      { state: 'waiting' as const, nativeStatus: 'idle', messages: [], approvals: [] as const },
    ];
    const reconciler = vi.fn(() =>
      Promise.resolve(
        reconciliationSnapshots.shift() ?? {
          state: 'waiting' as const,
          nativeStatus: 'idle',
          messages: [],
          approvals: [] as const,
        },
      ),
    );
    await operation({
      service: new OpenCodePromptService(database, projects as never, {
        providerId: model.providerId,
        modelId: model.modelId,
        sendNativePrompt: sender,
        reconcileNativeSession: reconciler,
        now: () => sentTime,
      }),
      projects,
      sender,
      journal: new OperationJournal(database),
    });
  } finally {
    database.close();
  }
}

interface ReconciliationFixture {
  readonly state: 'waiting' | 'running';
  readonly nativeStatus: string;
  readonly messages: readonly {
    readonly id: string;
    readonly role: string;
    readonly text?: string;
    readonly sourceAt?: string;
  }[];
  readonly approvals: readonly [];
}
