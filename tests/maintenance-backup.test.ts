import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile, symlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createBackup,
  verifyBackup,
  recoverCopy,
} from '../tools/windows-autostart/database-backup.mjs';
import { publishArtifact } from '../tools/windows-staging/publish-artifact.mjs';
import { inventory, verifyArtifact } from '../tools/windows-staging/staging-artifact.mjs';

describe('protected maintenance data operations on disposable fixtures only', () => {
  it('backs up live WAL consistently, verifies restoration on a copy, and never replaces an existing backup', async () => {
    const root = await mkdtemp(path.resolve('.tmp/backup-'));
    const source = path.join(root, 'source.sqlite');
    const target = path.join(root, 'backup.sqlite');
    const db = new DatabaseSync(source);
    try {
      db.exec(
        'PRAGMA journal_mode=WAL; CREATE TABLE fixture(n INTEGER); INSERT INTO fixture VALUES(1)',
      );
      const result = await createBackup(source, target);
      expect(result).toMatchObject({
        restoreCopyVerified: true,
        admissionFrozen: false,
        canTerminate: false,
      });
      db.exec('INSERT INTO fixture VALUES(2)');
      const restored = new DatabaseSync(target, { readOnly: true });
      try {
        expect(restored.prepare('SELECT count(*) n FROM fixture').get()).toMatchObject({ n: 1 });
      } finally {
        restored.close();
      }
      await expect(createBackup(source, target)).rejects.toThrow();
      expect((await verifyBackup(target, result.sha256)).integrity).toBe('ok');
      await expect(verifyBackup(target, '0'.repeat(64))).rejects.toThrow('digest mismatch');
      expect(db.prepare('SELECT count(*) n FROM fixture').get()).toMatchObject({ n: 2 });
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('recovers only a captured main/WAL/SHM copy without changing the original files', async () => {
    const root = await mkdtemp(path.resolve('.tmp/wal-copy-'));
    const source = path.join(root, 'original.sqlite');
    const cloneDir = path.join(root, '.sqlite-recovery-copy');
    await mkdir(cloneDir);
    const clone = path.join(cloneDir, 'control-center.sqlite');
    const db = new DatabaseSync(source);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE fixture(n); INSERT INTO fixture VALUES(7)');
      const before = await readFile(source);
      for (const suffix of ['', '-wal', '-shm']) await copyFile(source + suffix, clone + suffix);
      await expect(recoverCopy(source, path.join(root, 'bad.sqlite'))).rejects.toThrow(
        'scope refused',
      );
      const target = path.join(root, 'recovered.sqlite');
      const result = await recoverCopy(clone, target);
      expect(result.restoreCopyVerified).toBe(true);
      const restored = new DatabaseSync(target, { readOnly: true });
      try {
        expect(restored.prepare('SELECT n FROM fixture').get()).toMatchObject({ n: 7 });
      } finally {
        restored.close();
      }
      expect(await readFile(source)).toEqual(before);
      expect(db.prepare('SELECT n FROM fixture').get()).toMatchObject({ n: 7 });
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('publishes immutable copies with relocated internal links and refuses overlap/overwrite', async () => {
    const root = await mkdtemp(path.resolve('.tmp/publish-'));
    const source = path.join(root, 'source');
    const destination = path.join(root, 'release');
    const commit = 'c'.repeat(40);
    try {
      await mkdir(path.join(source, 'source/packages/core'), { recursive: true });
      await mkdir(path.join(source, 'source/node_modules/@agent-control-center'), {
        recursive: true,
      });
      await writeFile(path.join(source, 'source/packages/core/fixture.js'), 'fixed');
      await symlink(
        path.join(source, 'source/packages/core'),
        path.join(source, 'source/node_modules/@agent-control-center/core'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const manifest = JSON.stringify({
        version: 1,
        commit,
        activationApproved: false,
        files: await inventory(source),
      });
      await writeFile(path.join(source, 'artifact-manifest.json'), manifest);
      const digest = createHash('sha256').update(manifest).digest('hex');
      await expect(
        publishArtifact(source, path.join(source, 'nested'), commit, digest),
      ).rejects.toThrow('overlap');
      await expect(publishArtifact(source, destination, commit, digest)).resolves.toMatchObject({
        verified: true,
      });
      await expect(publishArtifact(source, destination, commit, digest)).rejects.toThrow();
      await rm(source, { recursive: true });
      expect(await verifyArtifact(destination, commit, digest)).toMatchObject({ verified: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
