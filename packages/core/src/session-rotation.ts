export const rotationStates = [
  'running',
  'rotation_requested',
  'checkpointing',
  'ready_to_rotate',
  'starting_next_session',
  'waiting_for_provider_quota',
  'paused_for_owner',
  'failed_recoverably',
  'stopped',
] as const;

export type RotationState = (typeof rotationStates)[number];

const rotationTransitions: Readonly<Record<RotationState, ReadonlySet<RotationState>>> = {
  running: new Set(['rotation_requested', 'paused_for_owner', 'stopped']),
  rotation_requested: new Set([
    'checkpointing',
    'waiting_for_provider_quota',
    'paused_for_owner',
    'failed_recoverably',
    'stopped',
  ]),
  checkpointing: new Set(['ready_to_rotate', 'paused_for_owner', 'failed_recoverably', 'stopped']),
  ready_to_rotate: new Set([
    'starting_next_session',
    'waiting_for_provider_quota',
    'paused_for_owner',
    'failed_recoverably',
    'stopped',
  ]),
  starting_next_session: new Set([
    'running',
    'waiting_for_provider_quota',
    'paused_for_owner',
    'failed_recoverably',
    'stopped',
  ]),
  waiting_for_provider_quota: new Set([
    'ready_to_rotate',
    'paused_for_owner',
    'failed_recoverably',
    'stopped',
  ]),
  paused_for_owner: new Set(['rotation_requested', 'ready_to_rotate', 'stopped']),
  failed_recoverably: new Set([
    'rotation_requested',
    'ready_to_rotate',
    'paused_for_owner',
    'stopped',
  ]),
  stopped: new Set(),
};

export function canTransitionRotation(from: RotationState, to: RotationState): boolean {
  return rotationTransitions[from].has(to);
}

export type ContextTelemetry =
  | {
      readonly status: 'known';
      readonly usedTokens: number;
      readonly limitTokens: number;
      readonly observedAt: string;
    }
  | {
      readonly status: 'unknown';
      readonly reason: string;
      readonly observedAt: string;
    };

export interface ContextThresholds {
  readonly softTokens: number;
  readonly hardTokens: number;
}

export const defaultContextThresholds: ContextThresholds = {
  softTokens: 60_000,
  hardTokens: 80_000,
};

export type ContextRotationDecision =
  'continue' | 'request_rotation' | 'block_new_work' | 'unknown';

export function evaluateContextRotation(
  telemetry: ContextTelemetry,
  thresholds: ContextThresholds = defaultContextThresholds,
): ContextRotationDecision {
  validateContextThresholds(thresholds);
  if (telemetry.status === 'unknown') return 'unknown';
  if (
    !Number.isSafeInteger(telemetry.usedTokens) ||
    telemetry.usedTokens < 0 ||
    !Number.isSafeInteger(telemetry.limitTokens) ||
    telemetry.limitTokens < 1 ||
    telemetry.usedTokens > telemetry.limitTokens ||
    !validTimestamp(telemetry.observedAt)
  ) {
    throw new Error('Context telemetry is invalid.');
  }
  if (telemetry.usedTokens >= thresholds.hardTokens) return 'block_new_work';
  if (telemetry.usedTokens >= thresholds.softTokens) return 'request_rotation';
  return 'continue';
}

export interface RotationCheckpointContent {
  readonly projectId: string;
  readonly taskId: string;
  readonly completedWork: readonly string[];
  readonly currentStep: string;
  readonly remainingWork: readonly string[];
  readonly unresolvedBlockers: readonly string[];
  readonly lastVerifiedTests: readonly string[];
  readonly sourceSessionId: string;
  readonly sourceNativeSessionId?: string;
  readonly safeNextAction: string;
}

export type ProviderQuotaAvailability =
  | {
      readonly status: 'available';
      readonly observedAt: string;
    }
  | {
      readonly status: 'quota_restricted';
      readonly observedAt: string;
      readonly retryAt?: string;
    }
  | {
      readonly status: 'unknown';
      readonly observedAt: string;
      readonly reason: string;
    };

