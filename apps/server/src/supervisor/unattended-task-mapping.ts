import { createHash } from 'node:crypto';

import {
  type ObservedUsage,
  type RotationCheckpointContent,
  type UnattendedTaskDefinition,
  type UnattendedTaskState,
  validateRotationCheckpointContent,
} from '@agent-control-center/core';

import type {
  UnattendedSupervisorControl,
  UnattendedTaskRecord,
} from './unattended-task-repository.js';

export interface UnattendedControlRow {
  readonly enabled: number;
  readonly paused: number;
  readonly generation: number;
  readonly reason: string;
  readonly updated_at: string;
}

export interface UnattendedTaskRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly instruction: string;
  readonly kind: UnattendedTaskDefinition['kind'];
  readonly reasoning: UnattendedTaskDefinition['reasoning'];
  readonly execution: UnattendedTaskDefinition['execution'];
  readonly priority: number;
  readonly state: UnattendedTaskState;
  readonly reason: string;
  readonly provider_id: 'omniroute';
  readonly model_id: string;
  readonly attempt: number;
  readonly maximum_attempts: number;
  readonly worker_session_id: string | null;
  readonly checkpoint_json: string | null;
  readonly checkpoint_hash: string | null;
  readonly retry_at: string | null;
  readonly quota_attempt: number;
  readonly usage_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly version: number;
}

export function mapUnattendedControl(row: UnattendedControlRow): UnattendedSupervisorControl {
  return {
    enabled: row.enabled === 1,
    paused: row.paused === 1,
    generation: row.generation,
    reason: row.reason,
    updatedAt: row.updated_at,
  };
}

export function mapUnattendedTask(row: UnattendedTaskRow): UnattendedTaskRecord {
  const checkpoint =
    row.checkpoint_json === null ? undefined : parseCheckpoint(row.checkpoint_json);
  if (
    checkpoint !== undefined &&
    (row.checkpoint_hash === null ||
      unattendedHash(canonicalCheckpointJson(checkpoint)) !== row.checkpoint_hash)
  ) {
    throw new Error('Stored unattended task checkpoint is stale or corrupted.');
  }
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    instruction: row.instruction,
    kind: row.kind,
    reasoning: row.reasoning,
    execution: row.execution,
    priority: row.priority,
    maximumAttempts: row.maximum_attempts,
    providerId: row.provider_id,
    modelId: row.model_id,
    state: row.state,
    reason: row.reason,
    attempt: row.attempt,
    quotaAttempt: row.quota_attempt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    ...(row.worker_session_id === null ? {} : { workerSessionId: row.worker_session_id }),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(row.checkpoint_hash === null ? {} : { checkpointHash: row.checkpoint_hash }),
    ...(row.retry_at === null ? {} : { retryAt: row.retry_at }),
    ...(row.usage_json === null ? {} : { usage: parseUnattendedUsage(row.usage_json) }),
  };
}

export function canonicalCheckpointJson(content: RotationCheckpointContent): string {
  return JSON.stringify({
    projectId: content.projectId,
    taskId: content.taskId,
    completedWork: [...content.completedWork],
    currentStep: content.currentStep,
    remainingWork: [...content.remainingWork],
    unresolvedBlockers: [...content.unresolvedBlockers],
    lastVerifiedTests: [...content.lastVerifiedTests],
    sourceSessionId: content.sourceSessionId,
    ...(content.sourceNativeSessionId === undefined
      ? {}
      : { sourceNativeSessionId: content.sourceNativeSessionId }),
    safeNextAction: content.safeNextAction,
  });
}

export function serializeUnattendedUsage(value: ObservedUsage): string {
  validateUnattendedTimestamp(value.observedAt);
  for (const count of [value.inputTokens, value.outputTokens]) {
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) {
      throw new Error('Observed usage token count is invalid.');
    }
  }
  if (
    value.estimatedCost !== undefined &&
    (!Number.isFinite(value.estimatedCost) || value.estimatedCost < 0)
  ) {
    throw new Error('Observed usage cost is invalid.');
  }
  return JSON.stringify(value);
}

export function validateUnattendedTimestamp(value: string): void {
  if (value.length > 35 || !Number.isFinite(Date.parse(value))) {
    throw new Error('Unattended task timestamp is invalid.');
  }
}

export function unattendedHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseCheckpoint(value: string): RotationCheckpointContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error('Stored unattended task checkpoint is invalid.', { cause: error });
  }
  return validateRotationCheckpointContent(parsed);
}

function parseUnattendedUsage(value: string): ObservedUsage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error('Stored unattended usage is invalid.', { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Stored unattended usage is invalid.');
  }
  const usage = parsed as ObservedUsage;
  serializeUnattendedUsage(usage);
  return usage;
}
