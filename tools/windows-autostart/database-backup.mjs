import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, readFile, rm, stat } from 'node:fs/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL, URL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { ordinaryAncestors, inside } from '../windows-staging/staging-artifact.mjs';

/** Writable SQLite recovery is allowed ONLY on a separately captured private copy. */
export async function recoverCopy(copy, target) {
  const testRoot = fileURLToPath(new URL('../../.tmp/', import.meta.url));
  if (
    path.basename(path.dirname(copy)) !== '.sqlite-recovery-copy' ||
    !(inside(testRoot, copy) || inside('F:\\ACCDeploymentPrivate', copy))
  )
    throw new Error('Recovery copy scope refused.');
  await ordinaryAncestors(copy);
  if ((await stat(copy)).nlink !== 1) throw new Error('Recovery copy hardlink refused.');
  const db = new DatabaseSync(copy, { timeout: 1000 });
  try {
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (result.busy !== 0) throw new Error('Recovery copy is busy.');
  } finally {
    db.close();
  }
  return createBackup(copy, target);
}

export async function verifyBackup(filename, expectedHash) {
  const digest = createHash('sha256')
    .update(await readFile(filename))
    .digest('hex');
  if (expectedHash !== undefined && digest !== expectedHash)
    throw new Error('Backup digest mismatch.');
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try {
    db.exec('PRAGMA query_only = ON');
    const check = db.prepare('PRAGMA integrity_check').all();
    if (check.length !== 1 || Object.values(check[0])[0] !== 'ok')
      throw new Error('Backup integrity failed.');
  } finally {
    db.close();
  }
  return { sha256: digest, bytes: (await stat(filename)).size, integrity: 'ok' };
}

/** Online SQLite backup is a consistent snapshot, never an admission/termination capability. */
export async function createBackup(source, target) {
  // Exclusive placeholder prevents accidentally replacing any existing backup.
  const { open } = await import('node:fs/promises');
  const reservation = await open(target, 'wx');
  await reservation.close();
  const db = new DatabaseSync(source, { readOnly: true, timeout: 1000 });
  try {
    db.exec('PRAGMA query_only = ON');
    await backup(db, target);
  } finally {
    db.close();
  }
  const result = await verifyBackup(target);
  const restored = `${target}.restore-proof`;
  await copyFile(target, restored, constants.COPYFILE_EXCL);
  await verifyBackup(restored, result.sha256);
  await rm(restored); // only our newly created proof copy, never the source or backup
  return { ...result, restoreCopyVerified: true, admissionFrozen: false, canTerminate: false };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, source, target] = process.argv.slice(2);
  const operation =
    mode === 'backup'
      ? createBackup(source, target)
      : mode === 'recover-copy'
        ? recoverCopy(source, target)
        : mode === 'verify'
          ? verifyBackup(source, target)
          : Promise.reject(new Error('Invalid mode.'));
  operation
    .then((result) => console.log(JSON.stringify(result)))
    .catch(() => {
      console.error(
        'SQLite backup/verification failed; preserve protected evidence, do not proceed.',
      );
      process.exitCode = 1;
    });
}
