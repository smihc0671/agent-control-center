import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { mapOpenCodeEvent, parseOpenCodeEventStream } from '@agent-control-center/adapter-opencode';

import { OpenCodeEventService } from '../apps/server/src/events/opencode-event-service.js';
import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { PromptOutcomeRepository } from '../apps/server/src/sessions/prompt-outcome-repository.js';

const databasePath = path.resolve('.tmp', 'opencode-events-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('OpenCode event mapping', () => {
  it.each([
    ['busy', 'running'],
    ['retry', 'running'],
    ['idle', 'waiting'],
  ])('maps native session status %s to %s', (nativeStatus, state) => {
    expect(
      mapOpenCodeEvent({
        type: 'session.status',
        properties: { sessionID: 'native_session_1', status: { type: nativeStatus } },
      }),
    ).toMatchObject({
      type: 'session.status',
      sessionId: 'native_session_1',
      state,
      known: true,
    });
  });

  it('maps error and structured permission events without retaining native metadata', () => {
    expect(
      mapOpenCodeEvent({
        type: 'session.error',
        properties: { sessionID: 'native_session_1', error: { message: 'secret detail' } },
      }),
    ).toMatchObject({
      state: 'failed',
      level: 'error',
      payload: { reason: 'native_session_error' },
    });
    const approval = mapOpenCodeEvent({
      type: 'permission.asked',
      properties: {
        id: 'permission_1',
        sessionID: 'native_session_1',
        permission: 'read',
        patterns: ['fixture.txt'],
        metadata: { prompt: 'sensitive native metadata' },
      },
    });
    expect(approval).toMatchObject({
      type: 'approval.pending',
      state: 'waiting_for_approval',
      sensitivity: 'sensitive',
      payload: {
        nativeId: 'permission_1',
        action: 'read',
        resources: ['fixture.txt'],
        metadataPresent: true,
      },
    });
    expect(JSON.stringify(approval)).not.toContain('sensitive native metadata');
  });

  it('maps message identity and source time without message content', () => {
    const event = mapOpenCodeEvent({
      type: 'message.updated',
      properties: {
        info: {
          id: 'message_1',
          sessionID: 'native_session_1',
          role: 'assistant',
          time: { created: 1_758_427_200_000 },
          content: 'sensitive content',
        },
      },
    });
    expect(event).toMatchObject({
      type: 'message.updated',
      sourceAt: '2025-09-21T04:00:00.000Z',
      payload: { messageId: 'message_1', role: 'assistant' },
    });
    expect(JSON.stringify(event)).not.toContain('sensitive content');
  });

  it('maps only bounded visible assistant text parts with exact native identity', () => {
    expect(
      mapOpenCodeEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'part_1',
            sessionID: 'native_session_1',
            messageID: 'message_1',
            type: 'text',
            text: 'Visible answer',
          },
        },
      }),
    ).toMatchObject({
      type: 'message.text.updated',
      sessionId: 'native_session_1',
      sensitivity: 'sensitive',
      payload: {
        messageId: 'message_1',
        partId: 'part_1',
        text: 'Visible answer',
      },
      known: true,
    });
  });

  it('does not expose reasoning, malformed text identities, or non-text parts', () => {
    for (const event of [
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'part_1',
            sessionID: 'native_session_1',
            messageID: 'message_1',
            type: 'reasoning',
            text: 'hidden reasoning',
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: { part: { type: 'text', text: 'missing identity' } },
      },
    ]) {
      const mapped = mapOpenCodeEvent(event);
      expect(mapped).toMatchObject({ type: 'opencode.unknown', known: false });
      expect(JSON.stringify(mapped)).not.toContain('hidden reasoning');
    }
  });

  it.each([
    ['running', 'tool.started', 'running', undefined],
    ['completed', 'tool.completed', 'completed', 4250],
    ['error', 'tool.completed', 'failed', 4250],
  ])(
    'maps explicit structured tool state %s without retaining arguments',
    (nativeStatus, type, status, durationMs) => {
      const event = mapOpenCodeEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'tool',
            sessionID: 'native_session_1',
            callID: 'tool_call_1',
            tool: 'test',
            state: {
              status: nativeStatus,
              input: { command: 'sensitive command' },
              output: 'sensitive output',
              time: {
                start: 1_000,
                end: nativeStatus === 'completed' || nativeStatus === 'error' ? 5_250 : undefined,
              },
            },
          },
        },
      });
      expect(event).toMatchObject({
        type,
        sessionId: 'native_session_1',
        level: nativeStatus === 'error' ? 'error' : 'info',
        sourceAt:
          nativeStatus === 'running' ? '1970-01-01T00:00:01.000Z' : '1970-01-01T00:00:05.250Z',
        payload: {
          toolName: 'test',
          status,
          source: 'opencode_structured_tool',
          confidence: 'structured',
          startedAt: '1970-01-01T00:00:01.000Z',
          ...(nativeStatus === 'running' ? {} : { completedAt: '1970-01-01T00:00:05.250Z' }),
          ...(durationMs === undefined ? {} : { durationMs }),
        },
        known: true,
      });
      expect(JSON.stringify(event)).not.toMatch(/sensitive command|sensitive output/u);
    },
  );

  it('rejects pending, unsafe-name, and malformed tool activity', () => {
    for (const part of [
      {
        type: 'tool',
        sessionID: 'native_session_1',
        callID: 'tool_call_1',
        tool: 'bash',
        state: { status: 'pending', input: { command: 'npm test' } },
      },
      {
        type: 'tool',
        sessionID: 'native_session_1',
        callID: 'tool_call_1',
        tool: 'unsafe tool name',
        state: { status: 'running' },
      },
      { type: 'tool', tool: 'read', state: { status: 'completed' } },
      { type: 'text', text: 'tests passed' },
    ]) {
      expect(
        mapOpenCodeEvent({ type: 'message.part.updated', properties: { part } }),
      ).toMatchObject({
        type: 'opencode.unknown',
        known: false,
      });
    }
  });

  it('tolerates unknown event types but rejects malformed known lifecycle events', () => {
    expect(
      mapOpenCodeEvent({ type: 'future.event', properties: { arbitrary: 'ignored' } }),
    ).toEqual({
      nativeType: 'future.event',
      type: 'opencode.unknown',
      level: 'debug',
      sensitivity: 'operational',
      retentionClass: 'activity',
      payload: { nativeType: 'future.event' },
      known: false,
    });
    expect(() =>
      mapOpenCodeEvent({ type: 'session.status', properties: { sessionID: 'session_1' } }),
    ).toThrow(/Malformed/u);
    expect(() =>
      mapOpenCodeEvent({
        type: 'session.status',
        properties: { sessionID: 'session_1', status: { type: 'future-state' } },
      }),
    ).toThrow(/unknown lifecycle/u);
  });
});

