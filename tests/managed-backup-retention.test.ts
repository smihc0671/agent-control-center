import { readFile, writeFile, stat, symlink, link, rename, copyFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ManagedBackups } from '../apps/server/src/retention/managed-backups.js';
import { ManagedFiles } from '../apps/server/src/retention/managed-files.js';
import { retentionFixture } from './retention-fixture.js';

describe('routine backup expiry and recovery safeguards on isolated files only', () => {
  it('expires only catalog-owned snapshots, preserves newest two, pins and unregistered recovery evidence', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, { ...f.policy, backupDays: 1 });
      const ids: string[] = [];
      for (let i = 1; i <= 4; i++)
        ids.push(await store.create(new Date(`2026-01-0${String(i)}T00:00:00Z`), i === 1));
      const recovery = path.join(f.backups, 'pre-fence-online.sqlite');
      await writeFile(recovery, 'protected fixture');
      const result = await store.prune(new Date('2026-11-05T00:00:00Z'));
      expect(result.removed).toBe(1);
      expect(
        f.database.get('SELECT state FROM managed_backups WHERE id=?', ids[1] ?? ''),
      ).toMatchObject({ state: 'deleted' });
      expect(
        f.database.get('SELECT state,pinned FROM managed_backups WHERE id=?', ids[0] ?? ''),
      ).toMatchObject({ state: 'ready', pinned: 1 });
      expect(await readFile(recovery, 'utf8')).toBe('protected fixture');
      expect(
        f.database.get("SELECT count(*) AS n FROM managed_backups WHERE state='ready'"),
      ).toMatchObject({ n: 3 });
    } finally {
      await f.close();
    }
  });
  it('enforces quota without ever deleting the last two backups', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, { ...f.policy, backupBytes: 1 });
      for (let i = 1; i <= 3; i++) await store.create(new Date(`2026-11-0${String(i)}T00:00:00Z`));
      const result = await store.prune(new Date('2026-11-05T00:00:00Z'));
      expect(result.removed).toBe(1);
      expect(result.bytes).toBeGreaterThan(1);
      expect(
        f.database.get("SELECT count(*) AS n FROM managed_backups WHERE state='ready'"),
      ).toMatchObject({ n: 2 });
    } finally {
      await f.close();
    }
  });
  it('expires an eligible backup beyond a full batch of older pinned snapshots', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, f.policy);
      const template = await store.create(new Date('2025-01-01T00:00:00Z'), true);
      const eligible = await store.create(new Date('2026-01-02T00:00:00Z'));
      await store.create(new Date('2026-01-03T00:00:00Z'));
      await store.create(new Date('2026-01-04T00:00:00Z'));
      for (let i = 0; i < 99; i++) {
        const id = randomUUID(),
          name = `routine-${id}.sqlite`;
        await copyFile(
          store.files.file(`routine-${template}.sqlite`),
          store.files.file(name),
          constants.COPYFILE_EXCL,
        );
        const evidence = await store.files.inspect(name);
        f.database.run(
          `INSERT INTO managed_backups(id,file_name,state,pinned,created_at,expires_at,updated_at,sha256,bytes,file_identity)
          VALUES (?,?,'ready',1,'2025-01-01T00:00:00.000Z','2025-02-01T00:00:00.000Z','2025-01-01T00:00:00.000Z',?,?,?)`,
          id,
          name,
          evidence.sha256,
          evidence.bytes,
          evidence.identity,
        );
      }
      const result = await store.prune(new Date('2026-11-05T00:00:00Z'));
      expect(result.removed).toBe(1);
      expect(
        f.database.get('SELECT state FROM managed_backups WHERE id=?', eligible),
      ).toMatchObject({ state: 'deleted' });
      expect(
        f.database.get(
          "SELECT count(*) AS n FROM managed_backups WHERE pinned=1 AND state='ready'",
        ),
      ).toMatchObject({ n: 100 });
      expect(
        f.database.get(
          "SELECT count(*) AS n FROM managed_backups WHERE pinned=0 AND state='ready'",
        ),
      ).toMatchObject({ n: 2 });
    } finally {
      await f.close();
    }
  }, 30_000);
  it('fails closed on backup hash drift before deleting any candidate', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, { ...f.policy, backupDays: 1 });
      for (let i = 1; i <= 3; i++) await store.create(new Date(`2026-01-0${String(i)}T00:00:00Z`));
      const newest = f.database.get(
        'SELECT file_name FROM managed_backups ORDER BY created_at DESC LIMIT 1',
      ) as { file_name: string };
      await writeFile(path.join(f.backups, newest.file_name), 'tampered fixture');
      await expect(store.prune(new Date('2026-11-05T00:00:00Z'))).rejects.toThrow('drift');
      expect(
        f.database.get("SELECT count(*) AS n FROM managed_backups WHERE state='ready'"),
      ).toMatchObject({ n: 3 });
    } finally {
      await f.close();
    }
  });
  it.each(['creating', 'deleting'] as const)(
    'preserves interrupted %s state for owner recovery',
    async (state) => {
      const f = await retentionFixture();
      try {
        const store = new ManagedBackups(f.database, f.backups, f.policy);
        const id = await store.create(new Date());
        f.database.run('UPDATE managed_backups SET state=? WHERE id=?', state, id);
        const file = path.join(f.backups, `routine-${id}.sqlite`),
          before = await readFile(file);
        await expect(store.prune(new Date())).rejects.toThrow('Interrupted');
        await expect(store.create(new Date())).rejects.toThrow('Interrupted');
        expect(await readFile(file)).toEqual(before);
      } finally {
        await f.close();
      }
    },
  );
  it('rejects traversal and catalog path substitution without touching unrelated files', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, f.policy),
        id = await store.create(new Date());
      f.database.run("UPDATE managed_backups SET file_name='../fixture.sqlite' WHERE id=?", id);
      await expect(store.prune(new Date())).rejects.toThrow('path refused');
      expect((await stat(path.join(f.root, 'fixture.sqlite'))).size).toBeGreaterThan(0);
      expect(() => store.files.file('..')).toThrow();
    } finally {
      await f.close();
    }
  });
  it('rechecks pin authorization after asynchronous verification and before deletion intent', async () => {
    const f = await retentionFixture();
    try {
      const store = new ManagedBackups(f.database, f.backups, { ...f.policy, backupBytes: 1 });
      const oldest = await store.create(new Date('2026-11-01T00:00:00Z'));
      await store.create(new Date('2026-11-02T00:00:00Z'));
      await store.create(new Date('2026-11-03T00:00:00Z'));
      const inspect = store.files.inspect.bind(store.files);
      vi.spyOn(store.files, 'inspect').mockImplementation(async (name) => {
        const evidence = await inspect(name);
        if (name === `routine-${oldest}.sqlite`)
          f.database.run('UPDATE managed_backups SET pinned=1 WHERE id=?', oldest);
        return evidence;
      });
      await expect(store.prune(new Date('2026-11-05T00:00:00Z'))).rejects.toThrow(
        'authorization changed',
      );
      expect(
        f.database.get('SELECT state,pinned FROM managed_backups WHERE id=?', oldest),
      ).toMatchObject({ state: 'ready', pinned: 1 });
      expect((await stat(path.join(f.backups, `routine-${oldest}.sqlite`))).isFile()).toBe(true);
    } finally {
      await f.close();
    }
  });
  it('rejects hardlinks, junction roots and replaced roots rather than adopting them', async () => {
    const f = await retentionFixture();
    try {
      const files = new ManagedFiles(f.logs),
        file = path.join(f.logs, 'fixture.log');
      await writeFile(file, 'fixture');
      await link(file, path.join(f.logs, 'linked.log'));
      await expect(files.inspect('fixture.log')).rejects.toThrow('link refused');
      const alias = path.join(f.root, 'alias');
      await symlink(f.logs, alias, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(new ManagedFiles(alias).verifyRoot()).rejects.toThrow('alias refused');
      await files.verifyRoot();
      await rename(f.logs, path.join(f.root, 'old-logs'));
      await expect(files.verifyRoot()).rejects.toThrow();
    } finally {
      await f.close();
    }
  });
});