export interface ProviderQuotaAvailabilityPort {
  check(signal: AbortSignal): Promise<ProviderQuotaAvailability>;
}

export function validateProviderQuotaAvailability(
  value: ProviderQuotaAvailability,
): ProviderQuotaAvailability {
  if (!validTimestamp(value.observedAt)) throw new Error('Provider quota timestamp is invalid.');
  if (value.status === 'available') return value;
  if (value.status === 'quota_restricted') {
    if (value.retryAt !== undefined && !validTimestamp(value.retryAt)) {
      throw new Error('Provider quota retry timestamp is invalid.');
    }
    return value;
  }
  if (value.reason.length < 1 || value.reason.length > 256 || value.reason.includes('\0')) {
    throw new Error('Provider quota unknown reason is invalid.');
  }
  return value;
}

export function validateRotationCheckpointContent(value: unknown): RotationCheckpointContent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Rotation checkpoint is invalid.');
  }
  const checkpoint = value as Partial<RotationCheckpointContent>;
  const {
    projectId,
    taskId,
    sourceSessionId,
    sourceNativeSessionId,
    currentStep,
    safeNextAction,
    completedWork,
    remainingWork,
    unresolvedBlockers,
    lastVerifiedTests,
  } = checkpoint;
  if (
    typeof projectId !== 'string' ||
    typeof taskId !== 'string' ||
    typeof sourceSessionId !== 'string' ||
    typeof currentStep !== 'string' ||
    typeof safeNextAction !== 'string' ||
    !Array.isArray(completedWork) ||
    !Array.isArray(remainingWork) ||
    !Array.isArray(unresolvedBlockers) ||
    !Array.isArray(lastVerifiedTests)
  ) {
    throw new Error('Rotation checkpoint is invalid.');
  }
  validateIdentifier(projectId, 'project identity');
  validateIdentifier(taskId, 'task identity');
  validateIdentifier(sourceSessionId, 'source session identity');
  if (sourceNativeSessionId !== undefined) {
    if (typeof sourceNativeSessionId !== 'string') {
      throw new Error('Rotation checkpoint native session identity is invalid.');
    }
    validateIdentifier(sourceNativeSessionId, 'native session identity');
  }
  validateText(currentStep, 'current step');
  validateText(safeNextAction, 'safe next action');
  validateList(completedWork, 'completed work');
  validateList(remainingWork, 'remaining work');
  validateList(unresolvedBlockers, 'unresolved blockers');
  validateList(lastVerifiedTests, 'verified tests');
  return checkpoint as RotationCheckpointContent;
}

function validateContextThresholds(thresholds: ContextThresholds): void {
  if (
    !Number.isSafeInteger(thresholds.softTokens) ||
    thresholds.softTokens < 1 ||
    !Number.isSafeInteger(thresholds.hardTokens) ||
    thresholds.hardTokens <= thresholds.softTokens ||
    thresholds.hardTokens > 10_000_000
  ) {
    throw new Error('Context thresholds are invalid.');
  }
}

function validateIdentifier(value: string, label: string): void {
  if (value.length < 1 || value.length > 256 || !/^[A-Za-z0-9._:/-]+$/u.test(value)) {
    throw new Error(`Rotation checkpoint ${label} is invalid.`);
  }
}

function validateText(value: string, label: string): void {
  if (value.length < 1 || value.length > 2_000 || value.includes('\0')) {
    throw new Error(`Rotation checkpoint ${label} is invalid.`);
  }
}

function validateList(value: readonly unknown[], label: string): void {
  if (value.length > 100) throw new Error(`Rotation checkpoint ${label} is invalid.`);
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`Rotation checkpoint ${label} is invalid.`);
    validateText(item, label);
  }
}

function validTimestamp(value: string): boolean {
  return value.length <= 35 && Number.isFinite(Date.parse(value));
}
