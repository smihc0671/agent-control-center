import { createHash } from 'node:crypto';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SafetyRepository, type WorkLease } from '../safety/safety-repository.js';
import type { SessionRecord } from './session-repository.js';
import { SessionRepository } from './session-repository.js';
import type { StartSessionRequest, ValidStartSessionInput } from './start-session-model.js';

export interface PreparedSessionStart {
  readonly entry: JournalEntry;
  readonly session: SessionRecord;
  readonly lease: WorkLease;
}

export class StartSessionPersistence {
  readonly #database: DatabaseConnection;
  readonly #sessions: SessionRepository;
  readonly #safety: SafetyRepository;
  readonly #journal: OperationJournal;
  readonly #audit: AuditRepository;
  readonly #now: () => Date;

  constructor(database: DatabaseConnection, now: () => Date) {
    this.#database = database;
    this.#sessions = new SessionRepository(database);
    this.#safety = new SafetyRepository(database);
    this.#journal = new OperationJournal(database);
    this.#audit = new AuditRepository(database);
    this.#now = now;
  }

  prepare(
    input: ValidStartSessionInput,
    request: StartSessionRequest,
    sessionId: string,
    modelId: string,
    requireAdmission: () => void,
  ): PreparedSessionStart {
    return this.#database.transaction(() => {
      requireAdmission();
      if (
        this.#database.get(
          `SELECT 1 FROM managed_sessions
           WHERE project_id = ? AND state IN ('starting','running','waiting','waiting_for_approval','paused')`,
          input.projectId,
        ) !== undefined
      ) {
        throw new Error('managed_session_conflict');
      }
      const lease = this.#safety.acquireLeaseInTransaction(
        'managed_session',
        sessionId,
        this.#now().toISOString(),
      );
      if (lease === undefined) throw new Error('managed_session_conflict');
      const session = this.#sessions.create({
        id: sessionId,
        projectId: input.projectId,
        adapterType: 'opencode',
        modelId,
        ...(request.actorId === undefined ? {} : { startedByUserId: request.actorId }),
        occurredAt: this.#now().toISOString(),
      });
      let entry = this.#journal.prepare({
        idempotencyKey: input.idempotencyKey,
        operationType: 'session.start',
        targetId: sessionId,
        occurredAt: this.#now().toISOString(),
      });
      if (entry.state !== 'prepared') throw new Error('session_start_replay');
      const fingerprint = startFingerprint(input, request, modelId);
      this.#audit.append({
        occurredAt: this.#now().toISOString(),
        actorId: request.actorId ?? 'owner',
        authSessionId: request.authSessionId,
        operation: 'session.start',
        targetType: 'session',
        targetId: sessionId,
        outcome: 'attempted',
        correlationId: request.correlationId,
        details: {
          projectId: input.projectId,
          disposable: request.disposable === true,
          permissions: request.disposable === true ? 'deny_all' : 'manual_owner_approval',
          modelRoute: modelId,
        },
      });
      entry = this.#journal.transition(
        entry.id,
        entry.version,
        'sent',
        this.#now().toISOString(),
        fingerprint,
      );
      return { entry, session, lease };
    });
  }
}

export function startFingerprint(
  input: ValidStartSessionInput,
  request: Pick<StartSessionRequest, 'disposable'>,
  modelId: string,
): string {
  return createHash('sha256')
    .update(input.projectId)
    .update('\0')
    .update(modelId)
    .update('\0')
    .update(input.firstPrompt)
    .update('\0')
    .update(request.disposable === true ? 'deny_all' : 'manual_owner_approval')
    .digest('base64url');
}
