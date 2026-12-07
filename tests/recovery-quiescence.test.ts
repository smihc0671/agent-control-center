import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';

const exec = promisify(execFile);
describe('legacy recovery observations cannot authorize termination', () => {
  it('detects a new work lease and unresolved operation on every read-only inspection', async () => {
    const root = await mkdtemp(path.resolve('.tmp/recovery-'));
    const filename = path.join(root, 'fixture.sqlite');
    const database = openDatabase(filename);
    applyMigrations(database);
    const inspect = async () =>
      JSON.parse(
        (
          await exec(
            process.execPath,
            [path.resolve('tools/windows-autostart/check-recovery-quiescence.mjs'), filename],
            { timeout: 5000 },
          )
        ).stdout,
      ) as { idleSnapshot: boolean; admissionFrozen: boolean; counts: Record<string, number> };
    try {
      expect(await inspect()).toMatchObject({ idleSnapshot: true, admissionFrozen: false });
      new SafetyRepository(database).acquireLease(
        'heavy_agent',
        'fixture-operation',
        new Date().toISOString(),
      );
      new OperationJournal(database).prepare({
        idempotencyKey: 'fixture-recovery-key',
        targetId: 'fixture',
        operationType: 'prompt.mutation',
        occurredAt: new Date().toISOString(),
      });
      expect(await inspect()).toMatchObject({
        idleSnapshot: false,
        admissionFrozen: false,
        counts: { leases: 1, operations: 1 },
      });
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('fails closed for a missing or incompatible database', async () => {
    const result = await exec(
      process.execPath,
      [
        path.resolve('tools/windows-autostart/check-recovery-quiescence.mjs'),
        path.resolve('.tmp/missing-recovery.sqlite'),
      ],
      { timeout: 5000 },
    ).catch((error: unknown) => error as { stdout: string });
    expect(JSON.parse(result.stdout)).toMatchObject({
      idleSnapshot: false,
      admissionFrozen: false,
      error: 'snapshot_unverifiable',
    });
  });
});
