import { createHash } from 'node:crypto';

import { resolveNativeModelRoute, type AdmissionDecision } from '@agent-control-center/core';
import type {
  OpenCodeEndpoint,
  OpenCodePromptReceipt,
} from '@agent-control-center/adapter-opencode';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SafetyRepository } from '../safety/safety-repository.js';
import type { OpenCodePromptService } from './opencode-prompt-service.js';
import type { ProcessSupervisor } from './process-supervisor.js';
import { PromptOutcomeRepository } from './prompt-outcome-repository.js';
import { SessionRepository } from './session-repository.js';

export type PromptMutationErrorCode =
  | 'invalid_request'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'resource_unavailable'
  | 'service_unavailable';

export class PromptMutationError extends Error {
  readonly code: PromptMutationErrorCode;

  constructor(code: PromptMutationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PromptMutationError';
    this.code = code;
  }
}

export interface PromptMutationRequest {
  readonly sessionId: unknown;
  readonly projectId: unknown;
  readonly text: unknown;
  readonly idempotencyKey: unknown;
  readonly disposable: unknown;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly localhost: boolean;
  readonly authorize: () => boolean;
  readonly signal: AbortSignal;
}

export interface PromptMutationResult extends OpenCodePromptReceipt {
  readonly promptId: string;
  readonly sessionId: string;
  readonly replayed: boolean;
}

