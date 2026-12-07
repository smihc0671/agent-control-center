import type {
  ProcessIdentity,
  SessionControlStatus,
  SessionState,
} from '@agent-control-center/core';

import type { DatabaseConnection } from '../persistence/database.js';

export interface SessionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly adapterType: string;
  readonly state: SessionState;
  readonly controlStatus: SessionControlStatus;
  readonly modelId?: string;
  readonly startedByUserId?: string;
  readonly startedByUsername?: string;
  readonly nativeSessionId?: string;
  readonly processIdentity?: ProcessIdentity;
  readonly retryCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export class SessionRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  create(input: {
    readonly id: string;
    readonly projectId: string;
    readonly adapterType: string;
    readonly modelId?: string;
    readonly startedByUserId?: string;
    readonly occurredAt: string;
  }): SessionRecord {
    if (input.modelId !== undefined) validateModelId(input.modelId);
    this.#database.run(
      `INSERT INTO managed_sessions (
        id, project_id, adapter_type, model_id, started_by_user_id,
        state, control_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'starting', 'normal', ?, ?)`,
      input.id,
      input.projectId,
      input.adapterType,
      input.modelId ?? null,
      input.startedByUserId ?? null,
      input.occurredAt,
      input.occurredAt,
    );
    const created = this.get(input.id);
    if (created === undefined) throw new Error('Created session could not be read.');
    return created;
  }

  get(id: string): SessionRecord | undefined {
    const row = this.#database.get(
      `SELECT s.*, u.username AS started_by_username FROM managed_sessions s
       LEFT JOIN users u ON u.id = s.started_by_user_id WHERE s.id = ?`,
      id,
    );
    return row === undefined ? undefined : mapSession(row as SessionRow);
  }

  listLive(): SessionRecord[] {
    return this.#database
      .all(
        `SELECT s.*, u.username AS started_by_username FROM managed_sessions s
         LEFT JOIN users u ON u.id = s.started_by_user_id
         WHERE s.state IN ('starting','running','waiting','waiting_for_approval','paused')
         ORDER BY s.created_at, s.id`,
      )
      .map((row) => mapSession(row as SessionRow));
  }

  list(): SessionRecord[] {
    return this.#database
      .all(
        `SELECT s.*, u.username AS started_by_username FROM managed_sessions s
         LEFT JOIN users u ON u.id = s.started_by_user_id ORDER BY s.created_at DESC, s.id`,
      )
      .map((row) => mapSession(row as SessionRow));
  }

  updateState(
    id: string,
    expectedVersion: number,
    state: SessionState,
    controlStatus: SessionControlStatus,
    occurredAt: string,
  ): SessionRecord | undefined {
    this.#database.run(
      `UPDATE managed_sessions
       SET state = ?, control_status = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?`,
      state,
      controlStatus,
      occurredAt,
      id,
      expectedVersion,
    );
    const updated = this.get(id);
    return updated?.version === expectedVersion + 1 ? updated : undefined;
  }

  updateControlStatus(
    id: string,
    expectedVersion: number,
    controlStatus: SessionControlStatus,
    occurredAt: string,
  ): SessionRecord | undefined {
    const row = this.#database.get(
      `UPDATE managed_sessions
       SET control_status = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?
       RETURNING *`,
      controlStatus,
      occurredAt,
      id,
      expectedVersion,
    );
    return row === undefined ? undefined : mapSession(row as SessionRow);
  }

  setProcessIdentity(
    id: string,
    expectedVersion: number,
    identity: ProcessIdentity,
    occurredAt: string,
  ): SessionRecord | undefined {
    validateProcessIdentity(identity);
    const row = this.#database.get(
      `UPDATE managed_sessions
       SET process_identity_json = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?
       RETURNING *`,
      JSON.stringify(identity),
      occurredAt,
      id,
      expectedVersion,
    );
    return row === undefined ? undefined : mapSession(row as SessionRow);
  }

  setRuntimeIdentity(
    id: string,
    expectedVersion: number,
    identity: ProcessIdentity,
    nativeSessionId: string,
    occurredAt: string,
  ): SessionRecord | undefined {
    validateProcessIdentity(identity);
    if (
      nativeSessionId.length < 1 ||
      nativeSessionId.length > 256 ||
      nativeSessionId.includes('\0')
    ) {
      throw new Error('Native session identity is invalid.');
    }
    const row = this.#database.get(
      `UPDATE managed_sessions
       SET process_identity_json = ?, native_session_id = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?
       RETURNING *`,
      JSON.stringify(identity),
      nativeSessionId,
      occurredAt,
      id,
      expectedVersion,
    );
    return row === undefined ? undefined : mapSession(row as SessionRow);
  }
}

interface SessionRow {
  readonly id: string;
  readonly project_id: string;
  readonly adapter_type: string;
  readonly state: SessionState;
  readonly control_status: SessionControlStatus;
  readonly model_id: string | null;
  readonly started_by_user_id: string | null;
  readonly started_by_username: string | null;
  readonly native_session_id: string | null;
  readonly process_identity_json: string | null;
  readonly retry_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly version: number;
}

function mapSession(row: SessionRow): SessionRecord {
  const processIdentity =
    row.process_identity_json === null
      ? undefined
      : parseProcessIdentity(row.process_identity_json);
  return {
    id: row.id,
    projectId: row.project_id,
    adapterType: row.adapter_type,
    state: row.state,
    controlStatus: row.control_status,
    ...(row.model_id === null ? {} : { modelId: validatedModelId(row.model_id) }),
    ...(row.started_by_user_id === null ? {} : { startedByUserId: row.started_by_user_id }),
    ...(row.started_by_username === null ? {} : { startedByUsername: row.started_by_username }),
    retryCount: row.retry_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    ...(row.native_session_id === null ? {} : { nativeSessionId: row.native_session_id }),
    ...(processIdentity === undefined ? {} : { processIdentity }),
  };
}

function validatedModelId(value: string): string {
  validateModelId(value);
  return value;
}

function validateModelId(value: string): void {
  if (value.length < 1 || value.length > 200 || !/^[A-Za-z0-9._:/-]+$/u.test(value)) {
    throw new Error('Session model identity is invalid.');
  }
}

function parseProcessIdentity(value: string): ProcessIdentity {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error('Stored process identity is invalid.', { cause: error });
  }
  validateProcessIdentity(parsed);
  return parsed;
}

function validateProcessIdentity(value: unknown): asserts value is ProcessIdentity {
  const identity = value as ProcessIdentity;
  if (
    typeof value !== 'object' ||
    value === null ||
    !Number.isSafeInteger(identity.pid) ||
    identity.pid <= 0 ||
    identity.pid > 0xffff_ffff ||
    typeof identity.startTime !== 'string' ||
    identity.startTime.length > 64 ||
    !Number.isFinite(Date.parse(identity.startTime)) ||
    typeof identity.executablePath !== 'string' ||
    identity.executablePath.length === 0 ||
    identity.executablePath.length > 32_767 ||
    identity.executablePath.includes('\0') ||
    typeof identity.runtimeNonce !== 'string' ||
    identity.runtimeNonce.length < 16 ||
    identity.runtimeNonce.length > 128 ||
    identity.runtimeNonce.includes('\0')
  ) {
    throw new Error('Process identity is invalid.');
  }
}
