import { randomUUID } from 'node:crypto';

import {
  reconcileOpenCodeSession,
  type OpenCodeEndpoint,
  type OpenCodeReconciliationSnapshot,
} from '@agent-control-center/adapter-opencode';
import { resolveNativeModelRoute } from '@agent-control-center/core';

import type { DatabaseConnection } from '../persistence/database.js';
import { EventRepository } from '../events/event-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { ProjectService } from '../projects/project-service.js';
import { ApprovalRepository } from '../approvals/approval-repository.js';
import { SafetyRepository } from '../safety/safety-repository.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';
import { SessionTransitionService } from './session-transition-service.js';
import { PromptOutcomeRepository, type PromptOutcomeRecord } from './prompt-outcome-repository.js';

type NativeReconciler = typeof reconcileOpenCodeSession;

export interface ManualSessionMessage {
  readonly id: string;
  readonly role: string;
  readonly text?: string;
  readonly sourceAt?: string;
  readonly errorType?: string;
}

export interface ManualSessionView {
  readonly session: SessionRecord;
  readonly messages: readonly ManualSessionMessage[];
  readonly latestPrompt?: PromptOutcomeRecord;
}

export class ManualSessionViewError extends Error {
  readonly code: 'invalid_request' | 'not_found' | 'conflict' | 'service_unavailable';

  constructor(code: ManualSessionViewError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManualSessionViewError';
    this.code = code;
  }
}

