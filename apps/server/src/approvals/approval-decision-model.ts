import type { ApprovalRecord } from './approval-repository.js';
import type { SessionRecord } from '../sessions/session-repository.js';

export type ApprovalDecision = 'approve_once' | 'deny';

export interface ApprovalDecisionResult {
  readonly approvalId: string;
  readonly state: 'approved' | 'denied';
  readonly nativeDelivery: 'confirmed';
  readonly version: number;
  readonly replayed: boolean;
}

export interface ApprovalDecisionRequest {
  readonly approvalId: unknown;
  readonly projectId: unknown;
  readonly sessionId: unknown;
  readonly expectedVersion: unknown;
  readonly decision: unknown;
  readonly idempotencyKey: unknown;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly recentPassword: boolean;
  readonly correlationId: string;
  readonly authorize: () => boolean;
  readonly signal: AbortSignal;
}

export class ApprovalDecisionError extends Error {
  readonly code: 'invalid_request' | 'forbidden' | 'not_found' | 'conflict' | 'service_unavailable';

  constructor(code: ApprovalDecisionError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ApprovalDecisionError';
    this.code = code;
  }
}

export interface ValidDecisionInput {
  readonly approvalId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly expectedVersion: number;
  readonly decision: ApprovalDecision;
  readonly idempotencyKey: string;
}

export class AuditedDecisionError extends Error {
  readonly causeError: ApprovalDecisionError;

  constructor(causeError: ApprovalDecisionError) {
    super(causeError.message);
    this.causeError = causeError;
  }
}

export function validateDecisionRequest(request: ApprovalDecisionRequest): ValidDecisionInput {
  if (
    !validId(request.approvalId) ||
    !validId(request.projectId) ||
    !validId(request.sessionId) ||
    !Number.isSafeInteger(request.expectedVersion) ||
    typeof request.expectedVersion !== 'number' ||
    request.expectedVersion < 1 ||
    (request.decision !== 'approve_once' && request.decision !== 'deny') ||
    typeof request.idempotencyKey !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/u.test(request.idempotencyKey) ||
    !/^[A-Za-z0-9_-]{16,128}$/u.test(request.authSessionId) ||
    (request.actorId !== undefined && !/^[A-Za-z0-9_-]{16,128}$/u.test(request.actorId)) ||
    !/^[A-Za-z0-9_-]{16,128}$/u.test(request.correlationId)
  ) {
    throw new ApprovalDecisionError('invalid_request', 'Approval decision request is invalid.');
  }
  return {
    approvalId: request.approvalId,
    projectId: request.projectId,
    sessionId: request.sessionId,
    expectedVersion: request.expectedVersion,
    decision: request.decision,
    idempotencyKey: request.idempotencyKey,
  };
}

export function operationFor(decision: ApprovalDecision): string {
  return decision === 'approve_once' ? 'approval.once' : 'approval.reject';
}

export function decisionResult(
  approval: ApprovalRecord,
  replayed: boolean,
): ApprovalDecisionResult {
  if (approval.state !== 'approved' && approval.state !== 'denied') {
    throw new Error('Confirmed approval result has an invalid state.');
  }
  return {
    approvalId: approval.id,
    state: approval.state,
    nativeDelivery: 'confirmed',
    version: approval.version,
    replayed,
  };
}

export function outcomeForError(error: unknown): string {
  if (!(error instanceof ApprovalDecisionError)) return 'failed';
  if (error.code === 'forbidden') return 'denied';
  if (error.code === 'conflict') return 'stale_or_conflict';
  return error.code;
}

export function nativeSessionId(session: SessionRecord): string {
  if (session.nativeSessionId === undefined) {
    throw new ApprovalDecisionError('forbidden', 'Native session identity is unavailable.');
  }
  return session.nativeSessionId;
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/u.test(value)
  );
}
