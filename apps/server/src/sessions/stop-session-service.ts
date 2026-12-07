import type { OpenCodeEndpoint } from '@agent-control-center/adapter-opencode';
import type { ProcessIdentity, SessionState } from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SafetyRepository, type WorkLease } from '../safety/safety-repository.js';
import type { OpenCodeStopService } from './opencode-stop-service.js';
import type { ProcessSupervisor, StopProcessResult } from './process-supervisor.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';
import { SessionTransitionService } from './session-transition-service.js';
import {
  decodeStopResult,
  encodeStopResult,
  isTerminalSession,
  StopSessionError,
  type StopSessionErrorCode,
  type StopSessionRequest,
  type StopSessionResult,
  type ValidStopSessionInput,
  validateStopSessionRequest,
} from './stop-session-model.js';

export { StopSessionError } from './stop-session-model.js';
export type { StopSessionRequest, StopSessionResult } from './stop-session-model.js';

interface StopSupervisor {
  owns(runtimeId: string, identity: ProcessIdentity): boolean;
  lockExecution(): void;
  stop(input: Parameters<ProcessSupervisor['stop']>[0]): Promise<StopProcessResult>;
}

interface PreparedStop {
  readonly entry: JournalEntry;
  readonly session: SessionRecord & {
    readonly nativeSessionId: string;
    readonly processIdentity: ProcessIdentity;
  };
  readonly managedLease?: WorkLease;
  readonly heavyLease?: WorkLease;
}

const liveStates: ReadonlySet<SessionState> = new Set([
  'running',
  'waiting',
  'waiting_for_approval',
  'paused',
]);

