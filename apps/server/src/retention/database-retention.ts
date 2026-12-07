import type { AppConfig } from '../config.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { DeleteSessionService, DeleteSessionError } from '../sessions/delete-session-service.js';
import type { ProcessSupervisor } from '../sessions/process-supervisor.js';
import { randomUUID } from 'node:crypto';

const batch = 500;
/** Recovery is authoritative: a racy idle observation never authorizes process control. */
export function recoveryQuiescent(db: DatabaseConnection): boolean {
  return (
    db.get(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM work_leases) OR
    EXISTS (SELECT 1 FROM operation_journal WHERE state IN ('prepared','sent','unknown')) OR
    EXISTS (SELECT 1 FROM managed_sessions WHERE state NOT IN ('stopped','failed','completed') OR control_status <> 'normal') OR
    EXISTS (SELECT 1 FROM approvals WHERE state = 'pending' OR native_delivery = 'unknown') OR
    EXISTS (SELECT 1 FROM prompt_outcomes WHERE state NOT IN ('completed','failed')) OR
    EXISTS (SELECT 1 FROM session_rotation_runs WHERE state <> 'stopped') OR
    EXISTS (SELECT 1 FROM unattended_tasks WHERE state NOT IN ('completed','failed','cancelled')) OR
    EXISTS (SELECT 1 FROM unattended_workers WHERE state <> 'stopped')`) === undefined
  );
}

export class DatabaseRetention {
  readonly #db: DatabaseConnection;
  readonly #policy: AppConfig['retention'];
  readonly #supervisor: Pick<ProcessSupervisor, 'owns' | 'canUnlockExecution'>;
  readonly #deleter: DeleteSessionService;
  readonly #revokeStream: (id: string) => void;
  constructor(
    db: DatabaseConnection,
    policy: AppConfig['retention'],
    dependencies: {
      readonly supervisor: Pick<ProcessSupervisor, 'owns' | 'canUnlockExecution'>;
      readonly quiesce?: (id: string) => Promise<void>;
      readonly revokeStream?: (id: string) => void;
    },
  ) {
    this.#db = db;
    this.#policy = policy;
    this.#supervisor = dependencies.supervisor;
    this.#deleter = new DeleteSessionService(db, dependencies);
    this.#revokeStream = dependencies.revokeStream ?? (() => undefined);
  }
  async run(now: Date): Promise<{ removed: number; activityBytes: number; auditBytes: number }> {
    const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const db = this.#db;
    let removed = 0;
    const auth = db.transaction(() => {
      const rows = db.all(
        `SELECT id FROM auth_sessions WHERE revoked_at < ? OR idle_expires_at < ? OR absolute_expires_at < ? LIMIT ?`,
        before(this.#policy.metadataDays),
        before(this.#policy.metadataDays),
        before(this.#policy.metadataDays),
        batch,
      ) as { id: string }[];
      for (const row of rows) db.run('DELETE FROM auth_sessions WHERE id = ?', row.id);
      return rows;
    });
    for (const row of auth) this.#revokeStream(row.id);
    removed += auth.length;
    if (this.#canPrune()) {
      removed += db.transaction(() => {
        if (!this.#canPrune()) return 0;
        let count = this.#trim(
          'events',
          'global_sequence',
          'ingested_at',
          'length(CAST(payload_json AS BLOB))',
          before(this.#policy.activityDays),
          this.#policy.activityBytes,
        );
        // Incident audit remains protected while the safety latch is locked.
        const locked =
          (db.get('SELECT locked FROM safety_latch WHERE singleton = 1') as { locked: number })
            .locked === 1;
        count += this.#trim(
          'audit_events',
          'id',
          'occurred_at',
          'length(CAST(safe_details_json AS BLOB)) + 256',
          before(this.#policy.auditDays),
          this.#policy.auditBytes,
          locked ? "operation NOT LIKE 'emergency.%'" : '1',
        );
        db.run(
          `UPDATE managed_sessions SET content_redacted_at = ? WHERE id IN (
          SELECT s.id FROM managed_sessions s WHERE s.content_redacted_at IS NULL AND s.state IN ('stopped','failed','completed')
          AND s.control_status = 'normal' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id) LIMIT ?)`,
          now.toISOString(),
          batch,
        );
        return count;
      });
      const sessions = db.all(
        `SELECT id, project_id, version FROM managed_sessions s WHERE content_redacted_at < ?
        AND state IN ('stopped','failed','completed') AND control_status = 'normal'
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id) LIMIT ?`,
        before(this.#policy.metadataDays),
        batch,
      ) as { id: string; project_id: string; version: number }[];
      for (const row of sessions) {
        if (!this.#canPrune()) break;
        try {
          await this.#deleter.delete({
            sessionId: row.id,
            projectId: row.project_id,
            expectedVersion: row.version,
            authSessionId: 'retention_system',
            actorId: 'system_retention',
            correlationId: randomUUID(),
            authorize: () =>
              this.#canPrune() && this.#sessionExpired(row.id, before(this.#policy.metadataDays)),
          });
          removed++;
        } catch (cause) {
          if (!(cause instanceof DeleteSessionError) || cause.code === 'service_unavailable')
            throw cause;
          // A newly protected/referenced or concurrently changed session is retained.
        }
      }
    }
    return {
      removed,
      activityBytes: this.#bytes('events', 'length(CAST(payload_json AS BLOB))'),
      auditBytes: this.#bytes('audit_events', 'length(CAST(safe_details_json AS BLOB)) + 256'),
    };
  }
  #canPrune() {
    return this.#supervisor.canUnlockExecution() && recoveryQuiescent(this.#db);
  }
  #sessionExpired(id: string, cutoff: string): boolean {
    return (
      this.#db.get(
        `SELECT 1 FROM managed_sessions s WHERE s.id = ? AND s.content_redacted_at < ?
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id)`,
        id,
        cutoff,
      ) !== undefined
    );
  }
  #bytes(table: string, expression: string): number {
    return (
      this.#db.get(`SELECT COALESCE(sum(${expression}),0) AS bytes FROM ${table}`) as {
        bytes: number;
      }
    ).bytes;
  }
  #trim(
    table: string,
    key: string,
    time: string,
    expression: string,
    cutoff: string,
    maximum: number,
    eligible = '1',
  ): number {
    // Identifiers/expressions are fixed first-party constants, never browser or persisted input.
    let bytes = this.#bytes(table, expression),
      removed = 0;
    const rows = this.#db.all(
      `SELECT ${key} AS id, ${time} AS at, ${expression} AS bytes FROM ${table} WHERE (${eligible}) AND ${time} < ? ORDER BY ${time},${key} LIMIT ?`,
      cutoff,
      batch,
    ) as { id: number; at: string; bytes: number }[];
    for (const row of rows) {
      this.#db.run(`DELETE FROM ${table} WHERE ${key} = ?`, row.id);
      bytes -= row.bytes;
      removed++;
    }
    const oldest = this.#db.all(
      `SELECT ${key} AS id, ${expression} AS bytes FROM ${table} WHERE (${eligible}) ORDER BY ${time},${key} LIMIT ?`,
      batch - removed,
    ) as { id: number; bytes: number }[];
    for (const row of oldest) {
      if (bytes <= maximum) break;
      this.#db.run(`DELETE FROM ${table} WHERE ${key} = ?`, row.id);
      bytes -= row.bytes;
      removed++;
    }
    return removed;
  }
}
