import type {
  ContextTelemetry,
  ProviderQuotaAvailability,
  RotationCheckpointContent,
} from './session-rotation.js';
import { validateRotationCheckpointContent } from './session-rotation.js';
import type {
  ExecutionClassification,
  ReasoningRequirement,
  TaskWorkKind,
} from './task-execution.js';

export const unattendedTaskStates = [
  'queued',
  'starting_worker',
  'running',
  'waiting_for_approval',
  'checkpoint_requested',
  'checkpointing',
  'ready_to_continue',
  'waiting_for_provider_quota',
  'stopping_worker',
  'paused_for_owner',
  'completed',
  'failed',
  'attention_required',
  'cancelled',
] as const;

export type UnattendedTaskState = (typeof unattendedTaskStates)[number];

const transitions: Readonly<Record<UnattendedTaskState, ReadonlySet<UnattendedTaskState>>> = {
  queued: new Set([
    'starting_worker',
    'waiting_for_provider_quota',
    'paused_for_owner',
    'attention_required',
    'cancelled',
  ]),
  starting_worker: new Set([
    'running',
    'waiting_for_provider_quota',
    'attention_required',
    'cancelled',
  ]),
  running: new Set([
    'waiting_for_approval',
    'checkpoint_requested',
    'stopping_worker',
    'failed',
    'attention_required',
    'cancelled',
  ]),
  waiting_for_approval: new Set(['running', 'stopping_worker', 'attention_required', 'cancelled']),
  checkpoint_requested: new Set([
    'checkpointing',
    'stopping_worker',
    'attention_required',
    'cancelled',
  ]),
  checkpointing: new Set([
    'ready_to_continue',
    'stopping_worker',
    'paused_for_owner',
    'attention_required',
    'cancelled',
  ]),
  ready_to_continue: new Set([
    'starting_worker',
    'waiting_for_provider_quota',
    'paused_for_owner',
    'attention_required',
    'cancelled',
  ]),
  waiting_for_provider_quota: new Set([
    'ready_to_continue',
    'paused_for_owner',
    'attention_required',
    'cancelled',
  ]),
  stopping_worker: new Set([
    'ready_to_continue',
    'completed',
    'failed',
    'attention_required',
    'cancelled',
  ]),
  paused_for_owner: new Set(['queued', 'ready_to_continue', 'cancelled']),
  completed: new Set(),
  failed: new Set(),
  attention_required: new Set(['queued', 'ready_to_continue', 'cancelled']),
  cancelled: new Set(),
};

export function canTransitionUnattendedTask(
  from: UnattendedTaskState,
  to: UnattendedTaskState,
): boolean {
  return transitions[from].has(to);
}

export interface UnattendedTaskDefinition {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly instruction: string;
  readonly kind: TaskWorkKind;
  readonly reasoning: ReasoningRequirement;
  readonly execution: ExecutionClassification;
  readonly priority: number;
  readonly maximumAttempts: number;
  readonly providerId: 'omniroute';
  readonly modelId: string;
}

export const unattendedWorkerProtocolVersion = 1 as const;

export type UnattendedWorkerProtocolMessage =
  | {
      readonly protocol: typeof unattendedWorkerProtocolVersion;
      readonly type: 'checkpoint';
      readonly taskId: string;
      readonly checkpoint: RotationCheckpointContent;
    }
  | {
      readonly protocol: typeof unattendedWorkerProtocolVersion;
      readonly type: 'completed';
      readonly taskId: string;
      readonly summary: string;
      readonly verifiedTests: readonly string[];
    }
  | {
      readonly protocol: typeof unattendedWorkerProtocolVersion;
      readonly type: 'failed';
      readonly taskId: string;
      readonly failureCode: string;
      readonly summary: string;
    };

