import type { DatabaseConnection } from '../persistence/database.js';

export type PromptOutcomeState =
  'prepared' | 'accepted' | 'running' | 'completed' | 'failed' | 'unknown';
export type PromptOutcomeErrorCode = 'native_session_error' | 'prompt_delivery_failed';

export interface PromptOutcomeRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly state: PromptOutcomeState;
  readonly errorCode?: PromptOutcomeErrorCode;
  readonly nativeUserMessageId?: string;
  readonly nativeAssistantMessageId?: string;
  readonly createdAt: string;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
  readonly failedAt?: string;
  readonly updatedAt: string;
  readonly version: number;
}

export class PromptOutcomeRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  create(input: {
    readonly id: string;
    readonly sessionId: string;
    readonly occurredAt: string;
  }): PromptOutcomeRecord {
    this.#database.run(
      `INSERT INTO prompt_outcomes (
        id, session_id, state, created_at, updated_at
      ) VALUES (?, ?, 'prepared', ?, ?)`,
      input.id,
      input.sessionId,
      input.occurredAt,
      input.occurredAt,
    );
    const created = this.get(input.id);
    if (created === undefined) throw new Error('Prompt outcome could not be read.');
    return created;
  }

  markAccepted(id: string, occurredAt: string): PromptOutcomeRecord {
    this.#database.run(
      `UPDATE prompt_outcomes
       SET state = CASE WHEN state = 'prepared' THEN 'accepted' ELSE state END,
           accepted_at = COALESCE(accepted_at, ?), updated_at = ?, version = version + 1
       WHERE id = ? AND state IN ('prepared','running','completed','failed')`,
      occurredAt,
      occurredAt,
      id,
    );
    return this.#required(id);
  }

  markDeliveryFailure(
    id: string,
    outcome: 'failed' | 'unknown',
    occurredAt: string,
  ): PromptOutcomeRecord {
    if (outcome === 'failed') {
      this.#database.run(
        `UPDATE prompt_outcomes
         SET state = 'failed', error_code = 'prompt_delivery_failed', failed_at = ?,
             updated_at = ?, version = version + 1
         WHERE id = ? AND state = 'prepared'`,
        occurredAt,
        occurredAt,
        id,
      );
    } else {
      this.#database.run(
        `UPDATE prompt_outcomes
         SET state = 'unknown', updated_at = ?, version = version + 1
         WHERE id = ? AND state = 'prepared'`,
        occurredAt,
        id,
      );
    }
    return this.#required(id);
  }

  recordActivity(
    sessionId: string,
    occurredAt: string,
    message?: { readonly id: string; readonly role: 'user' | 'assistant' },
  ): PromptOutcomeRecord | undefined {
    const active = this.#latestActive(sessionId);
    if (active === undefined) return undefined;
    this.#database.run(
      `UPDATE prompt_outcomes
       SET state = 'running',
           native_user_message_id = COALESCE(native_user_message_id, ?),
           native_assistant_message_id = COALESCE(native_assistant_message_id, ?),
           updated_at = ?, version = version + 1
       WHERE id = ? AND state IN ('prepared','accepted','running','unknown')`,
      message?.role === 'user' ? message.id : null,
      message?.role === 'assistant' ? message.id : null,
      occurredAt,
      active.id,
    );
    return this.get(active.id);
  }

  recordNativeFailure(sessionId: string, occurredAt: string): PromptOutcomeRecord | undefined {
    const active = this.#latestActive(sessionId);
    if (active === undefined) return undefined;
    this.#database.run(
      `UPDATE prompt_outcomes
       SET state = 'failed', error_code = 'native_session_error', failed_at = ?,
           updated_at = ?, version = version + 1
       WHERE id = ? AND state = 'running' AND native_user_message_id IS NOT NULL`,
      occurredAt,
      occurredAt,
      active.id,
    );
    return this.get(active.id);
  }

  recordIdle(sessionId: string, occurredAt: string): PromptOutcomeRecord | undefined {
    const active = this.#latestActive(sessionId);
    if (
      active === undefined ||
      active.state !== 'running' ||
      active.nativeAssistantMessageId === undefined
    ) {
      return active;
    }
    this.#database.run(
      `UPDATE prompt_outcomes
       SET state = 'completed', completed_at = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND state = 'running'`,
      occurredAt,
      occurredAt,
      active.id,
    );
    return this.get(active.id);
  }

  get(id: string): PromptOutcomeRecord | undefined {
    const row = this.#database.get('SELECT * FROM prompt_outcomes WHERE id = ?', id);
    return row === undefined ? undefined : mapRecord(row as PromptOutcomeRow);
  }

  getLatest(sessionId: string): PromptOutcomeRecord | undefined {
    const row = this.#database.get(
      `SELECT * FROM prompt_outcomes
       WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      sessionId,
    );
    return row === undefined ? undefined : mapRecord(row as PromptOutcomeRow);
  }

  failAfterRuntimeExit(id: string, occurredAt: string): PromptOutcomeRecord {
    this.#database.run(
      `UPDATE prompt_outcomes
       SET state = 'failed', error_code = 'native_session_error', failed_at = ?,
           updated_at = ?, version = version + 1
       WHERE id = ? AND state IN ('prepared','accepted','running','unknown')`,
      occurredAt,
      occurredAt,
      id,
    );
    return this.#required(id);
  }

  #latestActive(sessionId: string): PromptOutcomeRecord | undefined {
    const row = this.#database.get(
      `SELECT * FROM prompt_outcomes
       WHERE session_id = ? AND state IN ('prepared','accepted','running','unknown')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      sessionId,
    );
    return row === undefined ? undefined : mapRecord(row as PromptOutcomeRow);
  }

  #required(id: string): PromptOutcomeRecord {
    const result = this.get(id);
    if (result === undefined) throw new Error('Prompt outcome was not found.');
    return result;
  }
}

interface PromptOutcomeRow {
  readonly id: string;
  readonly session_id: string;
  readonly state: PromptOutcomeState;
  readonly error_code: PromptOutcomeErrorCode | null;
  readonly native_user_message_id: string | null;
  readonly native_assistant_message_id: string | null;
  readonly created_at: string;
  readonly accepted_at: string | null;
  readonly completed_at: string | null;
  readonly failed_at: string | null;
  readonly updated_at: string;
  readonly version: number;
}

function mapRecord(row: PromptOutcomeRow): PromptOutcomeRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.native_user_message_id === null
      ? {}
      : { nativeUserMessageId: row.native_user_message_id }),
    ...(row.native_assistant_message_id === null
      ? {}
      : { nativeAssistantMessageId: row.native_assistant_message_id }),
    ...(row.accepted_at === null ? {} : { acceptedAt: row.accepted_at }),
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
    ...(row.failed_at === null ? {} : { failedAt: row.failed_at }),
  };
}
