import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ApprovalRepository } from '../apps/server/src/approvals/approval-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'approval-repository-test.sqlite');
const occurredAt = '2026-09-21T08:00:00.000Z';

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('ApprovalRepository', () => {
  it('persists and deduplicates structured pending approvals', () => {
    withRepository((repository) => {
      const created = createApproval(repository, 'native_1');
      const duplicate = createApproval(repository, 'native_1');
      expect(duplicate.id).toBe(created.id);
      expect(created).toMatchObject({
        action: 'read',
        resources: ['src/file.ts'],
        risk: 'elevated',
        policyEffect: 'ask',
        state: 'pending',
        nativeDelivery: 'pending',
        version: 1,
      });
    });
  });

  it('uses optimistic transitions and separates common state from native delivery', () => {
    withRepository((repository) => {
      const created = createApproval(repository, 'native_1');
      const unknown = repository.transition({
        id: created.id,
        expectedVersion: 1,
        state: 'pending',
        nativeDelivery: 'unknown',
        occurredAt,
      });
      expect(unknown).toMatchObject({ state: 'pending', nativeDelivery: 'unknown', version: 2 });
      expect(() =>
        repository.transition({
          id: created.id,
          expectedVersion: 1,
          state: 'approved',
          nativeDelivery: 'confirmed',
          occurredAt,
        }),
      ).toThrow(/version conflict/u);
    });
  });

  it('requires confirmed delivery for approval or denial', () => {
    withRepository((repository) => {
      const created = createApproval(repository, 'native_1');
      expect(() =>
        repository.transition({
          id: created.id,
          expectedVersion: 1,
          state: 'approved',
          nativeDelivery: 'unknown',
          occurredAt,
        }),
      ).toThrow(/confirmed/u);
      expect(
        repository.transition({
          id: created.id,
          expectedVersion: 1,
          state: 'denied',
          nativeDelivery: 'confirmed',
          occurredAt,
        }),
      ).toMatchObject({ state: 'denied', nativeDelivery: 'confirmed' });
    });
  });

  it('expires by deadline and reconciles requests absent from native pending state', () => {
    withRepository((repository) => {
      createApproval(repository, 'native_expired', '2026-09-21T08:00:01.000Z');
      expect(repository.expire('2026-09-21T08:00:02.000Z')).toBe(1);
      const retained = createApproval(repository, 'native_retained');
      const absent = createApproval(repository, 'native_absent');
      const reconciled = repository.reconcilePending(
        'session_1',
        new Set(['native_retained']),
        occurredAt,
      );
      expect(repository.getRequired(retained.id).state).toBe('pending');
      expect(repository.getRequired(absent.id)).toMatchObject({
        state: 'expired',
        nativeDelivery: 'reconciled',
      });
      expect(reconciled).toHaveLength(2);
    });
  });

  it('keeps unknown delivery attention-requiring when native request disappears', () => {
    withRepository((repository) => {
      const created = createApproval(repository, 'native_unknown');
      repository.transition({
        id: created.id,
        expectedVersion: 1,
        state: 'pending',
        nativeDelivery: 'unknown',
        occurredAt,
      });
      repository.reconcilePending('session_1', new Set(), occurredAt);
      expect(repository.getRequired(created.id)).toMatchObject({
        state: 'expired',
        nativeDelivery: 'unknown',
      });
    });
  });
});

function createApproval(
  repository: ApprovalRepository,
  nativeId: string,
  expiresAt = '2026-09-21T08:05:00.000Z',
) {
  return repository.create({
    sessionId: 'session_1',
    nativeId,
    action: 'read',
    resources: ['src/file.ts'],
    risk: 'elevated',
    policyEffect: 'ask',
    expiresAt,
    occurredAt,
  });
}

function withRepository(operation: (repository: ApprovalRepository) => void): void {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    operation(new ApprovalRepository(database));
  } finally {
    database.close();
  }
}
