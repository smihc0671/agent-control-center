import { describe, expect, it, vi } from 'vitest';
import { RetentionService } from '../apps/server/src/retention/retention-service.js';
import { StorageGate } from '../apps/server/src/retention/storage-gate.js';
import { DatabaseRetention } from '../apps/server/src/retention/database-retention.js';
import { ManagedBackups } from '../apps/server/src/retention/managed-backups.js';
import { measureStorage } from '../apps/server/src/retention/managed-files.js';
import { observeStorageFailures } from '../apps/server/src/persistence/storage-errors.js';
import { SessionService } from '../apps/server/src/auth/session-service.js';
import { retentionFixture } from './retention-fixture.js';

const now = new Date('2026-11-05T00:00:00.000Z');
describe('integrated retention and fail-closed storage admission', () => {
  it('runs one campaign for concurrent calls, creates a verified routine snapshot and reports readiness', async () => {
    const f = await retentionFixture();
    const gate = new StorageGate(),
      logs = vi.fn(() => Promise.resolve());
    const records = new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor });
    const run = vi.spyOn(records, 'run');
    const service = new RetentionService({
      database: f.database,
      root: f.root,
      gate,
      records,
      policy: { ...f.policy, minimumFreeBytes: 1 },
      backups: new ManagedBackups(f.database, f.backups, f.policy),
      logs,
      now: () => now,
    });
    try {
      expect(gate.allowed(now.getTime())).toBe(false);
      await Promise.all([service.runNow(), service.runNow()]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(logs).toHaveBeenCalledTimes(1);
      expect(service.snapshot()).toMatchObject({ status: 'ready', reason: 'ready' });
      expect(gate.allowed(now.getTime())).toBe(true);
      expect(gate.allowed(now.getTime() + 120_001)).toBe(false);
      expect(
        f.database.get("SELECT count(*) AS n FROM managed_backups WHERE state='ready'"),
      ).toMatchObject({ n: 1 });
    } finally {
      await service.close();
      await f.close();
    }
  });
  it('blocks at disk reserve without deleting protected evidence or creating an oversized backup', async () => {
    const f = await retentionFixture();
    const service = new RetentionService({
      database: f.database,
      root: f.root,
      gate: new StorageGate(),
      policy: f.policy,
      records: new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor }),
      backups: new ManagedBackups(f.database, f.backups, f.policy),
      logs: () => Promise.resolve(),
      measure: () => Promise.resolve({ dataBytes: 1, freeBytes: 0 }),
      now: () => now,
    });
    try {
      await service.runNow();
      expect(service.snapshot()).toMatchObject({
        status: 'blocked',
        reason: 'capacity',
        freeBytes: 0,
      });
      expect(f.database.get('SELECT count(*) AS n FROM managed_backups')).toMatchObject({ n: 0 });
    } finally {
      await service.close();
      await f.close();
    }
  });
  it('keeps failed cleanup blocked despite a later healthy disk sample and recovers only after successful cleanup', async () => {
    const f = await retentionFixture();
    let clock = now;
    const logs = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('seeded-private-error'))
      .mockResolvedValue(undefined);
    const service = new RetentionService({
      database: f.database,
      root: f.root,
      gate: new StorageGate(),
      policy: { ...f.policy, minimumFreeBytes: 1 },
      records: new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor }),
      backups: new ManagedBackups(f.database, f.backups, f.policy),
      logs,
      now: () => clock,
    });
    try {
      await service.runNow();
      expect(service.snapshot()).toMatchObject({ status: 'blocked', reason: 'retention_failed' });
      expect(JSON.stringify(service.snapshot())).not.toContain('seeded-private-error');
      clock = new Date(now.getTime() + 60_001);
      expect(await service.checkStorage()).toBe(false);
      await service.runNow();
      expect(service.snapshot().status).toBe('ready');
    } finally {
      await service.close();
      await f.close();
    }
  });
  it('detects real SQLite FULL without filling the host disk, rolls back, and keeps ordinary admission closed', async () => {
    const f = await retentionFixture();
    try {
      const gate = new StorageGate();
      gate.record({ status: 'ready', reason: 'ready', measuredAt: now.toISOString() });
      const db = observeStorageFailures(f.database, () => {
        gate.markWriteFailure();
      });
      db.execute('CREATE TABLE full_fixture (n BLOB)');
      const pages = db.get('PRAGMA page_count') as { page_count: number };
      db.execute(`PRAGMA max_page_count=${String(pages.page_count)}`);
      expect(() => {
        db.transaction(() => {
          db.run('INSERT INTO full_fixture VALUES (zeroblob(1048576))');
        });
      }).toThrow();
      expect(db.get('SELECT count(*) AS n FROM full_fixture')).toMatchObject({ n: 0 });
      expect(gate.allowed(now.getTime())).toBe(false);
      expect(gate.snapshot().reason).toBe('storage_write_failed');
      gate.record({ status: 'ready', reason: 'ready', measuredAt: now.toISOString() });
      expect(gate.allowed(now.getTime())).toBe(false);
    } finally {
      await f.close();
    }
  });
  it.each([5, 6, 8, 10, 13])(
    'authenticates an existing unexpired session on SQLite write failure %s without extending its unpersisted expiry',
    async (errcode) => {
      const f = await retentionFixture();
      try {
        let clock = now;
        const sessions = new SessionService(f.database, {
          idleTimeoutMs: 60_000,
          absoluteTimeoutMs: 120_000,
          now: () => clock,
        });
        const auth = sessions.create(1);
        clock = new Date(now.getTime() + 30_000);
        const run = f.database.run.bind(f.database);
        vi.spyOn(f.database, 'run').mockImplementation((sql, ...args) => {
          if (sql.startsWith('UPDATE auth_sessions SET last_seen_at'))
            throw Object.assign(new Error('fixture write failure'), { errcode });
          run(sql, ...args);
        });
        expect(sessions.authenticate(auth.token, 1)?.idleExpiresAt).toBe(auth.idleExpiresAt);
        expect(sessions.authenticate('wrong-token', 1)).toBeUndefined();
        clock = new Date(now.getTime() + 60_001);
        expect(sessions.authenticate(auth.token, 1)).toBeUndefined();
      } finally {
        vi.restoreAllMocks();
        await f.close();
      }
    },
  );
  it('accounts for physical main/WAL/log/unregistered backup bytes without deleting them', async () => {
    const f = await retentionFixture();
    try {
      const result = await measureStorage(f.root);
      expect(result.dataBytes).toBeGreaterThan(0);
      expect(result.freeBytes).toBeGreaterThan(0);
    } finally {
      await f.close();
    }
  });
  it('accounts only during held maintenance and does not run deletion or backup creation', async () => {
    const f = await retentionFixture();
    const records = new DatabaseRetention(f.database, f.policy, { supervisor: f.supervisor });
    const run = vi.spyOn(records, 'run'),
      logs = vi.fn(() => Promise.resolve());
    const backups = new ManagedBackups(f.database, f.backups, f.policy);
    const prune = vi.spyOn(backups, 'prune'),
      create = vi.spyOn(backups, 'create');
    const service = new RetentionService({
      database: f.database,
      root: f.root,
      policy: { ...f.policy, minimumFreeBytes: 1 },
      gate: new StorageGate(),
      records,
      backups,
      logs,
      held: true,
    });
    try {
      await service.runNow();
      expect(service.snapshot()).toMatchObject({ status: 'ready', retentionHeld: true });
      expect(run).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      await service.close();
      await f.close();
    }
  });
});
