import type { ProcessIdentity, UnattendedWorkerProtocolMessage } from '@agent-control-center/core';
import { parseUnattendedWorkerProtocol } from '@agent-control-center/core';

import type { DatabaseConnection } from '../persistence/database.js';

export type UnattendedWorkerState = 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown';

export interface UnattendedWorkerRecord {
  readonly workerSessionId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly modelId: string;
  readonly attempt: number;
  readonly startIdempotencyKey: string;
  readonly state: UnattendedWorkerState;
  readonly runtimeId?: string;
  readonly processIdentity?: ProcessIdentity;
  readonly nativeSessionId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface UnattendedWorkerReceipt {
  readonly sequence: number;
  readonly receivedAt: string;
  readonly message: UnattendedWorkerProtocolMessage;
}

export class UnattendedWorkerRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  prepare(input: {
    readonly workerSessionId: string;
    readonly taskId: string;
    readonly projectId: string;
    readonly modelId: string;
    readonly attempt: number;
    readonly startIdempotencyKey: string;
    readonly occurredAt: string;
  }): UnattendedWorkerRecord {
    validateIdentity(input.workerSessionId, 'worker session identity', 16);
    validateIdentity(input.taskId, 'task identity', 1);
    validateIdentity(input.projectId, 'project identity', 1);
    validateModelId(input.modelId);
    validateIdentity(input.startIdempotencyKey, 'start idempotency key', 16, 256);
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) {
      throw new Error('Unattended worker attempt is invalid.');
    }
    validateTimestamp(input.occurredAt);
    const existing = this.getByStartKey(input.startIdempotencyKey);
    if (existing !== undefined) return existing;
    this.#database.run(
      `INSERT INTO unattended_workers (
         worker_session_id, task_id, project_id, model_id, attempt, start_idempotency_key,
         state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      input.workerSessionId,
      input.taskId,
      input.projectId,
      input.modelId,
      input.attempt,
      input.startIdempotencyKey,
      input.occurredAt,
      input.occurredAt,
    );
    return this.#getRequired(input.workerSessionId);
  }

  attachNativeSession(input: {
    readonly workerSessionId: string;
    readonly expectedVersion: number;
    readonly runtimeId: string;
    readonly processIdentity: ProcessIdentity;
    readonly nativeSessionId: string;
    readonly occurredAt: string;
  }): UnattendedWorkerRecord {
    validateIdentity(input.nativeSessionId, 'native session identity', 1, 256);
    return this.#update(input.workerSessionId, input.expectedVersion, input.occurredAt, () => {
      this.#database.run(
        `UPDATE unattended_workers
         SET native_session_id = ?, updated_at = ?, version = version + 1
         WHERE worker_session_id = ? AND version = ? AND state = 'starting'
           AND runtime_id = ? AND process_identity_json = ?`,
        input.nativeSessionId,
        input.occurredAt,
        input.workerSessionId,
        input.expectedVersion,
        input.runtimeId,
        JSON.stringify(input.processIdentity),
      );
    });
  }

  confirmRunning(
    workerSessionId: string,
    expectedVersion: number,
    occurredAt: string,
  ): UnattendedWorkerRecord {
    return this.#update(workerSessionId, expectedVersion, occurredAt, () => {
      this.#database.run(
        `UPDATE unattended_workers SET state = 'running', updated_at = ?, version = version + 1
         WHERE worker_session_id = ? AND version = ? AND state = 'starting'
           AND runtime_id IS NOT NULL AND process_identity_json IS NOT NULL
           AND native_session_id IS NOT NULL`,
        occurredAt,
        workerSessionId,
        expectedVersion,
      );
    });
  }

  attachRuntime(input: {
    readonly workerSessionId: string;
    readonly expectedVersion: number;
    readonly runtimeId: string;
    readonly processIdentity: ProcessIdentity;
    readonly occurredAt: string;
  }): UnattendedWorkerRecord {
    validateIdentity(input.runtimeId, 'runtime identity', 16);
    validateProcessIdentity(input.processIdentity);
    return this.#update(input.workerSessionId, input.expectedVersion, input.occurredAt, () => {
      this.#database.run(
        `UPDATE unattended_workers
         SET runtime_id = ?, process_identity_json = ?, updated_at = ?, version = version + 1
         WHERE worker_session_id = ? AND version = ? AND state = 'starting'
           AND runtime_id IS NULL AND process_identity_json IS NULL`,
        input.runtimeId,
        JSON.stringify(input.processIdentity),
        input.occurredAt,
        input.workerSessionId,
        input.expectedVersion,
      );
    });
  }

  markState(
    workerSessionId: string,
    expectedVersion: number,
    state: UnattendedWorkerState,
    occurredAt: string,
  ): UnattendedWorkerRecord {
    return this.#update(workerSessionId, expectedVersion, occurredAt, () => {
      this.#database.run(
        `UPDATE unattended_workers SET state = ?, updated_at = ?, version = version + 1
         WHERE worker_session_id = ? AND version = ?`,
        state,
        occurredAt,
        workerSessionId,
        expectedVersion,
      );
    });
  }

  appendReceipt(input: {
    readonly workerSessionId: string;
    readonly sequence: number;
    readonly message: unknown;
    readonly receivedAt: string;
  }): UnattendedWorkerReceipt {
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
      throw new Error('Unattended worker receipt sequence is invalid.');
    }
    validateTimestamp(input.receivedAt);
    const worker = this.#getRequired(input.workerSessionId);
    if (worker.state !== 'running') throw new Error('Unattended worker is not accepting receipts.');
    const message = parseUnattendedWorkerProtocol(input.message, worker.taskId);
    const messageJson = JSON.stringify(message);
    if (Buffer.byteLength(messageJson, 'utf8') > 262_144) {
      throw new Error('Unattended worker receipt exceeds the bounded size.');
    }
    this.#database.run(
      `INSERT INTO unattended_worker_receipts (
         worker_session_id, sequence, message_json, received_at
       ) VALUES (?, ?, ?, ?)`,
      worker.workerSessionId,
      input.sequence,
      messageJson,
      input.receivedAt,
    );
    return { sequence: input.sequence, receivedAt: input.receivedAt, message };
  }

  latestReceipt(workerSessionId: string): UnattendedWorkerReceipt | undefined {
    const worker = this.#getRequired(workerSessionId);
    const row = this.#database.get(
      `SELECT sequence, message_json, received_at FROM unattended_worker_receipts
       WHERE worker_session_id = ? ORDER BY sequence DESC LIMIT 1`,
      workerSessionId,
    ) as ReceiptRow | undefined;
    if (row === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(row.message_json) as unknown;
    } catch (error) {
      throw new Error('Stored unattended worker receipt is invalid.', { cause: error });
    }
    return {
      sequence: row.sequence,
      receivedAt: row.received_at,
      message: parseUnattendedWorkerProtocol(value, worker.taskId),
    };
  }

  get(workerSessionId: string): UnattendedWorkerRecord | undefined {
    const row = this.#database.get(
      'SELECT * FROM unattended_workers WHERE worker_session_id = ?',
      workerSessionId,
    );
    return row === undefined ? undefined : mapWorker(row as WorkerRow);
  }

  getByStartKey(startIdempotencyKey: string): UnattendedWorkerRecord | undefined {
    const row = this.#database.get(
      'SELECT * FROM unattended_workers WHERE start_idempotency_key = ?',
      startIdempotencyKey,
    );
    return row === undefined ? undefined : mapWorker(row as WorkerRow);
  }

  getByTaskAttempt(taskId: string, attempt: number): UnattendedWorkerRecord | undefined {
    const row = this.#database.get(
      'SELECT * FROM unattended_workers WHERE task_id = ? AND attempt = ?',
      taskId,
      attempt,
    );
    return row === undefined ? undefined : mapWorker(row as WorkerRow);
  }

  #getRequired(workerSessionId: string): UnattendedWorkerRecord {
    const worker = this.get(workerSessionId);
    if (worker === undefined) throw new Error('Unattended worker was not found.');
    return worker;
  }

  #update(
    workerSessionId: string,
    expectedVersion: number,
    occurredAt: string,
    update: () => void,
  ): UnattendedWorkerRecord {
    validateTimestamp(occurredAt);
    const current = this.#getRequired(workerSessionId);
    if (current.version !== expectedVersion) throw new Error('Unattended worker version conflict.');
    update();
    const updated = this.#getRequired(workerSessionId);
    if (updated.version !== expectedVersion + 1) {
      throw new Error('Unattended worker version conflict.');
    }
    return updated;
  }
}

interface WorkerRow {
  readonly worker_session_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly model_id: string;
  readonly attempt: number;
  readonly start_idempotency_key: string;
  readonly state: UnattendedWorkerState;
  readonly runtime_id: string | null;
  readonly process_identity_json: string | null;
  readonly native_session_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly version: number;
}

interface ReceiptRow {
  readonly sequence: number;
  readonly message_json: string;
  readonly received_at: string;
}

function mapWorker(row: WorkerRow): UnattendedWorkerRecord {
  const processIdentity = parseProcessIdentity(row.process_identity_json);
  if ((row.runtime_id === null) !== (processIdentity === undefined)) {
    throw new Error('Stored unattended worker process identity is invalid.');
  }
  return {
    workerSessionId: row.worker_session_id,
    taskId: row.task_id,
    projectId: row.project_id,
    modelId: row.model_id,
    attempt: row.attempt,
    startIdempotencyKey: row.start_idempotency_key,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    ...(row.runtime_id === null ? {} : { runtimeId: row.runtime_id }),
    ...(processIdentity === undefined ? {} : { processIdentity }),
    ...(row.native_session_id === null ? {} : { nativeSessionId: row.native_session_id }),
  };
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error('Stored unattended worker identity is invalid.', { cause: error });
  }
}

function parseProcessIdentity(value: string | null): ProcessIdentity | undefined {
  if (value === null) return undefined;
  const parsed = parseJson(value);
  validateProcessIdentity(parsed);
  return parsed;
}

function validateProcessIdentity(value: unknown): asserts value is ProcessIdentity {
  const identity = value as Partial<ProcessIdentity>;
  const pid = identity.pid;
  if (
    typeof value !== 'object' ||
    value === null ||
    !Number.isSafeInteger(pid) ||
    typeof pid !== 'number' ||
    pid < 1 ||
    typeof identity.startTime !== 'string' ||
    !Number.isFinite(Date.parse(identity.startTime)) ||
    typeof identity.executablePath !== 'string' ||
    identity.executablePath.length < 1 ||
    identity.executablePath.includes('\0') ||
    typeof identity.runtimeNonce !== 'string' ||
    identity.runtimeNonce.length < 16 ||
    identity.runtimeNonce.length > 128
  ) {
    throw new Error('Unattended worker process identity is invalid.');
  }
}

function validateIdentity(value: string, label: string, minimum: number, maximum = 128): void {
  if (value.length < minimum || value.length > maximum || value.includes('\0')) {
    throw new Error(`Unattended worker ${label} is invalid.`);
  }
}

function validateModelId(value: string): void {
  if (value.length < 1 || value.length > 200 || !/^[a-zA-Z0-9._:/-]+$/u.test(value)) {
    throw new Error('Unattended worker model identity is invalid.');
  }
}

function validateTimestamp(value: string): void {
  if (!Number.isFinite(Date.parse(value)))
    throw new Error('Unattended worker timestamp is invalid.');
}
