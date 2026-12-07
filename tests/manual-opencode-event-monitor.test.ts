import { rm } from 'node:fs/promises';
import path from 'node:path';

import type {
  OpenCodeEventConnection,
  OpenCodeMappedEvent,
} from '@agent-control-center/adapter-opencode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { ManualOpenCodeEventMonitor } from '../apps/server/src/events/manual-opencode-event-monitor.js';
import { OpenCodeEventService } from '../apps/server/src/events/opencode-event-service.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'manual-opencode-event-monitor-test.sqlite');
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

describe('ManualOpenCodeEventMonitor', () => {
  it('binds genuine native tool and assistant activity to the exact ACC session and closes on runtime exit', async () => {
    const database = openDatabase(databasePath);
    let resolveExit: (() => void) | undefined;
    const runtimeExit = new Promise<never>((_resolve, reject) => {
      resolveExit = () => {
        reject(new Error('runtime exited'));
      };
    });
    const closed = vi.fn();
    const connect = vi
      .fn()
      .mockResolvedValueOnce({
        events: eventStream([
          toolEvent('native_session_other', 'read', 'running'),
          toolEvent('native_session_1', 'read', 'running'),
          toolEvent('native_session_1', 'read', 'completed'),
          textEvent('native_session_other', 'other session'),
          messageEvent('native_session_1'),
          textEvent('native_session_1', 'Visible answer'),
        ]),
        close: closed,
      } satisfies OpenCodeEventConnection)
      .mockImplementation(
        (input: { readonly signal: AbortSignal }) =>
          new Promise<OpenCodeEventConnection>((_resolve, reject) => {
            input.signal.addEventListener(
              'abort',
              () => {
                reject(new Error('cancelled'));
              },
              { once: true },
            );
          }),
      );
    try {
      applyMigrations(database);
      const repository = new EventRepository(database);
      const monitor = new ManualOpenCodeEventMonitor(
        {
          events: new OpenCodeEventService(repository, () => new Date('2026-09-26T17:00:00.000Z')),
          connect,
        },
        { reconnectDelayMilliseconds: 60_000 },
      );
      monitor.start({
        controlSessionId: 'control_session_1',
        nativeSessionId: 'native_session_1',
        directory,
        endpoint,
        runtimeExit,
      });
      await waitFor(() => repository.listAfter(0, 10).length === 4);

      expect(repository.listAfter(0, 10)).toMatchObject([
        {
          sessionId: 'control_session_1',
          type: 'tool.started',
          payload: { toolName: 'read', status: 'running' },
        },
        {
          sessionId: 'control_session_1',
          type: 'tool.completed',
          payload: { toolName: 'read', status: 'completed' },
        },
        {
          sessionId: 'control_session_1',
          type: 'message.updated',
          payload: { messageId: 'message_1', role: 'assistant' },
        },
        {
          sessionId: 'control_session_1',
          type: 'message.text.updated',
          payload: {
            messageId: 'message_1',
            partId: 'part_1',
            role: 'assistant',
            text: 'Visible answer',
          },
        },
      ]);
      await monitor.stopAndWait('control_session_1');
      expect(closed).toHaveBeenCalledOnce();
      resolveExit?.();
      await monitor.closeAll();
    } finally {
      database.close();
    }
  });
});

function toolEvent(
  sessionId: string,
  toolName: string,
  status: 'running' | 'completed',
): OpenCodeMappedEvent {
  return {
    nativeType: 'message.part.updated',
    type: status === 'running' ? 'tool.started' : 'tool.completed',
    level: 'info',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    sessionId,
    payload: { toolName, status, source: 'opencode_structured_tool' },
    known: true,
  };
}

function messageEvent(sessionId: string): OpenCodeMappedEvent {
  return {
    nativeType: 'message.updated',
    type: 'message.updated',
    level: 'info',
    sensitivity: 'sensitive',
    retentionClass: 'activity',
    sessionId,
    payload: { messageId: 'message_1', role: 'assistant' },
    known: true,
  };
}

function textEvent(sessionId: string, text: string): OpenCodeMappedEvent {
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

async function* eventStream(events: readonly OpenCodeMappedEvent[]) {
  await Promise.resolve();
  for (const event of events) yield event;
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for native events.');
}
