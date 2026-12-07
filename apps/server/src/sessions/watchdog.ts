import type { DatabaseConnection } from '../persistence/database.js';

export interface WatchdogStatus {
  readonly supported: boolean;
  readonly timedOut: boolean;
  readonly retryCount: number;
  readonly attentionRequired: boolean;
}

export class SessionWatchdog {
  readonly #database: DatabaseConnection;
  readonly #maximumRetries: number;

  constructor(database: DatabaseConnection, maximumRetries: number) {
    this.#database = database;
    this.#maximumRetries = maximumRetries;
  }

  beginObservableTask(sessionId: string, startedAt: string, timeoutMs: number): void {
    this.#database.run(
      `UPDATE managed_sessions
       SET task_started_at = ?, task_deadline_at = ?, watchdog_observable = 1
       WHERE id = ?`,
      startedAt,
      new Date(Date.parse(startedAt) + timeoutMs).toISOString(),
      sessionId,
    );
  }

  markUnobservable(sessionId: string): void {
    this.#database.run(
      `UPDATE managed_sessions
       SET task_started_at = NULL, task_deadline_at = NULL, watchdog_observable = 0
       WHERE id = ?`,
      sessionId,
    );
  }

  evaluate(sessionId: string, now: string): WatchdogStatus {
    const row = this.#database.get(
      `SELECT watchdog_observable, task_deadline_at, retry_count, control_status
       FROM managed_sessions WHERE id = ?`,
      sessionId,
    ) as WatchdogRow | undefined;
    if (row === undefined) throw new Error('Session not found.');
    if (row.watchdog_observable === 0 || row.task_deadline_at === null) {
      return {
        supported: false,
        timedOut: false,
        retryCount: row.retry_count,
        attentionRequired: false,
      };
    }
    const timedOut = Date.parse(now) >= Date.parse(row.task_deadline_at);
    const attentionRequired = timedOut && row.retry_count >= this.#maximumRetries;
    if (attentionRequired && row.control_status !== 'attention_required') {
      this.#database.run(
        `UPDATE managed_sessions SET control_status = 'attention_required', updated_at = ? WHERE id = ?`,
        now,
        sessionId,
      );
    }
    return { supported: true, timedOut, retryCount: row.retry_count, attentionRequired };
  }

  recordRetry(sessionId: string): number {
    this.#database.run(
      'UPDATE managed_sessions SET retry_count = retry_count + 1 WHERE id = ?',
      sessionId,
    );
    return (
      this.#database.get('SELECT retry_count FROM managed_sessions WHERE id = ?', sessionId) as {
        retry_count: number;
      }
    ).retry_count;
  }
}

interface WatchdogRow {
  readonly watchdog_observable: number;
  readonly task_deadline_at: string | null;
  readonly retry_count: number;
  readonly control_status: string;
}