export function parseUnattendedWorkerProtocol(
  value: unknown,
  expectedTaskId: string,
): UnattendedWorkerProtocolMessage {
  if (expectedTaskId.length < 1 || expectedTaskId.length > 128) {
    throw new Error('Unattended worker task identity is invalid.');
  }
  const record = asRecord(value);
  if (
    record === undefined ||
    record['protocol'] !== unattendedWorkerProtocolVersion ||
    record['taskId'] !== expectedTaskId
  ) {
    throw new Error('Unattended worker protocol identity is invalid.');
  }
  if (record['type'] === 'checkpoint') {
    const checkpoint = validateRotationCheckpointContent(record['checkpoint']);
    if (checkpoint.taskId !== expectedTaskId) {
      throw new Error('Unattended worker checkpoint task identity is invalid.');
    }
    return { protocol: 1, type: 'checkpoint', taskId: expectedTaskId, checkpoint };
  }
  if (record['type'] === 'completed') {
    return {
      protocol: 1,
      type: 'completed',
      taskId: expectedTaskId,
      summary: protocolText(record['summary'], 'summary'),
      verifiedTests: protocolList(record['verifiedTests'], 'verified tests'),
    };
  }
  if (record['type'] === 'failed') {
    const failureCode = record['failureCode'];
    if (
      typeof failureCode !== 'string' ||
      failureCode.length < 1 ||
      failureCode.length > 128 ||
      !/^[A-Za-z0-9._:-]+$/u.test(failureCode)
    ) {
      throw new Error('Unattended worker failure code is invalid.');
    }
    return {
      protocol: 1,
      type: 'failed',
      taskId: expectedTaskId,
      failureCode,
      summary: protocolText(record['summary'], 'summary'),
    };
  }
  throw new Error('Unattended worker protocol type is invalid.');
}

export interface ObservedUsage {
  readonly observedAt: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly estimatedCost?: number;
  readonly estimate: boolean;
}

export type UnattendedWorkerObservation =
  | {
      readonly status: 'running' | 'idle';
      readonly context: ContextTelemetry;
      readonly usage?: ObservedUsage;
    }
  | {
      readonly status: 'waiting_for_approval';
      readonly pendingApprovalCount: number;
      readonly context: ContextTelemetry;
      readonly usage?: ObservedUsage;
    }
  | {
      readonly status: 'completed';
      readonly completionEvidence: 'verified_worker_protocol';
      readonly context: ContextTelemetry;
      readonly usage?: ObservedUsage;
    }
  | {
      readonly status: 'failed';
      readonly failureCode: string;
      readonly context: ContextTelemetry;
      readonly usage?: ObservedUsage;
    };

export function validateUnattendedWorkerObservation(value: unknown): UnattendedWorkerObservation {
  const record = asRecord(value);
  if (record === undefined) throw new Error('Unattended worker observation is invalid.');
  const context = validateContext(record['context']);
  const usage = record['usage'] === undefined ? undefined : validateUsage(record['usage']);
  const common = { context, ...(usage === undefined ? {} : { usage }) };
  if (record['status'] === 'running' || record['status'] === 'idle') {
    return { status: record['status'], ...common };
  }
  if (record['status'] === 'waiting_for_approval') {
    const pendingApprovalCount = record['pendingApprovalCount'];
    if (
      !Number.isSafeInteger(pendingApprovalCount) ||
      (pendingApprovalCount as number) < 1 ||
      (pendingApprovalCount as number) > 1_000
    ) {
      throw new Error('Unattended worker pending approval count is invalid.');
    }
    return {
      status: 'waiting_for_approval',
      pendingApprovalCount: pendingApprovalCount as number,
      ...common,
    };
  }
  if (record['status'] === 'completed') {
    if (record['completionEvidence'] !== 'verified_worker_protocol') {
      throw new Error('Unattended worker completion evidence is invalid.');
    }
    return {
      status: 'completed',
      completionEvidence: 'verified_worker_protocol',
      ...common,
    };
  }
  if (record['status'] === 'failed') {
    const failureCode = protocolCode(record['failureCode'], 'failure code');
    return { status: 'failed', failureCode, ...common };
  }
  throw new Error('Unattended worker observation status is invalid.');
}

