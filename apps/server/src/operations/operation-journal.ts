import { randomUUID } from 'node:crypto';

import type { DatabaseConnection } from '../persistence/database.js';

export type OperationState =
  'prepared' | 'sent' | 'confirmed' | 'failed' | 'unknown' | 'reconciled';

export interface JournalEntry {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly operationType: string;
  readonly targetId: string;
  readonly state: OperationState;
  readonly safeReference?: string;
  readonly version: number;
}

const allowedTransitions: Readonly<Record<OperationState, ReadonlySet<OperationState>>> = {
  prepared: new Set(['sent', 'failed']),
  sent: new Set(['confirmed', 'failed', 'unknown']),
  confirmed: new Set(),
  failed: new Set(),
  unknown: new Set(['reconciled', 'failed']),
  reconciled: new Set(),
};

export class OperationJournal {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  prepare(input: {
    readonly idempotencyKey: string;
    readonly operationType: string;
    readonly targetId: string;
    readonly occurredAt: string;
  }): JournalEntry {
    const existing = this.getByKey(input.idempotencyKey);
    if (existing !== undefined) return existing;
    this.#database.run(
      `INSERT INTO operation_journal (
        id, idempotency_key, operation_type, target_id, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'prepared', ?, ?)`,
      randomUUID(),
      input.idempotencyKey,
      input.operationType,
      input.targetId,
      input.occurredAt,
      input.occurredAt,
    );
    const created = this.getByKey(input.idempotencyKey);
    if (created === undefined) throw new Error('Prepared operation could not be read.');
    return created;
  }

  transition(
    id: string,
    expectedVersion: number,
    to: OperationState,
    occurredAt: string,
    safeReference?: string,
  ): JournalEntry {
    const current = this.get(id);
    if (current === undefined) throw new Error('Operation not found.');
    if (current.version !== expectedVersion) throw new Error('Operation version conflict.');
    if (!allowedTransitions[current.state].has(to)) {
      throw new Error(`Invalid operation transition: ${current.state} to ${to}.`);
    }
    if (safeReference !== undefined && safeReference.length > 512) {
      throw new Error('Safe operation reference is too long.');
    }
    const row = this.#database.get(
      `UPDATE operation_journal
       SET state = ?, safe_reference = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?
       RETURNING *`,
      to,
      safeReference ?? null,
      occurredAt,
      id,
      expectedVersion,
    );
    if (row === undefined) {
      throw new Error('Operation version conflict.');
    }
    const updated = mapEntry(row as JournalRow);
    if (updated.version !== expectedVersion + 1 || updated.state !== to) {
      throw new Error('Operation version conflict.');
    }
    return updated;
  }

  get(id: string): JournalEntry | undefined {
    const row = this.#database.get('SELECT * FROM operation_journal WHERE id = ?', id);
    return row === undefined ? undefined : mapEntry(row as JournalRow);
  }

  getByKey(idempotencyKey: string): JournalEntry | undefined {
    const row = this.#database.get(
      'SELECT * FROM operation_journal WHERE idempotency_key = ?',
      idempotencyKey,
    );
    return row === undefined ? undefined : mapEntry(row as JournalRow);
  }

  getUnresolved(operationType: string, targetId: string): JournalEntry | undefined {
    const row = this.#database.get(
      `SELECT * FROM operation_journal
       WHERE operation_type = ? AND target_id = ? AND state IN ('prepared','sent','unknown')
       ORDER BY created_at, id LIMIT 1`,
      operationType,
      targetId,
    );
    return row === undefined ? undefined : mapEntry(row as JournalRow);
  }

  getUnresolvedByTarget(targetId: string): JournalEntry | undefined {
    const row = this.#database.get(
      `SELECT * FROM operation_journal
       WHERE target_id = ? AND state IN ('prepared','sent','unknown')
       ORDER BY created_at, id LIMIT 1`,
      targetId,
    );
    return row === undefined ? undefined : mapEntry(row as JournalRow);
  }
}

interface JournalRow {
  readonly id: string;
  readonly idempotency_key: string;
  readonly operation_type: string;
  readonly target_id: string;
  readonly state: OperationState;
  readonly safe_reference: string | null;
  readonly version: number;
}

function mapEntry(row: JournalRow): JournalEntry {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    operationType: row.operation_type,
    targetId: row.target_id,
    state: row.state,
    version: row.version,
    ...(row.safe_reference === null ? {} : { safeReference: row.safe_reference }),
  };
}