export class ManualSessionViewService {
  readonly #database: DatabaseConnection;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
  readonly #reconcile: NativeReconciler;
  readonly #sessions: SessionRepository;
  readonly #transitions: SessionTransitionService;
  readonly #approvals: ApprovalRepository;
  readonly #safety: SafetyRepository;
  readonly #events: EventRepository;
  readonly #promptOutcomes: PromptOutcomeRepository;
  readonly #journal: OperationJournal;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly projects: Pick<ProjectService, 'revalidateForOperation'>;
      readonly endpoint: (sessionId: string) => OpenCodeEndpoint | undefined;
      readonly providerId: string;
      readonly modelId: string;
      readonly reconcile?: NativeReconciler;
      readonly events?: EventRepository;
    },
    options: { readonly now?: () => Date } = {},
  ) {
    this.#database = database;
    this.#projects = dependencies.projects;
    this.#endpoint = dependencies.endpoint;
    validateDefaultModel(dependencies.providerId, dependencies.modelId);
    this.#reconcile = dependencies.reconcile ?? reconcileOpenCodeSession;
    this.#sessions = new SessionRepository(database);
    this.#transitions = new SessionTransitionService(database);
    this.#approvals = new ApprovalRepository(database);
    this.#safety = new SafetyRepository(database);
    this.#events = dependencies.events ?? new EventRepository(database);
    this.#promptOutcomes = new PromptOutcomeRepository(database);
    this.#journal = new OperationJournal(database);
    this.#now = options.now ?? (() => new Date());
  }

  async get(input: {
    readonly sessionId: unknown;
    readonly signal: AbortSignal;
  }): Promise<ManualSessionView> {
    if (typeof input.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.sessionId)) {
      throw new ManualSessionViewError('invalid_request', 'Session identifier is invalid.');
    }
    const session = this.#sessions.get(input.sessionId);
    if (session === undefined) {
      throw new ManualSessionViewError('not_found', 'Session was not found.');
    }
    if (
      session.adapterType !== 'opencode' ||
      session.nativeSessionId === undefined ||
      session.processIdentity === undefined ||
      !['running', 'waiting', 'waiting_for_approval'].includes(session.state) ||
      session.controlStatus !== 'normal'
    ) {
      return { session, messages: [], ...this.#latestPrompt(session.id) };
    }
    const endpoint = this.#endpoint(session.id);
    if (endpoint === undefined) {
      throw new ManualSessionViewError('conflict', 'Managed runtime is unavailable.');
    }
    const model = resolveNativeModelRoute(session.modelId);
    if (model === undefined) {
      throw new ManualSessionViewError(
        'conflict',
        'Session Combo has no verified native model route.',
      );
    }
    try {
      const project = await this.#projects.revalidateForOperation(session.projectId, true);
      const snapshot = await this.#reconcile({
        endpoint,
        directory: project.canonicalRoot,
        nativeSessionId: session.nativeSessionId,
        model,
        signal: input.signal,
      });
      return this.#persistSnapshot(session, snapshot);
    } catch (error) {
      if (error instanceof ManualSessionViewError) throw error;
      throw new ManualSessionViewError(
        'service_unavailable',
        'OpenCode session state is temporarily unavailable.',
        { cause: error },
      );
    }
  }

  #persistSnapshot(
    original: SessionRecord,
    snapshot: OpenCodeReconciliationSnapshot,
  ): ManualSessionView {
    const view = this.#database.transaction(() => {
      let session = this.#sessions.get(original.id);
      if (session === undefined) {
        throw new ManualSessionViewError('not_found', 'Session was not found.');
      }
      if (
        session.nativeSessionId !== original.nativeSessionId ||
        session.processIdentity?.runtimeNonce !== original.processIdentity?.runtimeNonce ||
        !['running', 'waiting', 'waiting_for_approval'].includes(session.state) ||
        session.controlStatus !== 'normal'
      ) {
        throw new ManualSessionViewError('conflict', 'Session identity changed during refresh.');
      }
      if (
        session.version === original.version &&
        session.state !== snapshot.state &&
        ['running', 'waiting', 'waiting_for_approval'].includes(session.state)
      ) {
        session = this.#transitions.transitionInTransaction({
          sessionId: session.id,
          expectedVersion: session.version,
          to: snapshot.state,
          cause: 'manual_session_reconciliation',
          correlationId: randomUUID(),
          occurredAt: this.#now().toISOString(),
        });
      }
      snapshot.approvals.forEach((approval) =>
        this.#approvals.create({
          sessionId: session.id,
          nativeId: approval.id,
          action: approval.action,
          resources: approval.resources,
          risk: 'elevated',
          policyEffect: 'ask',
          expiresAt: new Date(this.#now().getTime() + 5 * 60_000).toISOString(),
          occurredAt: this.#now().toISOString(),
        }),
      );
      const reconciledApprovals = this.#approvals.reconcilePending(
        session.id,
        new Set(snapshot.approvals.map(({ id }) => id)),
        this.#now().toISOString(),
      );
      for (const approval of reconciledApprovals) {
        if (approval.state === 'expired' && approval.nativeDelivery === 'unknown') {
          const operation = this.#journal.getUnresolvedByTarget(approval.id);
          if (operation !== undefined && operation.operationType.startsWith('approval.')) {
            this.#reconcileUnknownApprovalOperation(operation, approval.id);
          }
        }
      }
      if (snapshot.state === 'waiting') {
        const outcome = this.#promptOutcomes.recordIdle(session.id, this.#now().toISOString());
        const lease = this.#safety.getLease('heavy_agent');
        if (
          lease !== undefined &&
          outcome?.id === lease.ownerId &&
          ['completed', 'failed'].includes(outcome.state)
        ) {
          this.#safety.releaseLease(lease);
        }
      }
      return { session, messages: snapshot.messages, ...this.#latestPrompt(session.id) };
    });
    const latest = this.#events.listAfter(Math.max(0, this.#events.bounds().highWater - 1), 1)[0];
    if (
      latest?.sessionId !== view.session.id ||
      latest.type !== 'session.status' ||
      latest.payload['state'] !== snapshot.state ||
      latest.payload['status'] !== snapshot.nativeStatus
    ) {
      this.#events.append({
        sessionId: view.session.id,
        type: 'session.status',
        level: 'info',
        sensitivity: 'operational',
        retentionClass: 'lifecycle',
        ingestedAt: this.#now().toISOString(),
        sourceTimeProvenance: 'absent',
        payload: { state: snapshot.state, status: snapshot.nativeStatus },
      });
    }
    return view;
  }

  #latestPrompt(sessionId: string): { readonly latestPrompt?: PromptOutcomeRecord } {
    const latestPrompt = this.#promptOutcomes.getLatest(sessionId);
    return latestPrompt === undefined ? {} : { latestPrompt };
  }

  #reconcileUnknownApprovalOperation(entry: JournalEntry, approvalId: string): void {
    let current = entry;
    if (current.state === 'prepared') {
      this.#journal.transition(
        current.id,
        current.version,
        'failed',
        this.#now().toISOString(),
        'native_request_absent_before_send',
      );
      return;
    }
    if (current.state === 'sent') {
      current = this.#journal.transition(
        current.id,
        current.version,
        'unknown',
        this.#now().toISOString(),
      );
    }
    if (current.state === 'unknown') {
      this.#journal.transition(
        current.id,
        current.version,
        'reconciled',
        this.#now().toISOString(),
        `native_request_absent:${approvalId}`,
      );
    }
  }
}

function validateDefaultModel(providerId: string, modelId: string): void {
  if (
    providerId !== 'omniroute' ||
    modelId.length < 1 ||
    modelId.length > 200 ||
    !/^[a-zA-Z0-9._:/-]+$/u.test(modelId)
  ) {
    throw new Error('An explicit approved OmniRoute model is required.');
  }
}
