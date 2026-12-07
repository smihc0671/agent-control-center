import type { ExecutionGateState } from './types.js';

export interface EmergencyStopSummary {
  readonly status: 'stopped' | 'attention_required';
  readonly executionLocked: true;
  readonly latchPersisted: boolean;
  readonly targetCount: number;
  readonly stoppedCount: number;
  readonly forcedCount: number;
  readonly replayed: boolean;
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Safety state is unverified. Refresh before continuing.');
  return value as Record<string, unknown>;
}
export function executionGate(value: unknown): ExecutionGateState {
  const v = record(value);
  if (
    !['locked', 'unlocked'].includes(String(v['status'])) ||
    typeof v['generation'] !== 'number' ||
    !Number.isSafeInteger(v['generation']) ||
    v['generation'] < 1 ||
    (v['reason'] !== undefined && (typeof v['reason'] !== 'string' || v['reason'].length > 512)) ||
    (v['emergencyStopAvailable'] !== undefined && typeof v['emergencyStopAvailable'] !== 'boolean')
  )
    throw new Error('Safety state is unverified. Refresh before continuing.');
  return {
    status: v['status'] as ExecutionGateState['status'],
    generation: v['generation'],
    ...(v['reason'] === undefined ? {} : { reason: v['reason'] }),
    ...(v['emergencyStopAvailable'] === undefined
      ? {}
      : { emergencyStopAvailable: v['emergencyStopAvailable'] }),
  };
}
export function emergencyResult(value: unknown): EmergencyStopSummary {
  const v = record(value);
  if (
    (v['status'] !== 'stopped' && v['status'] !== 'attention_required') ||
    v['executionLocked'] !== true ||
    typeof v['latchPersisted'] !== 'boolean' ||
    typeof v['replayed'] !== 'boolean'
  )
    throw new Error(
      'Emergency outcome is unverified. Refresh safety state; do not assume stopped.',
    );
  const counts = ['targetCount', 'stoppedCount', 'forcedCount'] as const;
  for (const key of counts)
    if (typeof v[key] !== 'number' || !Number.isSafeInteger(v[key]) || v[key] < 0 || v[key] > 1_000)
      throw new Error('Emergency outcome is unverified.');
  const targetCount = v['targetCount'] as number,
    stoppedCount = v['stoppedCount'] as number,
    forcedCount = v['forcedCount'] as number;
  if (
    stoppedCount > targetCount ||
    forcedCount > targetCount ||
    (v['status'] === 'stopped' && stoppedCount !== targetCount)
  )
    throw new Error('Emergency outcome is unverified.');
  return {
    status: v['status'],
    executionLocked: true,
    latchPersisted: v['latchPersisted'],
    replayed: v['replayed'],
    targetCount,
    stoppedCount,
    forcedCount,
  };
}

export function unlockResult(value: unknown): ExecutionGateState {
  const v = record(value);
  if (typeof v['locked'] !== 'boolean')
    throw new Error('Safety unlock acknowledgement is unverified.');
  return executionGate({
    status: v['locked'] ? 'locked' : 'unlocked',
    generation: v['generation'],
    ...(v['reason'] === undefined ? {} : { reason: v['reason'] }),
  });
}
