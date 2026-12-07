import { createHash } from 'node:crypto';

import type { SessionState } from '@agent-control-center/core';

import type { SessionRecord } from './session-repository.js';

export type StopSessionErrorCode =
  'invalid_request' | 'forbidden' | 'not_found' | 'conflict' | 'service_unavailable';

export class StopSessionError extends Error {
  readonly code: StopSessionErrorCode;

  constructor(code: StopSessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StopSessionError';
    this.code = code;
  }
}

export interface StopSessionRequest {
  readonly sessionId: unknown;
  readonly projectId: unknown;
  readonly expectedVersion: unknown;
  readonly idempotencyKey: unknown;
  readonly authSessionId: string;
  readonly actorId?: string;
  readonly correlationId: string;
  readonly authorize: () => boolean;
  readonly signal: AbortSignal;
  readonly gracefulTimeoutMilliseconds: number;
  readonly forceTimeoutMilliseconds: number;
}

export interface StopSessionResult {
  readonly session: SessionRecord;
  readonly status: 'stopped' | 'already_exited' | 'stop_failed';
  readonly forced: boolean;
  readonly replayed: boolean;
  readonly latchLocked: boolean;
}

export interface ValidStopSessionInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export function validateStopSessionRequest(request: StopSessionRequest): ValidStopSessionInput {
  if (
    typeof request.sessionId !== 'string' ||
    typeof request.projectId !== 'string' ||
    typeof request.idempotencyKey !== 'string' ||
    typeof request.expectedVersion !== 'number' ||
    !validId(request.sessionId) ||
    !validId(request.projectId) ||
    !/^[A-Za-z0-9_-]{16,80}$/u.test(request.idempotencyKey) ||
    !validId(request.authSessionId) ||
    (request.actorId !== undefined && !validId(request.actorId)) ||
    !validId(request.correlationId) ||
    !Number.isSafeInteger(request.expectedVersion) ||
    request.expectedVersion < 1 ||
    !validTimeout(request.gracefulTimeoutMilliseconds) ||
    !validTimeout(request.forceTimeoutMilliseconds)
  ) {
    throw new StopSessionError('invalid_request', 'Session stop request is invalid.');
  }
  return {
    sessionId: request.sessionId,
    projectId: request.projectId,
    expectedVersion: request.expectedVersion,
    idempotencyKey: request.idempotencyKey,
  };
}

export function isTerminalSession(session: SessionRecord): boolean {
  return session.state === 'stopped' || session.state === 'failed' || session.state === 'completed';
}

export function encodeStopResult(
  input: ValidStopSessionInput,
  status: 'stopped' | 'already_exited',
  state: SessionState,
  forced: boolean,
): string {
  return JSON.stringify({ requestFingerprint: requestFingerprint(input), status, state, forced });
}

export function decodeStopResult(value: string | undefined, input: ValidStopSessionInput) {
  if (value === undefined) throw new StopSessionError('conflict', 'Stop result is unavailable.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new StopSessionError('conflict', 'Stop result is invalid.', { cause: error });
  }
  const result = parsed as {
    requestFingerprint?: unknown;
    status?: unknown;
    state?: unknown;
    forced?: unknown;
  };
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    result.requestFingerprint !== requestFingerprint(input) ||
    (result.status !== 'stopped' && result.status !== 'already_exited') ||
    !['stopped', 'failed', 'completed'].includes(String(result.state)) ||
    typeof result.forced !== 'boolean'
  ) {
    throw new StopSessionError('conflict', 'Stop result is invalid.');
  }
  return result as {
    status: 'stopped' | 'already_exited';
    state: 'stopped' | 'failed' | 'completed';
    forced: boolean;
  };
}

function validId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value);
}

function validTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 300_000;
}

function requestFingerprint(input: ValidStopSessionInput): string {
  return createHash('sha256')
    .update(input.sessionId)
    .update('\0')
    .update(input.projectId)
    .update('\0')
    .update(String(input.expectedVersion))
    .digest('base64url');
}
