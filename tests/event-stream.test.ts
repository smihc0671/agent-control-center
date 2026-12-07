import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { EventStreamGateway, eventStreamHeaders } from '../apps/server/src/http/event-stream.js';
import { SessionStreamRegistry } from '../apps/server/src/http/session-streams.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'event-stream-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('EventStreamGateway', () => {
  it('prefers Last-Event-ID and catches up in global sequence order', () => {
    withGateway(({ events, gateway, frames }) => {
      append(events, 'one');
      append(events, 'two');
      append(events, 'three');
      gateway.connect({
        authSessionId: 'auth-1',
        lastEventId: '1',
        after: '0',
        sink: sink(frames),
      });
      expect(frames.join('')).toContain('id: 2');
      expect(frames.join('')).toContain('id: 3');
      expect(frames.join('')).not.toContain('id: 1\n');
    });
  });

  it('sends a high-water snapshot after a retention gap', () => {
    withGateway(({ database, events, gateway, frames }) => {
      append(events, 'expired');
      append(events, 'retained');
      database.run('DELETE FROM events WHERE global_sequence = 1');
      gateway.connect({ authSessionId: 'auth-1', after: '0', sink: sink(frames) });
      expect(frames[0]).toContain('event: snapshot');
      expect(frames[0]).toContain('id: 2');
    });
  });

  it('detects a fully-retained-away history from the durable high-water mark', () => {
    withGateway(({ database, events, gateway, frames }) => {
      append(events, 'expired');
      database.run('DELETE FROM events');
      gateway.connect({ authSessionId: 'auth-1', after: '0', sink: sink(frames) });
      expect(frames[0]).toContain('event: snapshot');
      expect(frames[0]).toContain('id: 1');
    });
  });

  it('closes revoked and repeatedly backpressured streams and emits heartbeats', () => {
    withGateway(({ gateway, streams, frames }) => {
      const close = vi.fn();
      const connection = gateway.connect({
        authSessionId: 'auth-1',
        sink: { write: (value) => (frames.push(value), false), close },
      });
      connection.heartbeat();
      connection.heartbeat();
      expect(close).toHaveBeenCalledOnce();
      expect(frames).toContain(': heartbeat\n\n');

      const secondClose = vi.fn();
      gateway.connect({ authSessionId: 'auth-2', sink: { write: () => true, close: secondClose } });
      streams.closeSession('auth-2');
      expect(secondClose).toHaveBeenCalledOnce();
    });
  });

  it('fans out committed live events and stops after disconnect', () => {
    withGateway(({ events, gateway, frames }) => {
      const connection = gateway.connect({ authSessionId: 'auth-1', sink: sink(frames) });
      const live = events.append({
        sessionId: 'managed-1',
        type: 'session.live',
        level: 'info',
        sensitivity: 'operational',
        retentionClass: 'lifecycle',
        ingestedAt: '2026-09-21T00:00:00.000Z',
        sourceTimeProvenance: 'absent',
        payload: {},
      });
      gateway.publish(live);
      expect(frames.join('')).toContain('event: session.live');
      connection.close();
      gateway.publish({ ...live, globalSequence: 2 });
      expect(frames.join('')).not.toContain('id: 2');
    });
  });

  it('buffers events published during snapshot catch-up without duplicating them', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const events = new EventRepository(database);
      const streams = new SessionStreamRegistry();
      const frames: string[] = [];
      let reentrantPublished = false;
      append(events, 'expired');
      database.run('DELETE FROM events');
      const gateway = new EventStreamGateway({
        events,
        streams,
        snapshot: () => {
          const highWater = events.bounds().highWater;
          const first = events.append(eventInput('during-replay-one'));
          const second = events.append(eventInput('during-replay-two'));
          gateway.publish(first);
          gateway.publish(second);
          return { highWater, value: { sessions: [] } };
        },
      });

      gateway.connect({
        authSessionId: 'auth-1',
        after: '0',
        sink: {
          write: (value) => {
            frames.push(value);
            if (value.includes('id: 2\n') && !reentrantPublished) {
              reentrantPublished = true;
              gateway.publish(events.append(eventInput('during-drain')));
            }
            return true;
          },
          close: vi.fn(),
        },
      });

      const output = frames.join('');
      expect(output).toContain('event: snapshot');
      expect(output.match(/id: 2\n/gu)).toHaveLength(1);
      expect(output.match(/id: 3\n/gu)).toHaveLength(1);
      expect(output.match(/id: 4\n/gu)).toHaveLength(1);
      expect(output.indexOf('id: 2\n')).toBeLessThan(output.indexOf('id: 3\n'));
      expect(output.indexOf('id: 3\n')).toBeLessThan(output.indexOf('id: 4\n'));
    } finally {
      database.close();
    }
  });

  it('rejects malformed cursors and exposes no-store SSE headers', () => {
    withGateway(({ gateway, frames }) => {
      expect(() =>
        gateway.connect({ authSessionId: 'auth-1', after: '-1', sink: sink(frames) }),
      ).toThrow(/cursor/u);
      expect(eventStreamHeaders()).toMatchObject({
        'Cache-Control': 'no-store',
        'Content-Type': 'text/event-stream; charset=utf-8',
      });
    });
  });
});

function withGateway(
  operation: (context: {
    database: ReturnType<typeof openDatabase>;
    events: EventRepository;
    streams: SessionStreamRegistry;
    gateway: EventStreamGateway;
    frames: string[];
  }) => void,
): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const events = new EventRepository(database);
    const streams = new SessionStreamRegistry();
    const frames: string[] = [];
    operation({
      database,
      events,
      streams,
      gateway: new EventStreamGateway({
        events,
        streams,
        snapshot: () => ({ highWater: events.bounds().highWater, value: { sessions: [] } }),
      }),
      frames,
    });
  } finally {
    database.close();
  }
}

function append(events: EventRepository, type: string): void {
  events.append(eventInput(type));
}

function eventInput(type: string) {
  return {
    sessionId: 'managed-1',
    type,
    level: 'info',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    ingestedAt: '2026-09-21T00:00:00.000Z',
    sourceTimeProvenance: 'absent',
    payload: {},
  } as const;
}

function sink(frames: string[]) {
  return { write: (value: string) => (frames.push(value), true), close: vi.fn() };
}
