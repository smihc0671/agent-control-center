import { createHash, randomUUID } from 'node:crypto';

import {
  resolveNativeModelRoute,
  selectManualModelRoute,
  type AdmissionDecision,
  type ProcessIdentity,
} from '@agent-control-center/core';
import type {
  OpenCodeEndpoint,
  OpenCodeNativeSession,
} from '@agent-control-center/adapter-opencode';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProjectService } from '../projects/project-service.js';
import { SafetyRepository, type WorkLease } from '../safety/safety-repository.js';
import type { OpenCodeRuntimeHandle, OpenCodeRuntimeService } from './opencode-runtime-service.js';
import type { OpenCodeSessionService } from './opencode-session-service.js';
import type { PromptMutationService } from './prompt-mutation-service.js';
import type { ProcessExitResult, ProcessSupervisor } from './process-supervisor.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';
import {
  startFingerprint,
  StartSessionPersistence,
  type PreparedSessionStart,
} from './start-session-persistence.js';
import { SessionTransitionService } from './session-transition-service.js';
import {
  safeStartFailureReason,
  StartSessionError,
  type StartSessionRequest,
  type StartSessionResult,
  type ValidStartSessionInput,
  validateStartSessionRequest,
  validStartSessionId,
} from './start-session-model.js';

export { StartSessionError } from './start-session-model.js';
export type { StartSessionRequest, StartSessionResult } from './start-session-model.js';

interface StartSessionMonitor {
  monitor(
    sessionId: string,
    runtimeId: string,
    identity: ProcessIdentity,
    lease: WorkLease,
  ): Promise<SessionRecord | undefined>;
}

interface StartSessionEventMonitor {
  start(input: {
    readonly controlSessionId: string;
    readonly nativeSessionId: string;
    readonly directory: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly runtimeExit: Promise<ProcessExitResult>;
  }): void;
}

