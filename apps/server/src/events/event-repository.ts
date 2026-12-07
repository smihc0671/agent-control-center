import { sanitizeLogFields } from '../logging/redaction.js';
import type { DatabaseConnection } from '../persistence/database.js';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error';
export type EventSensitivity = 'public' | 'operational' | 'sensitive';
export type SourceTimeProvenance = 'trusted' | 'untrusted' | 'absent';

export interface NormalizedEventInput {
  readonly sessionId: string;
  readonly type: string;
  readonly level: EventLevel;
  readonly sensitivity: EventSensitivity;
  readonly retentionClass: string;
  readonly ingestedAt: string;
  readonly sourceAt?: string;
  readonly sourceTimeProvenance: SourceTimeProvenance;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface StoredEvent extends NormalizedEventInput {
  readonly globalSequence: number;
  readonly sessionSequence: number;
}

export class EventRepository {
  readonly #database: DatabaseConnection;
  #onAppend: (event: StoredEvent) => void;

  constructor(
    database: DatabaseConnection,
    onAppend: (event: StoredEvent) => void = () => undefined,
  ) {
    this.#database = database;
    this.#onAppend = onAppend;
  }

  setAppendListener(listener: (event: StoredEvent) => void): void {
    this.#onAppend = listener;
  }

  append(input: NormalizedEventInput): StoredEvent {
    validateEvent(input);
    const event = this.#database.transaction(() => {
      this.#database.run(
        'UPDATE managed_sessions SET content_redacted_at = NULL WHERE id = ?',
        input.sessionId,
      );
      this.#database.run(
        `INSERT INTO session_event_sequences (session_id, sequence) VALUES (?, 1)
         ON CONFLICT(session_id) DO UPDATE SET sequence = sequence + 1`,
        input.sessionId,
      );
      const sessionSequence = (
        this.#database.get(
          'SELECT sequence FROM session_event_sequences WHERE session_id = ?',
          input.sessionId,
        ) as { sequence: number }
      ).sequence;
      const payloadJson = JSON.stringify(
        sanitizeLogFields(input.payload, { maxDepth: 6, maxFields: 100, maxFieldBytes: 8192 }),
      );
      if (Buffer.byteLength(payloadJson, 'utf8') > 65_536) {
        throw new Error('Normalized event payload exceeds the bounded size.');
      }
      this.#database.run(
        `INSERT INTO events (
          session_id, session_sequence, type, level, sensitivity, retention_class,
          ingested_at, source_at, source_time_provenance, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.sessionId,
        sessionSequence,
        input.type,
        input.level,
        input.sensitivity,
        input.retentionClass,
        input.ingestedAt,
        input.sourceAt ?? null,
        input.sourceTimeProvenance,
        payloadJson,
      );
      const globalSequence = (
        this.#database.get('SELECT last_insert_rowid() AS sequence') as { sequence: number }
      ).sequence;
      return { ...input, globalSequence, sessionSequence };
    });
    this.#onAppend(event);
    return event;
  }

  listAfter(globalSequence: number, limit: number): StoredEvent[] {
    if (!Number.isSafeInteger(globalSequence) || globalSequence < 0)
      throw new Error('Invalid event cursor.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('Invalid event limit.');
    return this.#database
      .all(
        'SELECT * FROM events WHERE global_sequence > ? ORDER BY global_sequence LIMIT ?',
        globalSequence,
        limit,
      )
      .map((row) => mapEvent(row as EventRow));
  }

  bounds(): { oldest: number | undefined; highWater: number } {
    const row = this.#database.get(
      `SELECT
         (SELECT min(global_sequence) FROM events) AS oldest,
         (SELECT seq FROM sqlite_sequence WHERE name = 'events') AS high_water`,
    ) as { oldest: number | null; high_water: number | null };
    return {
      oldest: row.oldest ?? undefined,
      highWater: row.high_water ?? 0,
    };
  }

  cleanup(input: {
    readonly retentionClass: string;
    readonly before: string;
    readonly maximumBytes: number;
  }): number {
    let removed = 0;
    const expired = this.#database.all(
      'SELECT global_sequence FROM events WHERE retention_class = ? AND ingested_at < ? ORDER BY global_sequence',
      input.retentionClass,
      input.before,
    ) as { global_sequence: number }[];
    for (const event of expired) {
      this.#database.run('DELETE FROM events WHERE global_sequence = ?', event.global_sequence);
      removed += 1;
    }
    let bytes = (
      this.#database.get(
        'SELECT COALESCE(sum(length(payload_json)), 0) AS bytes FROM events WHERE retention_class = ?',
        input.retentionClass,
      ) as { bytes: number }
    ).bytes;
    const oldest = this.#database.all(
      'SELECT global_sequence, length(payload_json) AS bytes FROM events WHERE retention_class = ? ORDER BY global_sequence',
      input.retentionClass,
    ) as { global_sequence: number; bytes: number }[];
    for (const event of oldest) {
      if (bytes <= input.maximumBytes) break;
      this.#database.run('DELETE FROM events WHERE global_sequence = ?', event.global_sequence);
      bytes -= event.bytes;
      removed += 1;
    }
    return removed;
  }
}

interface EventRow {
  global_sequence: number;
  session_id: string;
  session_sequence: number;
  type: string;
  level: EventLevel;
  sensitivity: EventSensitivity;
  retention_class: string;
  ingested_at: string;
  source_at: string | null;
  source_time_provenance: SourceTimeProvenance;
  payload_json: string;
}

function mapEvent(row: EventRow): StoredEvent {
  return {
    globalSequence: row.global_sequence,
    sessionId: row.session_id,
    sessionSequence: row.session_sequence,
    type: row.type,
    level: row.level,
    sensitivity: row.sensitivity,
    retentionClass: row.retention_class,
    ingestedAt: row.ingested_at,
    sourceTimeProvenance: row.source_time_provenance,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    ...(row.source_at === null ? {} : { sourceAt: row.source_at }),
  };
}

function validateEvent(input: NormalizedEventInput): void {
  if (input.sessionId.length < 1 || input.sessionId.length > 128)
    throw new Error('Invalid event session.');
  if (input.type.length < 1 || input.type.length > 128) throw new Error('Invalid event type.');
  if (!Number.isFinite(Date.parse(input.ingestedAt)))
    throw new Error('Invalid ingestion timestamp.');
  if (input.sourceTimeProvenance === 'absent' && input.sourceAt !== undefined) {
    throw new Error('Absent source time cannot include a source timestamp.');
  }
  if (input.sourceTimeProvenance !== 'absent' && input.sourceAt === undefined) {
    throw new Error('Source timestamp provenance requires a source timestamp.');
  }
}
