import { manualModelChoices, type ManualModelChoice } from '@agent-control-center/core';
import type { OpenCodePromptReceipt } from '@agent-control-center/adapter-opencode';

import type { SessionRecord } from './session-repository.js';

export type StartSessionErrorCode =
  | 'invalid_request'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'unsupported_capability'
  | 'resource_unavailable'
  | 'service_unavailable';

export class StartSessionError extends Error {
  readonly code: StartSessionErrorCode;

  constructor(code: StartSessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StartSessionError';
    this.code = code;
  }
}

export interface StartSessionRequest {
  readonly projectId: unknown;
  readonly idempotencyKey: unknown;
  readonly disposable: unknown;
  readonly modelChoice: unknown;
  readonly firstPrompt: unknown;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly localhost: boolean;
  readonly authorize: () => boolean;
  readonly signal: AbortSignal;
}

export interface StartSessionResult {
  readonly session: SessionRecord;
  readonly firstPrompt: OpenCodePromptReceipt & { readonly promptId: string };
  readonly replayed: boolean;
}

export interface ValidStartSessionInput {
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly modelChoice: ManualModelChoice;
  readonly firstPrompt: string;
}

export function validateStartSessionRequest(request: StartSessionRequest): ValidStartSessionInput {
  if (
    typeof request.projectId !== 'string' ||
    typeof request.idempotencyKey !== 'string' ||
    !validStartSessionId(request.projectId) ||
    !/^[A-Za-z0-9_-]{16,96}$/u.test(request.idempotencyKey) ||
    !(manualModelChoices as readonly unknown[]).includes(request.modelChoice) ||
    typeof request.firstPrompt !== 'string' ||
    request.firstPrompt.trim().length === 0 ||
    Buffer.byteLength(request.firstPrompt, 'utf8') > 64 * 1024 ||
    request.firstPrompt.includes('\0') ||
    !validStartSessionId(request.authSessionId) ||
    (request.actorId !== undefined && !validStartSessionId(request.actorId)) ||
    !validStartSessionId(request.correlationId)
  ) {
    throw new StartSessionError('invalid_request', 'Session start request is invalid.');
  }
  return {
    projectId: request.projectId,
    idempotencyKey: request.idempotencyKey,
    modelChoice: request.modelChoice as ManualModelChoice,
    firstPrompt: request.firstPrompt,
  };
}

export function validStartSessionId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value);
}

export function safeStartFailureReason(cause: unknown): string {
  if (cause instanceof StartSessionError) return cause.code;
  return 'runtime_or_native_start_failed';
}
