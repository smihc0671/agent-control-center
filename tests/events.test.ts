import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { BoundedPriorityQueue } from '../apps/server/src/events/priority-queue.js';
import {
  createGapEvent,
  createSidecarOutputEvent,
} from '../apps/server/src/events/sidecar-output.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'events-test.sqlite');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('EventRepository', () => {
  it('assigns global and per-session sequences transactionally', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const events = new EventRepository(database);
      const first = events.append(event('session-a'));
      const second = events.append(event('session-b'));
      const third = events.append(event('session-a'));
      expect([first.globalSequence, second.globalSequence, third.globalSequence]).toEqual([
        1, 2, 3,
      ]);
      expect([first.sessionSequence, second.sessionSequence, third.sessionSequence]).toEqual([
        1, 1, 2,
      ]);
      expect(events.listAfter(1, 10)).toHaveLength(2);
    } finally {
      database.close();
    }
  });

  it('redacts sensitive payload fields and validates source timestamp provenance', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const events = new EventRepository(database);
      events.append({ ...event('session-a'), payload: { authorization: 'Bearer seeded-token' } });
      expect(JSON.stringify(events.listAfter(0, 10))).not.toContain('seeded-token');
      expect(() =>
        events.append({ ...event('session-a'), sourceAt: '2026-09-21T00:00:00.000Z' }),
      ).toThrow(/Absent/u);
    } finally {
      database.close();
    }
  });

  it('cleans only the requested retention class by age and byte ceiling', () => {
    const database = openDatabase(databasePath);
    try {
      applyMigrations(database);
      const events = new EventRepository(database);
      events.append({
        ...event('session-a'),
        retentionClass: 'verbose_output',
        payload: { value: 'x'.repeat(100) },
      });
      events.append({ ...event('session-a'), retentionClass: 'lifecycle' });
      expect(
        events.cleanup({
          retentionClass: 'verbose_output',
          before: '2026-09-22T00:00:00.000Z',
          maximumBytes: 1024,
        }),
      ).toBe(1);
      expect(events.listAfter(0, 10)).toHaveLength(1);
    } finally {
      database.close();
    }
  });
});

describe('BoundedPriorityQueue', () => {
  it('sheds verbose events before control-critical events and records a gap count', () => {
    const queue = new BoundedPriorityQueue<string>(2, 100);
    queue.push({ priority: 'verbose', value: 'output-1', bytes: 30 });
    queue.push({ priority: 'verbose', value: 'output-2', bytes: 30 });
    expect(queue.push({ priority: 'critical', value: 'emergency', bytes: 30 })).toBe(true);
    expect(queue.takeDroppedVerboseCount()).toBe(1);
    expect([queue.shift()?.value, queue.shift()?.value]).toContain('emergency');
  });

  it('classifies sidecar output as sensitive and creates explicit gap events', () => {
    const output = createSidecarOutputEvent({
      sessionId: 'session-a',
      stream: 'stderr',
      text: 'Bearer seeded-token',
      ingestedAt: '2026-09-21T00:00:00.000Z',
    });
    expect(output).toMatchObject({
      sensitivity: 'sensitive',
      retentionClass: 'verbose_output',
      level: 'warn',
    });
    expect(JSON.stringify(output)).not.toContain('seeded-token');
    expect(createGapEvent('session-a', 3, '2026-09-21T00:00:00.000Z')).toMatchObject({
      type: 'activity.gap',
      payload: { droppedCount: 3 },
    });
  });
});

function event(sessionId: string) {
  return {
    sessionId,
    type: 'session.status',
    level: 'info',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    ingestedAt: '2026-09-21T00:00:00.000Z',
    sourceTimeProvenance: 'absent',
    payload: { state: 'running' },
  } as const;
}
