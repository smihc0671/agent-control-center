import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { SessionWatchdog } from '../apps/server/src/sessions/watchdog.js';

const databasePath = path.resolve('.tmp', 'operation-watchdog-test.sqlite');
const occurredAt = '2026-09-21T00:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('OperationJournal', () => {
  it('deduplicates prepared intent and reconciles unknown outcomes without replay', () => {
    withDatabase((database) => {
      const journal = new OperationJournal(database);
      const prepared = journal.prepare({
        idempotencyKey: 'idempotency_1234',
        operationType: 'prompt.submit',
        targetId: 'session_1',
        occurredAt,
      });
      expect(
        journal.prepare({
          idempotencyKey: 'idempotency_1234',
          operationType: 'prompt.submit',
          targetId: 'session_1',
          occurredAt,
        }).id,
      ).toBe(prepared.id);
      const sent = journal.transition(prepared.id, 1, 'sent', occurredAt);
      const unknown = journal.transition(sent.id, 2, 'unknown', occurredAt);
      const reconciled = journal.transition(unknown.id, 3, 'reconciled', occurredAt, 'message_1');
      expect(reconciled).toMatchObject({ state: 'reconciled', safeReference: 'message_1' });
      expect(() => journal.transition(reconciled.id, 4, 'sent', occurredAt)).toThrow(/Invalid/u);
    });
  });
});

describe('SessionWatchdog', () => {
  it('reports unobservable boundaries unsupported and never retries autonomously', () => {
    withDatabase((database) => {
      createSession(database);
      const watchdog = new SessionWatchdog(database, 2);
      watchdog.markUnobservable('session_1');
      expect(watchdog.evaluate('session_1', occurredAt)).toEqual({
        supported: false,
        timedOut: false,
        retryCount: 0,
        attentionRequired: false,
      });
    });
  });

  it('persists retries and requires attention after the configured limit', () => {
    withDatabase((database) => {
      createSession(database);
      const watchdog = new SessionWatchdog(database, 2);
      watchdog.beginObservableTask('session_1', occurredAt, 1000);
      expect(watchdog.recordRetry('session_1')).toBe(1);
      expect(watchdog.recordRetry('session_1')).toBe(2);
      expect(watchdog.evaluate('session_1', '2026-09-21T00:00:02.000Z')).toMatchObject({
        supported: true,
        timedOut: true,
        retryCount: 2,
        attentionRequired: true,
      });
    });
  });
});

function createSession(database: ReturnType<typeof openDatabase>) {
  return new SessionRepository(database).create({
    id: 'session_1',
    projectId: 'project_1',
    adapterType: 'fake',
    occurredAt,
  });
}

function withDatabase(operation: (database: ReturnType<typeof openDatabase>) => void): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation(database);
  } finally {
    database.close();
  }
}