export class PromptMutationService {
  readonly #database: DatabaseConnection;
  readonly #prompts: Pick<OpenCodePromptService, 'send'>;
  readonly #endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
  readonly #isManuallyAuthorizedProject: (projectId: string) => boolean;
  readonly #admission: { evaluate(now: number): AdmissionDecision };
  readonly #supervisor: Pick<ProcessSupervisor, 'executionLocked' | 'executionGeneration'>;
  readonly #sessions: SessionRepository;
  readonly #safety: SafetyRepository;
  readonly #journal: OperationJournal;
  readonly #outcomes: PromptOutcomeRepository;
  readonly #audit: AuditRepository;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly prompts: Pick<OpenCodePromptService, 'send'>;
      readonly endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
      readonly isManuallyAuthorizedProject?: (projectId: string) => boolean;
      readonly isDisposableProject?: (projectId: string) => boolean;
      readonly resourceAdmission: { evaluate(now: number): AdmissionDecision };
      readonly supervisor: Pick<ProcessSupervisor, 'executionLocked' | 'executionGeneration'>;
    },
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#prompts = dependencies.prompts;
    this.#endpoint = dependencies.endpoint;
    this.#isManuallyAuthorizedProject =
      dependencies.isManuallyAuthorizedProject ?? dependencies.isDisposableProject ?? (() => false);
    this.#admission = dependencies.resourceAdmission;
    this.#supervisor = dependencies.supervisor;
    this.#sessions = new SessionRepository(database);
    this.#safety = new SafetyRepository(database);
    this.#journal = new OperationJournal(database);
    this.#outcomes = new PromptOutcomeRepository(database);
    this.#audit = new AuditRepository(database);
    this.#now = options.now ?? (() => new Date());
  }

  async send(request: PromptMutationRequest): Promise<PromptMutationResult> {
    const input = validateRequest(request);
    if (!request.localhost || !this.#isManuallyAuthorizedProject(input.projectId)) {
      throw new PromptMutationError(
        'forbidden',
        'Prompting requires an owner-authenticated manual session.',
      );
    }
    if (!request.authorize()) throw new PromptMutationError('forbidden', 'Authorization failed.');
    const existing = this.#journal.getByKey(input.idempotencyKey);
    if (existing !== undefined) return this.#replay(existing, input);

    const session = this.#sessions.get(input.sessionId);
    if (session === undefined) throw new PromptMutationError('not_found', 'Session was not found.');
    if (
      session.projectId !== input.projectId ||
      session.adapterType !== 'opencode' ||
      session.nativeSessionId === undefined ||
      session.processIdentity === undefined ||
      !['running', 'waiting'].includes(session.state) ||
      session.controlStatus !== 'normal'
    ) {
      throw new PromptMutationError('conflict', 'Session is not eligible for a prompt.');
    }
    const endpoint = this.#endpoint(session.id);
    if (endpoint === undefined)
      throw new PromptMutationError('conflict', 'Managed runtime is unavailable.');
    const model = resolveNativeModelRoute(session.modelId);
    if (model === undefined) {
      throw new PromptMutationError(
        'conflict',
        'Session Combo has no verified native model route.',
      );
    }
    this.#requireAdmission(request, input.sessionId);
    const executionGeneration = this.#supervisor.executionGeneration();

    const prepared = this.#prepare(request, input, executionGeneration);
    try {
      const receipt = await this.#prompts.send({
        sessionId: session.id,
        projectId: session.projectId,
        nativeSessionId: session.nativeSessionId,
        idempotencyKey: `${input.idempotencyKey}_native`,
        endpoint,
        text: input.text,
        model,
        signal: request.signal,
        beforeSend: () => {
          this.#requireActionTime(request, input, executionGeneration);
        },
      });
      this.#database.transaction(() => {
        this.#journal.transition(
          prepared.id,
          prepared.version,
          'confirmed',
          this.#now().toISOString(),
          encodeReceipt(receipt, input),
        );
        this.#outcomes.markAccepted(prepared.id, this.#now().toISOString());
        this.#auditOutcome(request, session.id, 'accepted');
      });
      return { promptId: prepared.id, sessionId: session.id, ...receipt, replayed: false };
    } catch (error) {
      const native = this.#journal.getByKey(`${input.idempotencyKey}_native`);
      const unknown = native !== undefined && native.state !== 'failed';
      try {
        this.#database.transaction(() => {
          this.#journal.transition(
            prepared.id,
            prepared.version,
            unknown ? 'unknown' : 'failed',
            this.#now().toISOString(),
          );
          this.#outcomes.markDeliveryFailure(
            prepared.id,
            unknown ? 'unknown' : 'failed',
            this.#now().toISOString(),
          );
          if (!unknown) this.#safety.releaseLease(prepared.lease);
          this.#auditOutcome(request, session.id, unknown ? 'unknown' : 'failed');
        });
      } catch {
        // Sent state and retained lease preserve fail-closed replay behavior.
      }
      throw new PromptMutationError(
        'service_unavailable',
        unknown ? 'Prompt outcome requires reconciliation.' : 'Prompt was rejected safely.',
        { cause: error },
      );
    }
  }

  #prepare(request: PromptMutationRequest, input: ValidInput, executionGeneration: number) {
    try {
      return this.#database.transaction(() => {
        if (!request.authorize()) {
          throw new PromptMutationError('forbidden', 'Prompt authorization failed.');
        }
        this.#requireExecutionGeneration(executionGeneration);
        this.#requireCurrentSession(input);
        if (!this.#admission.evaluate(this.#now().getTime()).allowed) {
          throw new PromptMutationError(
            'resource_unavailable',
            'Resource admission denied the prompt.',
          );
        }
        let entry = this.#journal.prepare({
          idempotencyKey: input.idempotencyKey,
          operationType: 'prompt.mutation',
          targetId: input.sessionId,
          occurredAt: this.#now().toISOString(),
        });
        if (
          entry.state !== 'prepared' ||
          entry.operationType !== 'prompt.mutation' ||
          entry.targetId !== input.sessionId
        ) {
          throw new PromptMutationError('conflict', 'Prompt cannot be replayed.');
        }
        const lease = this.#safety.acquireLeaseInTransaction(
          'heavy_agent',
          entry.id,
          this.#now().toISOString(),
        );
        if (lease === undefined)
          throw new PromptMutationError('conflict', 'Heavy work is already active.');
        this.#outcomes.create({
          id: entry.id,
          sessionId: input.sessionId,
          occurredAt: this.#now().toISOString(),
        });
        this.#auditOutcome(request, input.sessionId, 'attempted');
        entry = this.#journal.transition(
          entry.id,
          entry.version,
          'sent',
          this.#now().toISOString(),
        );
        return { ...entry, lease };
      });
    } catch (error) {
      if (error instanceof PromptMutationError) throw error;
      throw new PromptMutationError(
        'service_unavailable',
        'Prompt intent could not be persisted.',
        { cause: error },
      );
    }
  }

  #replay(
    entry: ReturnType<OperationJournal['getByKey']> & {},
    input: ValidInput,
  ): PromptMutationResult {
    if (
      entry.operationType !== 'prompt.mutation' ||
      entry.targetId !== input.sessionId ||
      entry.state !== 'confirmed'
    ) {
      throw new PromptMutationError('conflict', 'Prompt cannot be replayed.');
    }
    const receipt = decodeReceipt(entry.safeReference, input);
    return { promptId: entry.id, sessionId: input.sessionId, ...receipt, replayed: true };
  }

  #requireActionTime(
    request: PromptMutationRequest,
    input: ValidInput,
    executionGeneration: number,
  ): void {
    if (!request.authorize()) {
      throw new PromptMutationError('forbidden', 'Prompt authorization failed.');
    }
    this.#requireExecutionGeneration(executionGeneration);
    this.#requireCurrentSession(input);
    if (!this.#admission.evaluate(this.#now().getTime()).allowed) {
      throw new PromptMutationError(
        'resource_unavailable',
        'Resource admission denied the prompt.',
      );
    }
  }

  #requireCurrentSession(input: ValidInput): void {
    const session = this.#sessions.get(input.sessionId);
    if (
      session === undefined ||
      session.projectId !== input.projectId ||
      session.adapterType !== 'opencode' ||
      session.nativeSessionId === undefined ||
      session.processIdentity === undefined ||
      !['running', 'waiting'].includes(session.state) ||
      session.controlStatus !== 'normal'
    ) {
      throw new PromptMutationError('conflict', 'Session is not eligible for a prompt.');
    }
  }

  #requireExecutionGeneration(expected: number): void {
    if (
      this.#supervisor.executionLocked() ||
      this.#supervisor.executionGeneration() !== expected ||
      this.#safety.getLatch().locked
    ) {
      throw new PromptMutationError('conflict', 'Emergency execution lock is active.');
    }
  }

  #requireAdmission(request: PromptMutationRequest, sessionId: string): void {
    if (this.#supervisor.executionLocked() || this.#safety.getLatch().locked) {
      throw new PromptMutationError('conflict', 'Emergency execution lock is active.');
    }
    const decision = this.#admission.evaluate(this.#now().getTime());
    if (decision.allowed) return;
    this.#audit.append({
      occurredAt: this.#now().toISOString(),
      actorId: request.actorId ?? 'owner',
      authSessionId: request.authSessionId,
      operation: 'prompt.send',
      targetType: 'session',
      targetId: sessionId,
      outcome: 'denied',
      correlationId: request.correlationId,
      details: { level: decision.level, reasons: decision.reasons },
    });
    throw new PromptMutationError('resource_unavailable', 'Resource admission denied the prompt.');
  }

  #auditOutcome(request: PromptMutationRequest, sessionId: string, outcome: string): void {
    this.#audit.append({
      occurredAt: this.#now().toISOString(),
      actorId: request.actorId ?? 'owner',
      authSessionId: request.authSessionId,
      operation: 'prompt.send',
      targetType: 'session',
      targetId: sessionId,
      outcome,
      correlationId: request.correlationId,
    });
  }
}

