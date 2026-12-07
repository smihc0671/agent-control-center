import type {
  ContextTelemetry,
  RotationCheckpointContent,
  UnattendedTaskDefinition,
  UnattendedWorkerObservation,
} from '@agent-control-center/core';
import type {
  OpenCodeEndpoint,
  OpenCodeReconciliationSnapshot,
} from '@agent-control-center/adapter-opencode';

import type { UnattendedWorkerRecord } from './unattended-worker-repository.js';

export type OwnedUnattendedWorker = UnattendedWorkerRecord &
  Required<Pick<UnattendedWorkerRecord, 'runtimeId' | 'processIdentity' | 'nativeSessionId'>> & {
    readonly endpoint: OpenCodeEndpoint;
  };

export function hasRuntimeIdentity(
  worker: UnattendedWorkerRecord,
): worker is UnattendedWorkerRecord &
  Required<Pick<UnattendedWorkerRecord, 'runtimeId' | 'processIdentity'>> {
  return worker.runtimeId !== undefined && worker.processIdentity !== undefined;
}

export function hasCompleteIdentity(
  worker: UnattendedWorkerRecord,
): worker is UnattendedWorkerRecord &
  Required<Pick<UnattendedWorkerRecord, 'runtimeId' | 'processIdentity' | 'nativeSessionId'>> {
  return hasRuntimeIdentity(worker) && worker.nativeSessionId !== undefined;
}

export function workerObservation(
  snapshot: OpenCodeReconciliationSnapshot,
  observedAt: string,
): UnattendedWorkerObservation {
  const context = unknownContext(observedAt);
  if (snapshot.state === 'waiting_for_approval') {
    if (snapshot.approvals.length < 1) throw new Error('OpenCode approval state is inconsistent.');
    return {
      status: 'waiting_for_approval',
      pendingApprovalCount: snapshot.approvals.length,
      context,
    };
  }
  if (snapshot.state === 'failed') {
    return { status: 'failed', failureCode: 'native_session_failed', context };
  }
  return { status: snapshot.state === 'running' ? 'running' : 'idle', context };
}

export function unknownContext(observedAt: string): ContextTelemetry {
  return {
    status: 'unknown',
    reason: 'Pinned OpenCode context occupancy is unavailable.',
    observedAt,
  };
}

export function validateTaskRoute(task: UnattendedTaskDefinition): void {
  if (task.execution !== 'cloud_required') {
    throw new Error('Unattended worker requires the approved cloud route.');
  }
}

export function parseWorkerAttempt(idempotencyKey: string, taskId: string): number {
  const match = new RegExp(`^unattended-${escapeRegExp(taskId)}-attempt-(\\d+)$`, 'u').exec(
    idempotencyKey,
  );
  const attempt = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error('Unattended worker start idempotency key is invalid.');
  }
  return attempt;
}

export function workerPrompt(
  task: UnattendedTaskDefinition,
  workerSessionId: string,
  checkpoint: RotationCheckpointContent | undefined,
): string {
  return [
    `Task ${task.id}: ${task.title}`,
    task.instruction,
    `Worker identity: ${workerSessionId}`,
    checkpoint === undefined
      ? 'No prior checkpoint.'
      : `Verified checkpoint: ${JSON.stringify(checkpoint)}`,
    'Complete one bounded task. Completion and checkpoints are accepted only through the control center structured protocol; tool-like plain text is not accepted as a protocol message.',
  ].join('\n\n');
}

export function boundedWorkerTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) {
    throw new Error('Unattended worker timeout is invalid.');
  }
  return value;
}

export function throwIfWorkerAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
