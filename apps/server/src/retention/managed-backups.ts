import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { backup, DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { ManagedFiles, measureStorage, type FileEvidence } from './managed-files.js';

interface BackupRow {
  id: string;
  file_name: string;
  state: 'creating' | 'ready' | 'deleting' | 'deleted';
  pinned: number;
  created_at: string;
  expires_at: string;
  sha256: string;
  bytes: number;
  file_identity: string;
}

/** Only catalog-owned routine snapshots are eligible. Unregistered/pinned/recovery files are never adopted. */
export class ManagedBackups {
  readonly files: ManagedFiles;
  readonly #db: DatabaseConnection;
  readonly #policy: Pick<AppConfig['retention'], 'backupDays' | 'backupBytes'>;
  constructor(
    database: DatabaseConnection,
    root: string,
    policy: Pick<AppConfig['retention'], 'backupDays' | 'backupBytes'>,
  ) {
    this.#db = database;
    this.files = new ManagedFiles(root);
    this.#policy = policy;
  }
  hasInterruptedOperation(): boolean {
    return (
      this.#db.get(
        "SELECT 1 FROM managed_backups WHERE state IN ('creating','deleting') LIMIT 1",
      ) !== undefined
    );
  }
  due(now: Date): boolean {
    const last = this.#db.get(
      "SELECT max(created_at) AS at FROM managed_backups WHERE state = 'ready'",
    ) as { at: string | null };
    return last.at === null || now.getTime() - Date.parse(last.at) >= 86_400_000;
  }
  estimatedCreationBytes(): number {
    const count = this.#db.get('PRAGMA page_count') as { page_count: number };
    const size = this.#db.get('PRAGMA page_size') as { page_size: number };
    // Destination + restoration proof + headroom, separate from the original/WAL.
    return count.page_count * size.page_size * 3;
  }
  async create(now: Date, pinned = false): Promise<string> {
    await this.files.verifyRoot();
    if (this.hasInterruptedOperation())
      throw new Error('Interrupted backup operation requires review.');
    const id = randomUUID(),
      name = `routine-${id}.sqlite`;
    this.#db.run(
      `INSERT INTO managed_backups(id,file_name,state,pinned,created_at,expires_at,updated_at)
      VALUES (?,?,'creating',?,?,?,?)`,
      id,
      name,
      pinned ? 1 : 0,
      now.toISOString(),
      new Date(now.getTime() + this.#policy.backupDays * 86_400_000).toISOString(),
      now.toISOString(),
    );
    const reservation = await open(this.files.file(name), 'wx', 0o600);
    await reservation.close();
    // Online API snapshot, never a stopped-state/admission/termination proof.
    await backup(this.#db.raw, this.files.file(name));
    const evidence = await this.files.inspect(name);
    this.#integrity(name);
    const proof = `restore-${id}.sqlite`;
    await copyFile(this.files.file(name), this.files.file(proof), constants.COPYFILE_EXCL);
    const proofEvidence = await this.files.inspect(proof);
    if (proofEvidence.sha256 !== evidence.sha256)
      throw new Error('Backup restoration digest mismatch.');
    this.#integrity(proof);
    await this.files.remove(proof, proofEvidence);
    this.#db.run(
      `UPDATE managed_backups SET state='ready',sha256=?,bytes=?,file_identity=?,updated_at=? WHERE id=? AND state='creating'`,
      evidence.sha256,
      evidence.bytes,
      evidence.identity,
      now.toISOString(),
      id,
    );
    return id;
  }
  async prune(now: Date): Promise<{ removed: number; bytes: number }> {
    await this.files.verifyRoot();
    if (this.hasInterruptedOperation())
      throw new Error('Interrupted backup operation requires review.');
    const rows = this.#db.all(
      "SELECT * FROM managed_backups WHERE state='ready' ORDER BY created_at DESC,id DESC LIMIT 10001",
    ) as BackupRow[];
    if (rows.length > 10_000) throw new Error('Backup catalog limit exceeded.');
    let bytes = rows.reduce((sum, row) => sum + row.bytes, 0),
      removed = 0;
    const protectedBytes = Math.max(0, (await measureStorage(this.files.root)).dataBytes - bytes);
    // Verify the two newest retained snapshots before deleting any older one. Pinning is additional.
    for (const row of rows.slice(0, 2)) await this.#verify(row);
    for (const row of rows.slice(2).reverse()) {
      if (removed >= 100) break;
      if (
        row.pinned === 1 ||
        (row.expires_at > now.toISOString() && bytes + protectedBytes <= this.#policy.backupBytes)
      )
        continue;
      await this.#verify(row);
      this.#db.transaction(() => {
        const current = this.#db.get(
          'SELECT pinned,state,file_identity,sha256 FROM managed_backups WHERE id=?',
          row.id,
        ) as BackupRow;
        if (
          current.pinned !== 0 ||
          current.state !== 'ready' ||
          current.file_identity !== row.file_identity ||
          current.sha256 !== row.sha256
        )
          throw new Error('Backup deletion authorization changed.');
        this.#db.run(
          "UPDATE managed_backups SET state='deleting',updated_at=? WHERE id=?",
          now.toISOString(),
          row.id,
        );
      });
      await this.files.remove(row.file_name, this.#evidence(row));
      this.#db.run(
        "UPDATE managed_backups SET state='deleted',updated_at=? WHERE id=? AND state='deleting'",
        now.toISOString(),
        row.id,
      );
      bytes -= row.bytes;
      removed++;
    }
    return { removed, bytes: bytes + protectedBytes };
  }
  async #verify(row: BackupRow): Promise<void> {
    if (row.file_name !== `routine-${row.id}.sqlite` || !/^[a-f0-9-]{36}$/u.test(row.id))
      throw new Error('Backup catalog path refused.');
    const actual = await this.files.inspect(row.file_name),
      expected = this.#evidence(row);
    if (
      actual.identity !== expected.identity ||
      actual.bytes !== expected.bytes ||
      actual.sha256 !== expected.sha256
    )
      throw new Error('Backup identity/hash drift.');
    this.#integrity(row.file_name);
  }
  #evidence(row: BackupRow): FileEvidence {
    return { identity: row.file_identity, bytes: row.bytes, sha256: row.sha256 };
  }
  #integrity(name: string): void {
    const db = new DatabaseSync(this.files.file(name), {
      readOnly: true,
      allowExtension: false,
      timeout: 1000,
    });
    try {
      db.exec('PRAGMA query_only=ON');
      const result = db.prepare('PRAGMA integrity_check').all();
      if (result.length !== 1 || Object.values(result[0] ?? {})[0] !== 'ok')
        throw new Error('Backup integrity failed.');
    } finally {
      db.close();
    }
  }
}