export interface UnattendedWorkerPort {
  start(input: {
    readonly task: UnattendedTaskDefinition;
    readonly checkpoint?: RotationCheckpointContent;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly sessionId: string }>;
  observe(sessionId: string, signal: AbortSignal): Promise<UnattendedWorkerObservation>;
  requestCheckpoint(
    sessionId: string,
    task: UnattendedTaskDefinition,
    signal: AbortSignal,
  ): Promise<RotationCheckpointContent>;
  reconcileStart(
    task: UnattendedTaskDefinition,
    attempt: number,
    signal: AbortSignal,
  ): Promise<
    { readonly status: 'not_started' } | { readonly status: 'started'; readonly sessionId: string }
  >;
  reconcileStop(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ readonly status: 'stopped' } | { readonly status: 'unknown' }>;
  stop(
    sessionId: string,
    reason: 'rotation' | 'completion' | 'owner_cancelled' | 'emergency_stop' | 'host_shutdown',
    signal: AbortSignal,
  ): Promise<{ readonly stopped: boolean }>;
}

export interface UnattendedQuotaPort {
  check(task: UnattendedTaskDefinition, signal: AbortSignal): Promise<ProviderQuotaAvailability>;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function protocolText(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 2_000 ||
    value.includes('\0')
  ) {
    throw new Error(`Unattended worker protocol ${label} is invalid.`);
  }
  return value;
}

function protocolCode(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  ) {
    throw new Error(`Unattended worker ${label} is invalid.`);
  }
  return value;
}

function protocolList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error(`Unattended worker protocol ${label} are invalid.`);
  }
  return value.map((item) => protocolText(item, label));
}

function validateContext(value: unknown): ContextTelemetry {
  const record = asRecord(value);
  if (record === undefined || !validTimestamp(record['observedAt'])) {
    throw new Error('Unattended worker context telemetry is invalid.');
  }
  if (record['status'] === 'known') {
    const usedTokens = record['usedTokens'];
    const limitTokens = record['limitTokens'];
    if (
      !isSafeInteger(usedTokens) ||
      usedTokens < 0 ||
      !isSafeInteger(limitTokens) ||
      limitTokens < 1 ||
      usedTokens > limitTokens
    ) {
      throw new Error('Unattended worker context telemetry is invalid.');
    }
    return {
      status: 'known',
      usedTokens,
      limitTokens,
      observedAt: record['observedAt'],
    };
  }
  if (record['status'] === 'unknown') {
    return {
      status: 'unknown',
      reason: protocolText(record['reason'], 'context reason'),
      observedAt: record['observedAt'],
    };
  }
  throw new Error('Unattended worker context telemetry is invalid.');
}

function validateUsage(value: unknown): ObservedUsage {
  const record = asRecord(value);
  if (
    record === undefined ||
    !validTimestamp(record['observedAt']) ||
    typeof record['estimate'] !== 'boolean'
  ) {
    throw new Error('Unattended worker usage is invalid.');
  }
  const inputTokens = optionalNonnegativeInteger(record['inputTokens']);
  const outputTokens = optionalNonnegativeInteger(record['outputTokens']);
  const estimatedCost = record['estimatedCost'];
  if (
    estimatedCost !== undefined &&
    (typeof estimatedCost !== 'number' || !Number.isFinite(estimatedCost) || estimatedCost < 0)
  ) {
    throw new Error('Unattended worker usage is invalid.');
  }
  return {
    observedAt: record['observedAt'],
    estimate: record['estimate'],
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(estimatedCost === undefined ? {} : { estimatedCost }),
  };
}

function optionalNonnegativeInteger(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isSafeInteger(value) || value < 0) {
    throw new Error('Unattended worker usage is invalid.');
  }
  return value;
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 35 && Number.isFinite(Date.parse(value));
}
