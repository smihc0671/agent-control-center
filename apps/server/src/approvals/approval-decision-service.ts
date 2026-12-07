import {
  listOpenCodePendingPermissions,
  OpenCodeApprovalReplyError,
  replyToOpenCodePermission,
  type OpenCodeEndpoint,
  type OpenCodePendingPermission,
} from '@agent-control-center/adapter-opencode';
import type { PolicyDocument } from '@agent-control-center/contracts';
import {
  evaluatePolicy,
  mostRestrictivePolicyDecision,
  type PolicyDecision,
  type PolicyRequest,
} from '@agent-control-center/core';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProjectRecord, ProjectService } from '../projects/project-service.js';
import type { SafetyRepository } from '../safety/safety-repository.js';
import type { SessionRecord, SessionRepository } from '../sessions/session-repository.js';
import { appendApprovalAudit } from './approval-audit.js';
import {
  AuditedDecisionError,
  ApprovalDecisionError,
  decisionResult,
  nativeSessionId,
  operationFor,
  outcomeForError,
  validateDecisionRequest,
  type ApprovalDecisionRequest,
  type ApprovalDecisionResult,
  type ValidDecisionInput,
} from './approval-decision-model.js';
import { ApprovalRepository, type ApprovalRecord } from './approval-repository.js';

export {
  ApprovalDecisionError,
  type ApprovalDecisionRequest,
  type ApprovalDecisionResult,
} from './approval-decision-model.js';

type NativeList = typeof listOpenCodePendingPermissions;
type NativeReply = typeof replyToOpenCodePermission;