export class StopSessionService {
  readonly #database: DatabaseConnection;
  readonly #stops: Pick<OpenCodeStopService, 'stop'>;
  readonly #endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
  readonly #supervisor: StopSupervisor;
  readonly #sessions: SessionRepository;
  readonly #transitions: SessionTransitionService;
  readonly #safety: SafetyRepository;
  readonly #journal: OperationJournal;
  readonly #audit: AuditRepository;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly stops: Pick<OpenCodeStopService, 'stop'>;
      readonly endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
      readonly supervisor: Pick<ProcessSupervisor, 'owns' | 'lockExecution' | 'stop'>;
    },
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#stops = dependencies.stops;
    this.#endpoint = dependencies.endpoint;
    this.#supervisor = dependencies.supervisor;
    this.#sessions = new SessionRepository(database);
    this.#transitions = new SessionTransitionService(database);
    this.#safety = new SafetyRepository(database);
    this.#journal = new OperationJournal(database);
    this.#audit = new AuditRepository(database);
    this.#now = options.now ?? (() => new Date());
  }

  async stop(request: StopSessionRequest): Promise<StopSessionResult> {
    const input = validateStopSessionRequest(request);
    if (!request.authorize()) throw new StopSessionError('forbidden', 'Authorization failed.');

    const existing = this.#journal.getByKey(input.idempotencyKey);
    if (existing !== undefined) return this.#resolveReplay(existing, input, request);

    const initial = this.#sessions.get(input.sessionId);
    if (initial === undefined) throw new StopSessionError('not_found', 'Session was not found.');
    this.#requireRequestIdentity(initial, input);
    if (isTerminalSession(initial)) return this.#recordAlreadyExited(initial, input, request);

    const prepared = this.#prepare(input, request);
    const endpoint = this.#endpoint(prepared.session.id);
    if (endpoint === undefined) {
      return this.#forceAfterNativeFailure(
        prepared,
        input,
        request,
        'runtime_endpoint_unavailable',
      );
    }

    let result: StopProcessResult;
    try {
      result = await this.#stops.stop({
        sessionId: prepared.session.id,
        projectId: prepared.session.projectId,
        nativeSessionId: prepared.session.nativeSessionId,
        runtimeId: prepared.session.processIdentity.runtimeNonce,
        expectedIdentity: prepared.session.processIdentity,
        idempotencyKey: `${input.idempotencyKey}_abort`,
        endpoint,
        gracefulTimeoutMilliseconds: request.gracefulTimeoutMilliseconds,
        forceTimeoutMilliseconds: request.forceTimeoutMilliseconds,
        signal: request.signal,
        beforeStop: () => {
          this.#requireActionTime(input, request, prepared.session);
        },
      });
    } catch (error) {
      const reconciled = this.#reconcileObservedExit(prepared, input, request);
      if (reconciled !== undefined) return reconciled;
      if (error instanceof StopSessionError) {
        this.#recordPreEffectRejection(prepared, request, error.code);
        throw error;
      }
      return this.#forceAfterNativeFailure(prepared, input, request, safeFailureReason(error));
    }

    if (result.status === 'stopped') {
      return this.#recordStopped(prepared, input, request, result.forced);
    }
    const reconciled = this.#reconcileObservedExit(prepared, input, request);
    if (reconciled !== undefined) return reconciled;
    return this.#recordStopFailure(
      prepared,
      request,
      result.forced,
      result.status === 'not_owned' ? 'ownership_unverified' : 'exit_unverified',
    );
  }

  async #forceAfterNativeFailure(
    prepared: PreparedStop,
    input: ValidStopSessionInput,
    request: StopSessionRequest,
    reason: string,
  ): Promise<StopSessionResult> {
    const reconciled = this.#reconcileObservedExit(prepared, input, request);
    if (reconciled !== undefined) return reconciled;
    try {
      this.#requireActionTime(input, request, prepared.session);
      const result = await this.#supervisor.stop({
        runtimeId: prepared.session.processIdentity.runtimeNonce,
        expectedIdentity: prepared.session.processIdentity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: request.forceTimeoutMilliseconds,
      });
      if (result.status === 'stopped') {
        return this.#recordStopped(prepared, input, request, true);
      }
      const exited = this.#reconcileObservedExit(prepared, input, request);
      if (exited !== undefined) return exited;
      return this.#recordStopFailure(prepared, request, true, reason);
    } catch (error) {
      if (error instanceof StopSessionError) {
        this.#recordPreEffectRejection(prepared, request, error.code);
        throw error;
      }
      return this.#recordStopFailure(prepared, request, true, reason);
    }
  }

  #prepare(input: ValidStopSessionInput, request: StopSessionRequest): PreparedStop {
    try {
      return this.#database.transaction(() => {
        if (!request.authorize()) {
          throw new StopSessionError('forbidden', 'Stop authorization failed.');
        }
        const unresolved = this.#journal.getUnresolved('session.stop', input.sessionId);
        if (unresolved !== undefined) {
          throw new StopSessionError('conflict', 'Session stop requires reconciliation.');
        }
        const session = this.#requireControllableSession(input);
        if (!this.#supervisor.owns(session.processIdentity.runtimeNonce, session.processIdentity)) {
          throw new StopSessionError('conflict', 'Managed process ownership does not match.');
        }
        let entry = this.#journal.prepare({
          idempotencyKey: input.idempotencyKey,
          operationType: 'session.stop',
          targetId: input.sessionId,
          occurredAt: this.#timestamp(),
        });
        if (
          entry.state !== 'prepared' ||
          entry.operationType !== 'session.stop' ||
          entry.targetId !== input.sessionId
        ) {
          throw new StopSessionError('conflict', 'Session stop cannot be replayed.');
        }
        const reconciling = this.#sessions.updateControlStatus(
          session.id,
          session.version,
          'reconciling',
          this.#timestamp(),
        );
        if (reconciling === undefined) throw new Error('Session version conflict.');
        this.#appendAudit(request, session.id, 'attempted', {
          projectId: session.projectId,
          expectedVersion: input.expectedVersion,
        });
        entry = this.#journal.transition(entry.id, entry.version, 'sent', this.#timestamp());
        const managedLease = this.#safety.getLease('managed_session');
        const heavyLease = this.#safety.getLease('heavy_agent');
        return {
          entry,
          session: { ...session, version: reconciling.version, controlStatus: 'reconciling' },
          ...(managedLease?.ownerId === session.id ? { managedLease } : {}),
          ...(heavyLease === undefined ? {} : { heavyLease }),
        };
      });
    } catch (error) {
      if (error instanceof StopSessionError) throw error;
      throw new StopSessionError('service_unavailable', 'Stop intent could not be persisted.', {
        cause: error,
      });
    }
  }

  #recordStopped(
    prepared: PreparedStop,
    input: ValidStopSessionInput,
    request: StopSessionRequest,
    forced: boolean,
  ): StopSessionResult {
    try {
      return this.#database.transaction(() => {
        const current = this.#sessions.get(input.sessionId);
        if (current === undefined) throw new Error('Session not found.');
        this.#requireRequestIdentity(current, input, false);
        const session = isTerminalSession(current)
          ? current
          : this.#transitions.transitionInTransaction({
              sessionId: current.id,
              expectedVersion: current.version,
              to: 'stopped',
              cause: 'normal_stop_observed_process_exit',
              correlationId: request.correlationId,
              occurredAt: this.#timestamp(),
            });
        this.#releaseCapturedLeases(prepared);
        const status = session.state === 'stopped' ? 'stopped' : 'already_exited';
        this.#journal.transition(
          prepared.entry.id,
          prepared.entry.version,
          'confirmed',
          this.#timestamp(),
          encodeStopResult(input, status, session.state, forced),
        );
        this.#appendAudit(request, session.id, status, { forced, state: session.state });
        return {
          session,
          status,
          forced,
          replayed: false,
          latchLocked: this.#safety.getLatch().locked,
        };
      });
    } catch (error) {
      throw new StopSessionError(
        'service_unavailable',
        'Process exit was observed but stop persistence requires reconciliation.',
        { cause: error },
      );
    }
  }

  #recordStopFailure(
    prepared: PreparedStop,
    request: StopSessionRequest,
    forced: boolean,
    reason: string,
  ): StopSessionResult {
    this.#supervisor.lockExecution();
    try {
      return this.#database.transaction(() => {
        let session = this.#sessions.get(prepared.session.id);
        if (session === undefined) throw new Error('Session not found.');
        if (!isTerminalSession(session) && session.controlStatus !== 'stop_failed') {
          const failed = this.#sessions.updateControlStatus(
            session.id,
            session.version,
            'stop_failed',
            this.#timestamp(),
          );
          if (failed === undefined) throw new Error('Session version conflict.');
          session = failed;
        }
        const latch = this.#safety.lockForStopFailure('normal_stop_failed', this.#timestamp());
        this.#journal.transition(
          prepared.entry.id,
          prepared.entry.version,
          'unknown',
          this.#timestamp(),
          reason,
        );
        this.#appendAudit(request, session.id, 'stop_failed', { forced, reason });
        return {
          session,
          status: 'stop_failed',
          forced,
          replayed: false,
          latchLocked: latch.locked,
        };
      });
    } catch (error) {
      try {
        this.#safety.lockForStopFailure('normal_stop_failed', this.#timestamp());
      } catch {
        // The closed in-memory gate and retained Job ownership remain fail-closed.
      }
      throw new StopSessionError(
        'service_unavailable',
        'Stop failed and durable reconciliation is required.',
        { cause: error },
      );
    }
  }

  #recordPreEffectRejection(
    prepared: PreparedStop,
    request: StopSessionRequest,
    reason: StopSessionErrorCode,
  ): void {
    try {
      this.#database.transaction(() => {
        const current = this.#sessions.get(prepared.session.id);
        if (current === undefined) throw new Error('Session not found.');
        if (current.controlStatus === 'reconciling') {
          const restored = this.#sessions.updateControlStatus(
            current.id,
            current.version,
            'normal',
            this.#timestamp(),
          );
          if (restored === undefined) throw new Error('Session version conflict.');
        }
        this.#journal.transition(
          prepared.entry.id,
          prepared.entry.version,
          'failed',
          this.#timestamp(),
          reason,
        );
        this.#appendAudit(request, prepared.session.id, 'rejected', { reason });
      });
    } catch (error) {
      throw new StopSessionError(
        'service_unavailable',
        'Rejected stop could not be persisted safely.',
        { cause: error },
      );
    }
  }

  #reconcileObservedExit(
    prepared: PreparedStop,
    input: ValidStopSessionInput,
    request: StopSessionRequest,
  ): StopSessionResult | undefined {
    const current = this.#sessions.get(input.sessionId);
    if (current === undefined || current.processIdentity === undefined) return undefined;
    if (
      !isTerminalSession(current) ||
      !sameIdentity(current.processIdentity, prepared.session.processIdentity)
    ) {
      return undefined;
    }
    if (this.#supervisor.owns(current.processIdentity.runtimeNonce, current.processIdentity)) {
      return undefined;
    }
    return this.#recordStopped(prepared, input, request, false);
  }

  #recordAlreadyExited(
    session: SessionRecord,
    input: ValidStopSessionInput,
    request: StopSessionRequest,
  ): StopSessionResult {
    if (session.version !== input.expectedVersion) {
      throw new StopSessionError('conflict', 'Session stop request is stale.');
    }
    if (
      session.processIdentity !== undefined &&
      this.#supervisor.owns(session.processIdentity.runtimeNonce, session.processIdentity)
    ) {
      throw new StopSessionError('conflict', 'Terminal session still has retained ownership.');
    }
    try {
      return this.#database.transaction(() => {
        if (!request.authorize()) {
          throw new StopSessionError('forbidden', 'Stop authorization failed.');
        }
        let entry = this.#journal.prepare({
          idempotencyKey: input.idempotencyKey,
          operationType: 'session.stop',
          targetId: session.id,
          occurredAt: this.#timestamp(),
        });
        if (entry.state !== 'prepared') {
          throw new StopSessionError('conflict', 'Session stop cannot be replayed.');
        }
        this.#appendAudit(request, session.id, 'already_exited', { state: session.state });
        entry = this.#journal.transition(entry.id, entry.version, 'sent', this.#timestamp());
        this.#journal.transition(
          entry.id,
          entry.version,
          'confirmed',
          this.#timestamp(),
          encodeStopResult(input, 'already_exited', session.state, false),
        );
        return {
          session,
          status: 'already_exited',
          forced: false,
          replayed: false,
          latchLocked: this.#safety.getLatch().locked,
        };
      });
    } catch (error) {
      if (error instanceof StopSessionError) throw error;
      throw new StopSessionError('service_unavailable', 'Stopped state could not be recorded.', {
        cause: error,
      });
    }
  }

  #resolveReplay(
    entry: JournalEntry,
    input: ValidStopSessionInput,
    request: StopSessionRequest,
  ): StopSessionResult {
    if (
      entry.operationType !== 'session.stop' ||
      entry.targetId !== input.sessionId ||
      entry.state !== 'confirmed'
    ) {
      throw new StopSessionError('conflict', 'Session stop cannot be replayed.');
    }
    const decoded = decodeStopResult(entry.safeReference, input);
    const session = this.#sessions.get(input.sessionId);
    if (session === undefined || !isTerminalSession(session) || session.state !== decoded.state) {
      throw new StopSessionError('conflict', 'Session stop replay state does not match.');
    }
    this.#appendAudit(request, session.id, 'replayed', {
      status: decoded.status,
      state: session.state,
    });
    return {
      session,
      status: decoded.status,
      forced: decoded.forced,
      replayed: true,
      latchLocked: this.#safety.getLatch().locked,
    };
  }

  #requireControllableSession(input: ValidStopSessionInput): PreparedStop['session'] {
    const session = this.#sessions.get(input.sessionId);
    if (session === undefined) throw new StopSessionError('not_found', 'Session was not found.');
    this.#requireRequestIdentity(session, input);
    if (
      !liveStates.has(session.state) ||
      session.controlStatus !== 'normal' ||
      session.adapterType !== 'opencode' ||
      session.nativeSessionId === undefined ||
      session.processIdentity === undefined
    ) {
      throw new StopSessionError('conflict', 'Session is not eligible for normal stop.');
    }
    return session as PreparedStop['session'];
  }

  #requireActionTime(
    input: ValidStopSessionInput,
    request: StopSessionRequest,
    prepared: PreparedStop['session'],
  ): void {
    if (!request.authorize()) {
      throw new StopSessionError('forbidden', 'Stop authorization failed.');
    }
    const current = this.#sessions.get(input.sessionId);
    if (
      current === undefined ||
      current.projectId !== input.projectId ||
      current.adapterType !== 'opencode' ||
      current.nativeSessionId !== prepared.nativeSessionId ||
      current.controlStatus !== 'reconciling' ||
      current.processIdentity === undefined ||
      !sameIdentity(current.processIdentity, prepared.processIdentity) ||
      !liveStates.has(current.state) ||
      !this.#supervisor.owns(current.processIdentity.runtimeNonce, current.processIdentity)
    ) {
      throw new StopSessionError('conflict', 'Session stop identity became stale.');
    }
  }

  #requireRequestIdentity(
    session: SessionRecord,
    input: ValidStopSessionInput,
    requireVersion = true,
  ): void {
    if (session.projectId !== input.projectId) {
      throw new StopSessionError('conflict', 'Session and project do not match.');
    }
    if (requireVersion && session.version !== input.expectedVersion) {
      throw new StopSessionError('conflict', 'Session stop request is stale.');
    }
  }

  #releaseCapturedLeases(prepared: PreparedStop): void {
    if (prepared.managedLease !== undefined) this.#safety.releaseLease(prepared.managedLease);
    if (prepared.heavyLease !== undefined) this.#safety.releaseLease(prepared.heavyLease);
  }

  #appendAudit(
    request: StopSessionRequest,
    sessionId: string,
    outcome: string,
    details: Readonly<Record<string, unknown>>,
  ): void {
    this.#audit.append({
      occurredAt: this.#timestamp(),
      actorId: request.actorId ?? 'owner',
      authSessionId: request.authSessionId,
      operation: 'session.stop',
      targetType: 'session',
      targetId: sessionId,
      outcome,
      correlationId: request.correlationId,
      details,
    });
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function sameIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.executablePath === right.executablePath &&
    left.runtimeNonce === right.runtimeNonce
  );
}

function safeFailureReason(error: unknown): string {
  if (error instanceof StopSessionError) return error.code;
  return 'stop_operation_failed';
}
