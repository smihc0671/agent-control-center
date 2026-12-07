import {
  canTransitionSession,
  type SessionControlStatus,
  type SessionState,
} from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';

export class SessionTransitionService {
  readonly #database: DatabaseConnection;
  readonly #sessions: SessionRepository;
  readonly #audit: AuditRepository;

  constructor(database: DatabaseConnection) {
    this.#database = database;
    this.#sessions = new SessionRepository(database);
    this.#audit = new AuditRepository(database);
  }

  transition(input: {
    readonly sessionId: string;
    readonly expectedVersion: number;
    readonly to: SessionState;
    readonly controlStatus?: SessionControlStatus;
    readonly cause: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): SessionRecord {
    return this.#database.transaction(() => this.transitionInTransaction(input));
  }

  transitionInTransaction(input: {
    readonly sessionId: string;
    readonly expectedVersion: number;
    readonly to: SessionState;
    readonly controlStatus?: SessionControlStatus;
    readonly cause: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): SessionRecord {
    const current = this.#sessions.get(input.sessionId);
    if (current === undefined) throw new Error('Session not found.');
    if (current.version !== input.expectedVersion) throw new Error('Session version conflict.');
    if (!canTransitionSession(current.state, input.to)) {
      throw new Error(`Invalid session transition: ${current.state} to ${input.to}.`);
    }
    const updated = this.#sessions.updateState(
      input.sessionId,
      input.expectedVersion,
      input.to,
      input.controlStatus ?? 'normal',
      input.occurredAt,
    );
    if (updated === undefined) throw new Error('Session version conflict.');
    this.#audit.append({
      occurredAt: input.occurredAt,
      operation: 'session.transition',
      targetType: 'session',
      targetId: input.sessionId,
      outcome: 'succeeded',
      correlationId: input.correlationId,
      details: { from: current.state, to: input.to, cause: input.cause },
    });
    return updated;
  }
}