interface ValidInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly text: string;
  readonly idempotencyKey: string;
}

function validateRequest(request: PromptMutationRequest): ValidInput {
  if (
    typeof request.sessionId !== 'string' ||
    typeof request.projectId !== 'string' ||
    typeof request.idempotencyKey !== 'string' ||
    typeof request.text !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(request.sessionId) ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(request.projectId) ||
    !/^[A-Za-z0-9_-]{16,96}$/u.test(request.idempotencyKey) ||
    request.text.trim().length === 0 ||
    Buffer.byteLength(request.text, 'utf8') > 64 * 1024 ||
    request.text.includes('\0') ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(request.authSessionId) ||
    (request.actorId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(request.actorId)) ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(request.correlationId)
  ) {
    throw new PromptMutationError('invalid_request', 'Prompt request is invalid.');
  }
  return {
    sessionId: request.sessionId,
    projectId: request.projectId,
    text: request.text,
    idempotencyKey: request.idempotencyKey,
  };
}

function encodeReceipt(receipt: OpenCodePromptReceipt, input: ValidInput): string {
  return JSON.stringify({ ...receipt, requestFingerprint: requestFingerprint(input) });
}

function decodeReceipt(value: string | undefined, input: ValidInput): OpenCodePromptReceipt {
  if (value === undefined)
    throw new PromptMutationError('conflict', 'Prompt receipt is unavailable.');
  const parsed = JSON.parse(value) as Partial<OpenCodePromptReceipt>;
  if (
    typeof parsed.sentAt !== 'string' ||
    typeof parsed.acceptedAt !== 'string' ||
    (parsed as { requestFingerprint?: unknown }).requestFingerprint !== requestFingerprint(input) ||
    !Number.isFinite(Date.parse(parsed.sentAt)) ||
    !Number.isFinite(Date.parse(parsed.acceptedAt))
  )
    throw new PromptMutationError('conflict', 'Prompt receipt is invalid.');
  return { sentAt: parsed.sentAt, acceptedAt: parsed.acceptedAt };
}

function requestFingerprint(input: ValidInput): string {
  return createHash('sha256')
    .update(input.sessionId)
    .update('\0')
    .update(input.projectId)
    .update('\0')
    .update(input.text)
    .digest('base64url');
}