export class ApprovalDecisionService {
  readonly #database: DatabaseConnection;
  readonly #approvals: ApprovalRepository;
  readonly #sessions: Pick<SessionRepository, 'get'>;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #safety: Pick<SafetyRepository, 'getLatch'>;
  readonly #journal: OperationJournal;
  readonly #audit: AuditRepository;
  readonly #policy: PolicyDocument;
  readonly #classify: (project: ProjectRecord, action: string, resource: string) => PolicyRequest;
  readonly #endpoint: OpenCodeEndpoint;
  readonly #listNative: NativeList;
  readonly #replyNative: NativeReply;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    dependencies: {
      readonly sessions: Pick<SessionRepository, 'get'>;
      readonly projects: Pick<ProjectService, 'revalidateForOperation'>;
      readonly safety: Pick<SafetyRepository, 'getLatch'>;
      readonly policy: PolicyDocument;
      readonly classify: (
        project: ProjectRecord,
        action: string,
        resource: string,
      ) => PolicyRequest;
      readonly endpoint: OpenCodeEndpoint;
      readonly listNative?: NativeList;
      readonly replyNative?: NativeReply;
      readonly now?: () => Date;
    },
  ) {
    this.#database = database;
    this.#approvals = new ApprovalRepository(database);
    this.#sessions = dependencies.sessions;
    this.#projects = dependencies.projects;
    this.#safety = dependencies.safety;
    this.#journal = new OperationJournal(database);
    this.#audit = new AuditRepository(database);
    this.#policy = dependencies.policy;
    this.#classify = dependencies.classify;
    this.#endpoint = dependencies.endpoint;
    this.#listNative = dependencies.listNative ?? listOpenCodePendingPermissions;
    this.#replyNative = dependencies.replyNative ?? replyToOpenCodePermission;
    this.#now = dependencies.now ?? (() => new Date());
  }
  async decide(request: ApprovalDecisionRequest): Promise<ApprovalDecisionResult> {
    let input: ValidDecisionInput;
    try {
      input = validateDecisionRequest(request);
    } catch (error) {
      this.#auditOutcome(request, 'invalid_request');
      throw error;
    }
    try {
      return await this.#decide(input, request);
    } catch (error) {
      if (!(error instanceof AuditedDecisionError)) {
        this.#auditOutcome(request, outcomeForError(error), input);
      }
      throw error instanceof AuditedDecisionError ? error.causeError : error;
    }
  }

  async #decide(
    input: ValidDecisionInput,
    request: ApprovalDecisionRequest,
  ): Promise<ApprovalDecisionResult> {
    this.#requireAuthorization(request);
    const approval = this.#getApproval(input.approvalId);
    const session = this.#requireBinding(approval, input);
    const operationType = operationFor(input.decision);
    const existing = this.#journal.getByKey(input.idempotencyKey);
    if (existing !== undefined) {
      return this.#resolveReplay(existing, approval, input, request);
    }
    this.#requireActionable(approval, input.expectedVersion);
    this.#requireSessionState(session);
    this.#requireUnlocked();

    const pending = await this.#listNative({
      endpoint: this.#endpoint,
      directory: (await this.#projects.revalidateForOperation(input.projectId, true)).canonicalRoot,
      nativeSessionId: nativeSessionId(session),
      signal: request.signal,
    });

    const project = await this.#projects.revalidateForOperation(input.projectId, true);
    this.#requireAuthorization(request);
    this.#requireUnlocked();
    const currentApproval = this.#getApproval(input.approvalId);
    const currentSession = this.#requireBinding(currentApproval, input);
    this.#requireActionable(currentApproval, input.expectedVersion);
    this.#requireSessionState(currentSession);
    const native = this.#exactNativeRequest(currentApproval, pending);
    const policy = this.#evaluatePolicy(project, native);
    if (input.decision === 'approve_once') {
      if (policy.effect === 'deny' || policy.risk === 'high') {
        throw new ApprovalDecisionError('forbidden', 'Current policy denies this approval.');
      }
      if (policy.effect !== currentApproval.policyEffect || policy.risk !== currentApproval.risk) {
        throw new ApprovalDecisionError('conflict', 'Approval policy classification changed.');
      }
    }

    const sent = this.#prepareIntent(operationType, input, request, policy);

    try {
      await this.#replyNative({
        endpoint: this.#endpoint,
        directory: project.canonicalRoot,
        nativeSessionId: nativeSessionId(currentSession),
        nativePermissionId: native.nativeId,
        reply: input.decision === 'approve_once' ? 'once' : 'reject',
        signal: request.signal,
      });
    } catch (error) {
      const unknown = !(error instanceof OpenCodeApprovalReplyError) || error.outcome === 'unknown';
      this.#database.transaction(() => {
        this.#journal.transition(
          sent.id,
          sent.version,
          unknown ? 'unknown' : 'failed',
          this.#now().toISOString(),
        );
        if (unknown) {
          this.#approvals.transition({
            id: currentApproval.id,
            expectedVersion: currentApproval.version,
            state: 'pending',
            nativeDelivery: 'unknown',
            occurredAt: this.#now().toISOString(),
          });
        }
        this.#auditOutcome(request, unknown ? 'unknown' : 'native_rejected', input, policy);
      });
      const code = unknown ? 'service_unavailable' : 'conflict';
      const message = unknown ? 'Approval outcome is unknown.' : 'Native approval was rejected.';
      throw new AuditedDecisionError(new ApprovalDecisionError(code, message, { cause: error }));
    }

    try {
      return this.#database.transaction(() => {
        this.#journal.transition(
          sent.id,
          sent.version,
          'confirmed',
          this.#now().toISOString(),
          currentApproval.id,
        );
        const updated = this.#approvals.transition({
          id: currentApproval.id,
          expectedVersion: currentApproval.version,
          state: input.decision === 'approve_once' ? 'approved' : 'denied',
          nativeDelivery: 'confirmed',
          occurredAt: this.#now().toISOString(),
        });
        this.#auditOutcome(request, 'succeeded', input, policy);
        return decisionResult(updated, false);
      });
    } catch (error) {
      try {
        this.#journal.transition(sent.id, sent.version, 'unknown', this.#now().toISOString());
      } catch {
        // The durable sent state still blocks replay if SQLite cannot record unknown.
      }
      try {
        this.#approvals.transition({
          id: currentApproval.id,
          expectedVersion: currentApproval.version,
          state: 'pending',
          nativeDelivery: 'unknown',
          occurredAt: this.#now().toISOString(),
        });
      } catch {
        // Reconciliation treats either a sent journal or unknown delivery as unresolved.
      }
      throw new ApprovalDecisionError(
        'service_unavailable',
        'Approval was sent but local confirmation requires reconciliation.',
        { cause: error },
      );
    }
  }

  #resolveReplay(
    entry: JournalEntry,
    approval: ApprovalRecord,
    input: ValidDecisionInput,
    request: ApprovalDecisionRequest,
  ): ApprovalDecisionResult {
    const expectedState = input.decision === 'approve_once' ? 'approved' : 'denied';
    if (
      entry.operationType === operationFor(input.decision) &&
      entry.targetId === approval.id &&
      entry.state === 'confirmed' &&
      approval.state === expectedState &&
      approval.nativeDelivery === 'confirmed'
    ) {
      this.#auditOutcome(request, 'replayed', input);
      return decisionResult(approval, true);
    }
    throw new ApprovalDecisionError('conflict', 'Approval decision cannot be replayed.');
  }

  #prepareIntent(
    operationType: string,
    input: ValidDecisionInput,
    request: ApprovalDecisionRequest,
    policy: PolicyDecision,
  ): JournalEntry {
    try {
      return this.#database.transaction(() => {
        if (this.#journal.getUnresolvedByTarget(input.approvalId) !== undefined) {
          throw new ApprovalDecisionError('conflict', 'Approval decision is already in progress.');
        }
        const prepared = this.#journal.prepare({
          idempotencyKey: input.idempotencyKey,
          operationType,
          targetId: input.approvalId,
          occurredAt: this.#now().toISOString(),
        });
        if (prepared.state !== 'prepared') {
          throw new ApprovalDecisionError('conflict', 'Approval decision cannot be replayed.');
        }
        this.#auditOutcome(request, 'attempted', input, policy);
        return this.#journal.transition(
          prepared.id,
          prepared.version,
          'sent',
          this.#now().toISOString(),
        );
      });
    } catch (error) {
      if (error instanceof ApprovalDecisionError) throw error;
      throw new ApprovalDecisionError(
        'service_unavailable',
        'Approval intent could not be persisted.',
        { cause: error },
      );
    }
  }

  #getApproval(id: string): ApprovalRecord {
    try {
      return this.#approvals.getRequired(id);
    } catch {
      throw new ApprovalDecisionError('not_found', 'Approval was not found.');
    }
  }

  #requireBinding(approval: ApprovalRecord, input: ValidDecisionInput): SessionRecord {
    const session = this.#sessions.get(input.sessionId);
    if (
      session === undefined ||
      approval.sessionId !== session.id ||
      session.projectId !== input.projectId ||
      session.adapterType !== 'opencode' ||
      session.nativeSessionId === undefined ||
      session.processIdentity === undefined
    ) {
      throw new ApprovalDecisionError('forbidden', 'Approval identity binding is invalid.');
    }
    return session;
  }

  #requireActionable(approval: ApprovalRecord, expectedVersion: number): void {
    if (approval.version !== expectedVersion) {
      throw new ApprovalDecisionError('conflict', 'Approval version is stale.');
    }
    if (approval.state !== 'pending' || approval.nativeDelivery !== 'pending') {
      throw new ApprovalDecisionError('conflict', 'Approval is no longer actionable.');
    }
    if (Date.parse(approval.expiresAt) <= this.#now().getTime()) {
      this.#approvals.transition({
        id: approval.id,
        expectedVersion: approval.version,
        state: 'expired',
        nativeDelivery: 'reconciled',
        occurredAt: this.#now().toISOString(),
      });
      throw new ApprovalDecisionError('conflict', 'Approval has expired.');
    }
  }

  #requireSessionState(session: SessionRecord): void {
    if (session.state !== 'waiting_for_approval' || session.controlStatus !== 'normal') {
      throw new ApprovalDecisionError('conflict', 'Session is not waiting for this approval.');
    }
  }
  #requireUnlocked(): void {
    if (this.#safety.getLatch().locked) {
      throw new ApprovalDecisionError('forbidden', 'Emergency safety lock is active.');
    }
  }
  #requireAuthorization(request: ApprovalDecisionRequest): void {
    if (!request.recentPassword || !request.authorize()) {
      throw new ApprovalDecisionError(
        'forbidden',
        'Recent authenticated authorization is required.',
      );
    }
  }
  #evaluatePolicy(project: ProjectRecord, native: OpenCodePendingPermission): PolicyDecision {
    return mostRestrictivePolicyDecision(
      native.resources.map((resource) =>
        evaluatePolicy(this.#policy, this.#classify(project, native.action, resource)),
      ),
    );
  }
  #exactNativeRequest(
    approval: ApprovalRecord,
    pending: readonly OpenCodePendingPermission[],
  ): OpenCodePendingPermission {
    const matches = pending.filter((candidate) => candidate.nativeId === approval.nativeId);
    const native = matches[0];
    if (matches.length === 0) {
      this.#approvals.transition({
        id: approval.id,
        expectedVersion: approval.version,
        state: 'expired',
        nativeDelivery: 'reconciled',
        occurredAt: this.#now().toISOString(),
      });
      throw new ApprovalDecisionError('conflict', 'Native approval is no longer pending.');
    }
    if (
      matches.length !== 1 ||
      native === undefined ||
      native.action !== approval.action ||
      JSON.stringify(native.resources) !== JSON.stringify(approval.resources)
    ) {
      throw new ApprovalDecisionError(
        'conflict',
        'Native approval identity is ambiguous or mismatched.',
      );
    }
    return native;
  }
  #auditOutcome(
    request: ApprovalDecisionRequest,
    outcome: string,
    input?: ValidDecisionInput,
    policy?: PolicyDecision,
  ): void {
    appendApprovalAudit(this.#audit, this.#now().toISOString(), request, outcome, input, policy);
  }
}
