import { sanitizeLogFields } from '../logging/redaction.js';
import type { DatabaseConnection } from '../persistence/database.js';

export interface AuditEventInput {
  readonly occurredAt: string;
  readonly actorId?: string;
  readonly authSessionId?: string;
  readonly operation: string;
  readonly targetType: string;
  readonly targetId?: string;
  readonly outcome: string;
  readonly correlationId: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AuditEvent extends AuditEventInput {
  readonly id: number;
  readonly details: Readonly<Record<string, unknown>>;
}

export class AuditRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  append(input: AuditEventInput): number {
    validateAuditInput(input);
    const details = sanitizeLogFields(input.details ?? {}, {
      maxDepth: 4,
      maxFields: 30,
      maxFieldBytes: 2048,
    });
    const serializedDetails = JSON.stringify(details);
    if (Buffer.byteLength(serializedDetails, 'utf8') > 16_384) {
      throw new Error('Audit details exceed the safe bounded size.');
    }

    this.#database.run(
      `INSERT INTO audit_events (
        occurred_at, actor_id, auth_session_id, operation, target_type,
        target_id, outcome, correlation_id, safe_details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.occurredAt,
      input.actorId ?? null,
      input.authSessionId ?? null,
      input.operation,
      input.targetType,
      input.targetId ?? null,
      input.outcome,
      input.correlationId,
      serializedDetails,
    );
    const row = this.#database.get('SELECT last_insert_rowid() AS id') as { id: number };
    return row.id;
  }

  listAfter(id: number, limit: number): AuditEvent[] {
    if (!Number.isSafeInteger(id) || id < 0) throw new Error('Audit cursor must be non-negative.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('Audit query limit must be between 1 and 500.');
    }
    const rows = this.#database.all(
      `SELECT id, occurred_at, actor_id, auth_session_id, operation, target_type,
              target_id, outcome, correlation_id, safe_details_json
       FROM audit_events WHERE id > ? ORDER BY id LIMIT ?`,
      id,
      limit,
    );
    return rows.map((row) => mapAuditRow(row as AuditRow));
  }
}

interface AuditRow {
  readonly id: number;
  readonly occurred_at: string;
  readonly actor_id: string | null;
  readonly auth_session_id: string | null;
  readonly operation: string;
  readonly target_type: string;
  readonly target_id: string | null;
  readonly outcome: string;
  readonly correlation_id: string;
  readonly safe_details_json: string;
}

function mapAuditRow(row: AuditRow): AuditEvent {
  const optional = {
    ...(row.actor_id === null ? {} : { actorId: row.actor_id }),
    ...(row.auth_session_id === null ? {} : { authSessionId: row.auth_session_id }),
    ...(row.target_id === null ? {} : { targetId: row.target_id }),
  };
  return {
    id: row.id,
    occurredAt: row.occurred_at,
    operation: row.operation,
    targetType: row.target_type,
    outcome: row.outcome,
    correlationId: row.correlation_id,
    details: JSON.parse(row.safe_details_json) as Record<string, unknown>,
    ...optional,
  };
}

function validateAuditInput(input: AuditEventInput): void {
  const bounded = [
    ['operation', input.operation, 128],
    ['targetType', input.targetType, 64],
    ['outcome', input.outcome, 64],
    ['correlationId', input.correlationId, 128],
  ] as const;
  for (const [name, value, maximum] of bounded) {
    if (value.length < 1 || value.length > maximum) throw new Error(`Invalid audit ${name}.`);
  }
  if (!Number.isFinite(Date.parse(input.occurredAt))) throw new Error('Invalid audit timestamp.');
}
