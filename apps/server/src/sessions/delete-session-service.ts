import { AuditRepository } from '../audit/audit-repository.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProcessSupervisor } from './process-supervisor.js';
import { SessionRepository } from './session-repository.js';

export type DeleteSessionErrorCode =
  'invalid_request' | 'forbidden' | 'not_found' | 'conflict' | 'service_unavailable';

export class DeleteSessionError extends Error {
  readonly code: DeleteSessionErrorCode;

  constructor(code: DeleteSessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeleteSessionError';
    this.code = code;
  }
}

export interface DeleteSessionRequest {
  readonly sessionId: unknown;
  readonly projectId: unknown;
  readonly expectedVersion: unknown;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly authorize: () => boolean;
}

export class DeleteSessionService {
  readonly #database: DatabaseConnection;
  readonly #sessions: SessionRepository;
  readonly #audit: AuditRepository;
  readonly #supervisor: Pick<ProcessSupervisor, 'owns'>;
  readonly #quiesce: (sessionId: string) => Promise<void>;
  readonly #onDeleted: (sessionId: string) => void;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly supervisor: Pick<ProcessSupervisor, 'owns'>;
      readonly quiesce?: (sessionId: string) => Promise<void>;
      readonly onDeleted?: (sessionId: string) => void;
    },
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#sessions = new SessionRepository(database);
    this.#audit = new AuditRepository(database);
    this.#supervisor = dependencies.supervisor;
    this.#quiesce = dependencies.quiesce ?? (() => Promise.resolve());
    this.#onDeleted = dependencies.onDeleted ?? (() => undefined);
    this.#now = options.now ?? (() => new Date());
  }

  async delete(request: DeleteSessionRequest): Promise<{ readonly sessionId: string }> {
    const input = validateRequest(request);
    if (!request.authorize()) throw new DeleteSessionError('forbidden', 'Authorization failed.');
    const initial = this.#sessions.get(input.sessionId);
    if (initial === undefined) throw new DeleteSessionError('not_found', 'Session was not found.');
    requireIdentityAndTerminal(initial, input.projectId, input.expectedVersion);
    if (
      initial.processIdentity !== undefined &&
      this.#supervisor.owns(initial.processIdentity.runtimeNonce, initial.processIdentity)
    ) {
      throw new DeleteSessionError('conflict', 'Session runtime ownership must be released first.');
    }

    try {
      await this.#quiesce(initial.id);
    } catch (error) {
      throw new DeleteSessionError(
        'service_unavailable',
        'Session activity could not be quiesced.',
        {
          cause: error,
        },
      );
    }
    if (!request.authorize()) throw new DeleteSessionError('forbidden', 'Authorization failed.');

    try {
      this.#database.transaction(() => {
        const current = this.#sessions.get(input.sessionId);
        if (current === undefined)
          throw new DeleteSessionError('not_found', 'Session was not found.');
        requireIdentityAndTerminal(current, input.projectId, input.expectedVersion);
        requireNoBlockers(this.#database, current.id);

        this.#database.run('DELETE FROM prompt_outcomes WHERE session_id = ?', current.id);
        this.#database.run('DELETE FROM approvals WHERE session_id = ?', current.id);
        this.#database.run('DELETE FROM events WHERE session_id = ?', current.id);
        this.#database.run('DELETE FROM session_event_sequences WHERE session_id = ?', current.id);
        this.#database.run(
          'DELETE FROM managed_sessions WHERE id = ? AND version = ?',
          current.id,
          current.version,
        );
        if (this.#sessions.get(current.id) !== undefined) {
          throw new DeleteSessionError('conflict', 'Session changed before deletion.');
        }
        this.#audit.append({
          occurredAt: this.#now().toISOString(),
          actorId: request.actorId ?? 'owner',
          authSessionId: request.authSessionId,
          operation: 'session.delete',
          targetType: 'session',
          targetId: current.id,
          outcome: 'deleted',
          correlationId: request.correlationId,
        });
      });
    } catch (error) {
      if (error instanceof DeleteSessionError) throw error;
      throw new DeleteSessionError('service_unavailable', 'Session deletion failed safely.', {
        cause: error,
      });
    }
    this.#onDeleted(input.sessionId);
    return { sessionId: input.sessionId };
  }
}

function validateRequest(request: DeleteSessionRequest) {
  if (
    typeof request.sessionId !== 'string' ||
    typeof request.projectId !== 'string' ||
    typeof request.expectedVersion !== 'number' ||
    !validId(request.sessionId) ||
    !validId(request.projectId) ||
    !validId(request.authSessionId) ||
    (request.actorId !== undefined && !validId(request.actorId)) ||
    !validId(request.correlationId) ||
    !Number.isSafeInteger(request.expectedVersion) ||
    request.expectedVersion < 1
  ) {
    throw new DeleteSessionError('invalid_request', 'Session deletion request is invalid.');
  }
  return {
    sessionId: request.sessionId,
    projectId: request.projectId,
    expectedVersion: request.expectedVersion,
  };
}

function requireIdentityAndTerminal(
  session: NonNullable<ReturnType<SessionRepository['get']>>,
  projectId: string,
  expectedVersion: number,
): void {
  if (session.projectId !== projectId || session.version !== expectedVersion) {
    throw new DeleteSessionError('conflict', 'Session deletion request is stale.');
  }
  if (!['stopped', 'failed', 'completed'].includes(session.state)) {
    throw new DeleteSessionError('conflict', 'Stop the session before deleting it.');
  }
  if (session.controlStatus !== 'normal') {
    throw new DeleteSessionError('conflict', 'Session reconciliation must finish before deletion.');
  }
}

function requireNoBlockers(database: DatabaseConnection, sessionId: string): void {
  const blockers = [
    database.get('SELECT 1 FROM work_leases WHERE owner_id = ? LIMIT 1', sessionId),
    database.get(
      "SELECT 1 FROM operation_journal WHERE target_id = ? AND state IN ('prepared','sent','unknown') LIMIT 1",
      sessionId,
    ),
    database.get(
      "SELECT 1 FROM prompt_outcomes WHERE session_id = ? AND state NOT IN ('completed','failed') LIMIT 1",
      sessionId,
    ),
    database.get(
      "SELECT 1 FROM approvals WHERE session_id = ? AND (state = 'pending' OR native_delivery = 'unknown') LIMIT 1",
      sessionId,
    ),
    database.get(
      'SELECT 1 FROM session_rotation_runs WHERE source_session_id = ? OR next_session_id = ? LIMIT 1',
      sessionId,
      sessionId,
    ),
  ];
  if (blockers.some((blocker) => blocker !== undefined)) {
    throw new DeleteSessionError(
      'conflict',
      'Session has unresolved work or retained recovery history and cannot be deleted.',
    );
  }
}

function validId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value);
}