describe('parseOpenCodeEventStream', () => {
  it('parses chunked CRLF and LF SSE frames, comments, and multiline data', async () => {
    const stream = chunks([
      ': heartbeat\r\n\r\ndata: {"type":"session.idle",\n',
      'data: "properties":{"sessionID":"native_session_1"}}\n\n',
      'data: {"type":"future.event","properties":{}}\n\n',
    ]);
    const events = [];
    for await (const event of parseOpenCodeEventStream(stream, new AbortController().signal)) {
      events.push(event);
    }
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ state: 'waiting', known: true });
    expect(events[1]).toMatchObject({ nativeType: 'future.event', known: false });
  });

  it('rejects invalid JSON, incomplete frames, and oversized frames', async () => {
    await expect(collect(chunks(['data: not-json\n\n']))).rejects.toThrow(/invalid JSON/u);
    await expect(collect(chunks(['data: {"type":"future.event"}']))).rejects.toThrow(/incomplete/u);
    await expect(collect(chunks([`data: ${'x'.repeat(65 * 1024)}\n\n`]))).rejects.toThrow(
      /frame exceeds/u,
    );
  });
});

describe('OpenCodeEventService', () => {
  it('persists mapped events with ingestion and untrusted source-time provenance', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(
        repository,
        () => new Date('2026-09-21T06:00:00.000Z'),
      );
      const stored = service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: {
              id: 'message_1',
              sessionID: 'native_session_1',
              role: 'assistant',
              time: { created: 1_758_427_200_000 },
            },
          },
        }),
      );
      expect(stored).toMatchObject({
        sessionId: 'control_session_1',
        sourceTimeProvenance: 'untrusted',
        ingestedAt: '2026-09-21T06:00:00.000Z',
        sensitivity: 'sensitive',
      });
    } finally {
      database.close();
    }
  });

  it('drops events carrying another native session identity', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(repository);
      expect(
        service.ingest(
          'control_session_1',
          'native_session_1',
          mapOpenCodeEvent({
            type: 'session.idle',
            properties: { sessionID: 'native_session_other' },
          }),
        ),
      ).toBeUndefined();
      expect(repository.listAfter(0, 10)).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('binds a generic native error event to only the active prompt', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      database.run(
        `INSERT INTO operation_journal (
          id, idempotency_key, operation_type, target_id, state, created_at, updated_at
        ) VALUES (?, ?, 'prompt.mutation', ?, 'confirmed', ?, ?)`,
        'prompt_1234567890123456',
        'prompt_key_123456789',
        'control_session_1',
        '2026-09-21T06:00:00.000Z',
        '2026-09-21T06:00:00.000Z',
      );
      const outcomes = new PromptOutcomeRepository(database);
      outcomes.create({
        id: 'prompt_1234567890123456',
        sessionId: 'control_session_1',
        occurredAt: '2026-09-21T06:00:00.000Z',
      });
      outcomes.markAccepted('prompt_1234567890123456', '2026-09-21T06:00:00.001Z');
      outcomes.recordActivity('control_session_1', '2026-09-21T06:00:00.002Z', {
        id: 'user_message_1',
        role: 'user',
      });
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(repository, () => new Date(), outcomes);
      expect(
        service.ingest(
          'control_session_1',
          'native_session_1',
          mapOpenCodeEvent({
            type: 'session.error',
            properties: { sessionID: 'native_session_other', error: { message: 'other session' } },
          }),
        ),
      ).toBeUndefined();
      expect(outcomes.get('prompt_1234567890123456')).toMatchObject({ state: 'running' });
      const stored = service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'session.error',
          properties: {
            sessionID: 'native_session_1',
            error: { message: 'Bearer seeded-event-error-token' },
          },
        }),
      );

      expect(stored?.payload).toEqual({
        reason: 'native_session_error',
        state: 'failed',
        promptId: 'prompt_1234567890123456',
      });
      expect(JSON.stringify(repository.listAfter(0, 10))).not.toContain('seeded-event-error-token');
    } finally {
      database.close();
    }
  });

  it('keeps cumulative text updates and drops final/reconnect duplicates', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(repository);
      service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: {
              id: 'message_1',
              sessionID: 'native_session_1',
              role: 'assistant',
            },
          },
        }),
      );
      for (const event of [
        textEvent('native_session_1', 'Hello'),
        textEvent('native_session_1', 'Hello world'),
        textEvent('native_session_1', 'Hello world'),
        textEvent('native_session_other', 'cross-session'),
      ] as const) {
        service.ingest('control_session_1', 'native_session_1', event);
      }
      expect(repository.listAfter(0, 10).slice(1)).toMatchObject([
        {
          type: 'message.text.updated',
          sessionId: 'control_session_1',
          payload: { messageId: 'message_1', partId: 'part_1', text: 'Hello' },
        },
        {
          type: 'message.text.updated',
          sessionId: 'control_session_1',
          payload: { messageId: 'message_1', partId: 'part_1', text: 'Hello world' },
        },
      ]);
      expect(
        service.ingest(
          'control_session_1',
          'native_session_1',
          mapOpenCodeEvent({
            type: 'message.updated',
            properties: {
              info: {
                id: 'message_1',
                sessionID: 'native_session_1',
                role: 'assistant',
              },
            },
          }),
        ),
      ).toBeUndefined();
      service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: { id: 'message_user', sessionID: 'native_session_1', role: 'user' },
          },
        }),
      );
      expect(
        service.ingest('control_session_1', 'native_session_1', {
          ...textEvent('native_session_1', 'prompt text'),
          payload: {
            ...textEvent('native_session_1', 'prompt text').payload,
            messageId: 'message_user',
          },
        }),
      ).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it('redacts credential-shaped text before persistence and SSE publication', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(repository);
      service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: { id: 'message_1', sessionID: 'native_session_1', role: 'assistant' },
          },
        }),
      );
      const stored = service.ingest(
        'control_session_1',
        'native_session_1',
        textEvent('native_session_1', 'Token: Bearer seeded-stream-secret'),
      );
      expect(stored?.payload).toMatchObject({ text: 'Token: [REDACTED]' });
      expect(JSON.stringify(repository.listAfter(0, 10))).not.toContain('seeded-stream-secret');
    } finally {
      database.close();
    }
  });

  it('buffers text until native message role proves it is assistant-visible', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(repository);
      expect(
        service.ingest(
          'control_session_1',
          'native_session_1',
          textEvent('native_session_1', 'Early text'),
        ),
      ).toBeUndefined();
      expect(repository.listAfter(0, 10)).toEqual([]);
      service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.updated',
          properties: {
            info: { id: 'message_1', sessionID: 'native_session_1', role: 'assistant' },
          },
        }),
      );
      expect(repository.listAfter(0, 10)).toMatchObject([
        { type: 'message.updated', payload: { role: 'assistant' } },
        { type: 'message.text.updated', payload: { text: 'Early text', role: 'assistant' } },
      ]);
    } finally {
      database.close();
    }
  });

  it('derives existing test/build status from genuine tool activity', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const service = new OpenCodeEventService(
        repository,
        () => new Date('2026-09-21T06:00:00.000Z'),
      );
      service.ingest(
        'control_session_1',
        'native_session_1',
        mapOpenCodeEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              type: 'tool',
              sessionID: 'native_session_1',
              tool: 'build',
              state: { status: 'completed', time: { start: 1_000, end: 5_250 } },
            },
          },
        }),
      );
      expect(repository.listAfter(0, 10)).toMatchObject([
        {
          sessionId: 'control_session_1',
          type: 'tool.completed',
          payload: { toolName: 'build', status: 'completed' },
        },
        {
          sessionId: 'control_session_1',
          type: 'test_build.status',
          payload: { operation: 'build', status: 'passed', durationMs: 4250 },
        },
      ]);
    } finally {
      database.close();
    }
  });
});

async function collect(stream: ReadableStream<Uint8Array>) {
  const result = [];
  for await (const event of parseOpenCodeEventStream(stream, new AbortController().signal)) {
    result.push(event);
  }
  return result;
}

function chunks(values: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(encoder.encode(value));
      controller.close();
    },
  });
}

function textEvent(sessionId: string, text: string): ReturnType<typeof mapOpenCodeEvent> {
  return {
    nativeType: 'message.part.updated',
    type: 'message.text.updated',
    level: 'info',
    sensitivity: 'sensitive',
    retentionClass: 'activity',
    sessionId,
    payload: {
      messageId: 'message_1',
      partId: 'part_1',
      text,
    },
    known: true,
  };
}