export class StartSessionService {
  readonly #database: DatabaseConnection;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #runtime: Pick<OpenCodeRuntimeService, 'start' | 'stop'>;
  readonly #nativeSessions: Pick<OpenCodeSessionService, 'create' | 'validate'>;
  readonly #supervisor: Pick<
    ProcessSupervisor,
    'executionLocked' | 'executionGeneration' | 'identity'
  >;
  readonly #exitMonitor: StartSessionMonitor;
  readonly #resourceAdmission: { evaluate(now: number): AdmissionDecision };
  readonly #endpoint: () => OpenCodeEndpoint;
  readonly #prompts: Pick<PromptMutationService, 'send'>;
  readonly #selectModelRoute: typeof selectManualModelRoute;
  readonly #isManuallyAuthorizedProject: (projectId: string) => boolean;
  readonly #events: StartSessionEventMonitor | undefined;
  readonly #sessions: SessionRepository;
  readonly #transitions: SessionTransitionService;
  readonly #safety: SafetyRepository;
  readonly #journal: OperationJournal;
  readonly #audit: AuditRepository;
  readonly #persistence: StartSessionPersistence;
  readonly #now: () => Date;
  readonly #sessionId: () => string;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly projects: Pick<ProjectService, 'revalidateForOperation'>;
      readonly runtime: Pick<OpenCodeRuntimeService, 'start' | 'stop'>;
      readonly nativeSessions: Pick<OpenCodeSessionService, 'create' | 'validate'>;
      readonly supervisor: Pick<
        ProcessSupervisor,
        'executionLocked' | 'executionGeneration' | 'identity'
      >;
      readonly exitMonitor: StartSessionMonitor;
      readonly resourceAdmission: { evaluate(now: number): AdmissionDecision };
      readonly endpoint: () => OpenCodeEndpoint;
      readonly prompts: Pick<PromptMutationService, 'send'>;
      readonly selectModelRoute?: typeof selectManualModelRoute;
      readonly isManuallyAuthorizedProject?: (projectId: string) => boolean;
      readonly isDisposableProject?: (projectId: string) => boolean;
      readonly events?: StartSessionEventMonitor;
    },
    options: { readonly now?: () => Date; readonly sessionId?: () => string } = {},
  ) {
    this.#database = database;
    this.#projects = dependencies.projects;
    this.#runtime = dependencies.runtime;
    this.#nativeSessions = dependencies.nativeSessions;
    this.#supervisor = dependencies.supervisor;
    this.#exitMonitor = dependencies.exitMonitor;
    this.#resourceAdmission = dependencies.resourceAdmission;
    this.#endpoint = dependencies.endpoint;
    this.#prompts = dependencies.prompts;
    this.#selectModelRoute = dependencies.selectModelRoute ?? selectManualModelRoute;
    this.#isManuallyAuthorizedProject =
      dependencies.isManuallyAuthorizedProject ?? dependencies.isDisposableProject ?? (() => false);
    this.#events = dependencies.events;
    this.#sessions = new SessionRepository(database);
    this.#transitions = new SessionTransitionService(database);
    this.#safety = new SafetyRepository(database);
    this.#journal = new OperationJournal(database);
    this.#audit = new AuditRepository(database);
    this.#now = options.now ?? (() => new Date());
    this.#sessionId = options.sessionId ?? randomUUID;
    this.#persistence = new StartSessionPersistence(database, this.#now);
  }

  async start(request: StartSessionRequest): Promise<StartSessionResult> {
    const input = validateStartSessionRequest(request);
    if (!request.localhost || !this.#isManuallyAuthorizedProject(input.projectId)) {
      throw new StartSessionError(
        'forbidden',
        'Session start requires an owner-authenticated manual request.',
      );
    }
    if (!request.authorize()) throw new StartSessionError('forbidden', 'Authorization failed.');

    const replay = this.#journal.getByKey(input.idempotencyKey);
    if (replay !== undefined) {
      const session = this.#resolveReplay(replay, input, request);
      return this.#sendFirstPrompt(session, input, request);
    }

    const modelId = this.#selectModelRoute(input.modelChoice, input.firstPrompt);
    const nativeModel = resolveNativeModelRoute(modelId);
    if (nativeModel === undefined) {
      throw new StartSessionError(
        'unsupported_capability',
        'Selected Combo has no verified native model route.',
      );
    }

    try {
      const project = await this.#projects.revalidateForOperation(input.projectId, true);
      if (!project.enabledAdapters.includes('opencode')) {
        throw new StartSessionError('unsupported_capability', 'OpenCode is not enabled.');
      }
    } catch (error) {
      if (error instanceof StartSessionError) throw error;
      if (error instanceof Error && /not found/iu.test(error.message)) {
        throw new StartSessionError('not_found', 'Project was not found.', { cause: error });
      }
      throw new StartSessionError('conflict', 'Project identity could not be verified.', {
        cause: error,
      });
    }

    try {
      await this.#nativeSessions.validate(input.projectId, request.signal);
    } catch (error) {
      throw new StartSessionError(
        'unsupported_capability',
        'Pinned OpenCode capability validation failed.',
        { cause: error },
      );
    }

    this.#requireAdmission(request);
    const sessionId = this.#sessionId();
    if (!validStartSessionId(sessionId)) {
      throw new StartSessionError('service_unavailable', 'Session identifier is invalid.');
    }
    const executionGeneration = this.#supervisor.executionGeneration();
    const prepared = this.#prepare(input, request, sessionId, modelId, executionGeneration);

    let runtime: OpenCodeRuntimeHandle | undefined;
    let starting = prepared.session;
    let running: SessionRecord | undefined;
    try {
      const endpoint = this.#endpoint();
      runtime = await this.#runtime.start({
        targetId: sessionId,
        idempotencyKey: `${input.idempotencyKey}_runtime`,
        endpoint,
        signal: request.signal,
        onLaunch: (launched) => {
          const identified = this.#sessions.setProcessIdentity(
            starting.id,
            starting.version,
            launched.identity,
            this.#now().toISOString(),
          );
          if (identified === undefined) throw new Error('Session version conflict.');
          starting = identified;
          void this.#exitMonitor
            .monitor(sessionId, launched.runtimeId, launched.identity, prepared.lease)
            .catch(() => undefined);
        },
      });
      this.#requireExecutionGeneration(executionGeneration);
      const identity = this.#supervisor.identity(runtime.runtimeId);
      if (identity === undefined)
        throw new Error('Started runtime ownership could not be verified.');

      const native = await this.#nativeSessions.create({
        sessionId,
        projectId: input.projectId,
        idempotencyKey: `${input.idempotencyKey}_native`,
        endpoint,
        signal: request.signal,
        model: nativeModel,
        denyAllPermissions: request.disposable === true,
        beforeSend: () => {
          if (!request.authorize())
            throw new StartSessionError('forbidden', 'Authorization failed.');
          this.#requireExecutionGeneration(executionGeneration);
        },
      });
      this.#events?.start({
        controlSessionId: sessionId,
        nativeSessionId: native.id,
        directory: native.directory,
        endpoint,
        runtimeExit: runtime.exit,
      });
      this.#requireExecutionGeneration(executionGeneration);
      running = this.#confirm(prepared.entry, starting, identity, native, request);
      return await this.#sendFirstPrompt(running, input, request);
    } catch (error) {
      if (running === undefined) {
        await this.#failStart(
          prepared.entry,
          starting,
          prepared.lease,
          runtime,
          input.idempotencyKey,
          request,
          error,
        );
      }
      throw new StartSessionError(
        'service_unavailable',
        running === undefined
          ? 'Session start failed safely and may require reconciliation.'
          : 'Session started, but the initial prompt failed safely.',
        { cause: error },
      );
    }
  }

  #prepare(
    input: ValidStartSessionInput,
    request: StartSessionRequest,
    sessionId: string,
    modelId: string,
    executionGeneration: number,
  ): PreparedSessionStart {
    try {
      return this.#persistence.prepare(input, request, sessionId, modelId, () => {
        if (!request.authorize()) throw new StartSessionError('forbidden', 'Authorization failed.');
        if (this.#supervisor.executionLocked() || this.#safety.getLatch().locked) {
          throw new StartSessionError('conflict', 'Emergency execution lock is active.');
        }
        if (this.#supervisor.executionGeneration() !== executionGeneration) {
          throw new StartSessionError('conflict', 'Execution gate generation changed.');
        }
        if (!this.#resourceAdmission.evaluate(this.#now().getTime()).allowed) {
          throw new StartSessionError(
            'resource_unavailable',
            'Resource admission denied session start.',
          );
        }
      });
    } catch (error) {
      if (error instanceof StartSessionError) throw error;
      if (error instanceof Error && error.message === 'managed_session_conflict') {
        throw new StartSessionError('conflict', 'This project already has an active session.');
      }
      if (error instanceof Error && error.message === 'session_start_replay') {
        throw new StartSessionError('conflict', 'Session start cannot be replayed.');
      }
      throw new StartSessionError(
        'service_unavailable',
        'Session start intent could not be persisted.',
        {
          cause: error,
        },
      );
    }
  }

  #confirm(
    entry: JournalEntry,
    session: SessionRecord,
    identity: NonNullable<SessionRecord['processIdentity']>,
    native: OpenCodeNativeSession,
    request: StartSessionRequest,
  ): SessionRecord {
    try {
      return this.#database.transaction(() => {
        const identified = this.#sessions.setRuntimeIdentity(
          session.id,
          session.version,
          identity,
          native.id,
          this.#now().toISOString(),
        );
        if (identified === undefined) throw new Error('Session version conflict.');
        const running = this.#transitions.transitionInTransaction({
          sessionId: identified.id,
          expectedVersion: identified.version,
          to: 'running',
          cause: 'runtime_and_native_session_ready',
          correlationId: request.correlationId,
          occurredAt: this.#now().toISOString(),
        });
        this.#journal.transition(
          entry.id,
          entry.version,
          'confirmed',
          this.#now().toISOString(),
          entry.safeReference,
        );
        this.#audit.append({
          occurredAt: this.#now().toISOString(),
          actorId: request.actorId ?? 'owner',
          authSessionId: request.authSessionId,
          operation: 'session.start',
          targetType: 'session',
          targetId: session.id,
          outcome: 'succeeded',
          correlationId: request.correlationId,
        });
        return running;
      });
    } catch (error) {
      try {
        this.#journal.transition(entry.id, entry.version, 'unknown', this.#now().toISOString());
      } catch (journalError) {
        if (journalError === error) throw journalError;
      }
      throw error;
    }
  }

  async #failStart(
    entry: JournalEntry,
    session: SessionRecord,
    lease: WorkLease,
    runtime: OpenCodeRuntimeHandle | undefined,
    startKey: string,
    request: StartSessionRequest,
    cause: unknown,
  ): Promise<void> {
    let outcome: 'failed' | 'unknown' = 'failed';
    const childOperations = [
      this.#journal.getByKey(`${startKey}_runtime`),
      this.#journal.getByKey(`${startKey}_native`),
    ];
    if (
      childOperations.some(
        (operation) => operation?.state === 'sent' || operation?.state === 'unknown',
      )
    ) {
      outcome = 'unknown';
    }
    if (runtime !== undefined) {
      try {
        const stopped = await this.#runtime.stop(runtime.runtimeId, runtime.identity, 5_000);
        if (stopped.status !== 'stopped') outcome = 'unknown';
      } catch {
        outcome = 'unknown';
      }
    }
    try {
      this.#database.transaction(() => {
        this.#journal.transition(entry.id, entry.version, outcome, this.#now().toISOString());
        const current = this.#sessions.get(session.id);
        if (current !== undefined && current.state === 'starting') {
          this.#transitions.transitionInTransaction({
            sessionId: current.id,
            expectedVersion: current.version,
            to: 'failed',
            controlStatus: outcome === 'unknown' ? 'attention_required' : 'normal',
            cause: outcome === 'unknown' ? 'session_start_outcome_unknown' : 'session_start_failed',
            correlationId: request.correlationId,
            occurredAt: this.#now().toISOString(),
          });
        }
        if (outcome === 'failed') this.#safety.releaseLease(lease);
        this.#audit.append({
          occurredAt: this.#now().toISOString(),
          actorId: request.actorId ?? 'owner',
          authSessionId: request.authSessionId,
          operation: 'session.start',
          targetType: 'session',
          targetId: session.id,
          outcome,
          correlationId: request.correlationId,
          details: { reason: safeStartFailureReason(cause) },
        });
      });
    } catch {
      // Sent journal and retained lease preserve fail-closed behavior across persistence failures.
    }
  }

  #resolveReplay(
    entry: JournalEntry,
    input: ValidStartSessionInput,
    request: StartSessionRequest,
  ): SessionRecord {
    const session = this.#sessions.get(entry.targetId);
    const expectedModel = this.#selectModelRoute(input.modelChoice, input.firstPrompt);
    const expectedFingerprint = startFingerprint(input, request, expectedModel);
    if (
      entry.operationType === 'session.start' &&
      entry.state === 'confirmed' &&
      session !== undefined &&
      session.projectId === input.projectId &&
      session.modelId === expectedModel &&
      entry.safeReference === expectedFingerprint &&
      ['running', 'waiting', 'waiting_for_approval'].includes(session.state)
    ) {
      this.#audit.append({
        occurredAt: this.#now().toISOString(),
        actorId: request.actorId ?? 'owner',
        authSessionId: request.authSessionId,
        operation: 'session.start',
        targetType: 'session',
        targetId: session.id,
        outcome: 'replayed',
        correlationId: request.correlationId,
      });
      return session;
    }
    throw new StartSessionError('conflict', 'Session start cannot be replayed.');
  }

  async #sendFirstPrompt(
    session: SessionRecord,
    input: ValidStartSessionInput,
    request: StartSessionRequest,
  ): Promise<StartSessionResult> {
    const prompt = await this.#prompts.send({
      sessionId: session.id,
      projectId: input.projectId,
      text: input.firstPrompt,
      idempotencyKey: firstPromptKey(input.idempotencyKey),
      disposable: request.disposable,
      authSessionId: request.authSessionId,
      correlationId: request.correlationId,
      localhost: request.localhost,
      authorize: request.authorize,
      signal: request.signal,
    });
    const current = this.#sessions.get(session.id) ?? session;
    return {
      session: current,
      firstPrompt: {
        promptId: prompt.promptId,
        sentAt: prompt.sentAt,
        acceptedAt: prompt.acceptedAt,
      },
      replayed: prompt.replayed,
    };
  }

  #requireAdmission(request: StartSessionRequest): void {
    if (this.#supervisor.executionLocked() || this.#safety.getLatch().locked) {
      throw new StartSessionError('conflict', 'Emergency execution lock is active.');
    }
    const decision = this.#resourceAdmission.evaluate(this.#now().getTime());
    if (!decision.allowed) {
      this.#audit.append({
        occurredAt: this.#now().toISOString(),
        actorId: request.actorId ?? 'owner',
        authSessionId: request.authSessionId,
        operation: 'session.start',
        targetType: 'project',
        targetId: String(request.projectId),
        outcome: 'denied',
        correlationId: request.correlationId,
        details: { level: decision.level, reasons: decision.reasons },
      });
      throw new StartSessionError(
        'resource_unavailable',
        'Resource admission denied session start.',
      );
    }
  }

  #requireExecutionGeneration(expectedGeneration: number): void {
    if (
      this.#supervisor.executionLocked() ||
      this.#supervisor.executionGeneration() !== expectedGeneration ||
      this.#safety.getLatch().locked
    ) {
      throw new StartSessionError('conflict', 'Emergency execution lock changed during startup.');
    }
  }
}

function firstPromptKey(startKey: string): string {
  return `first_${createHash('sha256').update(startKey).update('\0first-prompt').digest('base64url')}`;
}
