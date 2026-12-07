import {
  abortOpenCodeSession,
  type OpenCodeEndpoint,
} from '@agent-control-center/adapter-opencode';
import { createHash } from 'node:crypto';
import type { DatabaseConnection } from '../persistence/database.js';
import { OperationJournal } from '../operations/operation-journal.js';
import type { ProjectService } from '../projects/project-service.js';
import {
  EmergencyStopService,
  type EmergencyStopRequest,
} from '../safety/emergency-stop-service.js';
import type { EmergencyPersistenceMarker } from '../safety/safety-repository.js';
import type { ProcessSupervisor, EmergencyStopTarget } from '../sessions/process-supervisor.js';
import { SessionRepository } from '../sessions/session-repository.js';

/** Manual composition only. A failed native lookup/abort never prevents retained-Job escalation. */
export function createManualEmergencyControl(input: {
  readonly database: DatabaseConnection;
  readonly supervisor: ProcessSupervisor;
  readonly marker: EmergencyPersistenceMarker;
  readonly projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
  readonly abortNative?: typeof abortOpenCodeSession;
}) {
  const stop = new EmergencyStopService(input.database, input.supervisor, input.marker);
  const sessions = new SessionRepository(input.database);
  const journal = new OperationJournal(input.database);
  const immediate = <T>(operation: () => T): T => {
    input.database.execute('PRAGMA busy_timeout=0');
    try {
      return operation();
    } finally {
      try {
        input.database.execute('PRAGMA busy_timeout=5000');
      } catch {
        /* Retained termination does not depend on persistence. */
      }
    }
  };
  const abort = async (target: EmergencyStopTarget, signal: AbortSignal, key: string) => {
    const session = immediate(() => sessions.listLive()).find(
      ({ processIdentity: identity }) =>
        identity !== undefined &&
        identity.runtimeNonce === target.runtimeId &&
        identity.pid === target.identity.pid &&
        identity.startTime === target.identity.startTime &&
        identity.executablePath === target.identity.executablePath,
    );
    if (
      session?.nativeSessionId === undefined ||
      !input.supervisor.owns(target.runtimeId, target.identity)
    ) {
      throw new Error('Emergency native identity is unavailable.');
    }
    const endpoint = input.endpoint(session.id);
    if (endpoint === undefined) throw new Error('Emergency native endpoint is unavailable.');
    const project = await input.projects.revalidateForOperation(session.projectId, true);
    signal.throwIfAborted();
    if (!input.supervisor.owns(target.runtimeId, target.identity))
      throw new Error('Emergency native ownership changed.');
    const idempotencyKey = `emergency_abort_${createHash('sha256')
      .update(JSON.stringify([key, target.runtimeId]))
      .digest('hex')}`;
    const entry = immediate(() =>
      journal.prepare({
        idempotencyKey,
        operationType: 'session.abort',
        targetId: session.id,
        occurredAt: new Date().toISOString(),
      }),
    );
    if (
      entry.state !== 'prepared' ||
      entry.operationType !== 'session.abort' ||
      entry.targetId !== session.id
    )
      throw new Error('Emergency native abort cannot be repeated.');
    const sent = immediate(() =>
      journal.transition(entry.id, entry.version, 'sent', new Date().toISOString()),
    );
    try {
      await (input.abortNative ?? abortOpenCodeSession)({
        endpoint,
        directory: project.canonicalRoot,
        nativeSessionId: session.nativeSessionId,
        signal,
      });
      immediate(() =>
        journal.transition(sent.id, sent.version, 'confirmed', new Date().toISOString()),
      );
    } catch (cause) {
      try {
        immediate(() =>
          journal.transition(sent.id, sent.version, 'unknown', new Date().toISOString()),
        );
      } catch {
        /* Preserve sent intent. */
      }
      throw cause;
    }
  };
  return {
    stop: (request: EmergencyStopRequest) =>
      stop.stop({
        ...request,
        gracefulAbort: (target, signal) => abort(target, signal, request.idempotencyKey),
      }),
  };
}
