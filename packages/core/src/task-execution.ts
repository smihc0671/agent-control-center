export const reasoningRequirements = ['high', 'medium', 'low'] as const;
export type ReasoningRequirement = (typeof reasoningRequirements)[number];

export const executionClassifications = ['cloud_required', 'local_safe'] as const;
export type ExecutionClassification = (typeof executionClassifications)[number];

export const taskWaitingStates = ['waiting_for_provider_quota'] as const;
export type TaskWaitingState = (typeof taskWaitingStates)[number];

export const taskWorkKinds = [
  'security_architecture',
  'authentication',
  'authorization',
  'approval_logic',
  'emergency_stop',
  'windows_process_ownership',
  'provider_session_security',
  'data_migration',
  'dependency_architecture',
  'major_refactor',
  'difficult_concurrency',
  'critical_backend_logic',
  'destructive_operation',
  'ambiguous_critical_bug',
  'backend_feature',
  'api_implementation',
  'opencode_adapter',
  'integration',
  'persistence',
  'react_application_logic',
  'ordinary_debugging',
  'non_trivial_tests',
  'documentation',
  'readme',
  'css_layout',
  'ui_markup',
  'typescript_correction',
  'formatting_lint',
  'simple_unit_test',
  'mechanical_refactor',
  'task_progress_sync',
  'code_inspection',
] as const;
export type TaskWorkKind = (typeof taskWorkKinds)[number];

export interface TaskClassificationInput {
  readonly kind: unknown;
  readonly ambiguous?: unknown;
  readonly securitySensitive?: unknown;
  readonly localSafeRequested?: unknown;
  readonly securityCriticalDependency?: unknown;
  readonly unresolvedExternalSideEffect?: unknown;
  readonly pendingApproval?: unknown;
  readonly repositoryRecoverable?: unknown;
}

export interface TaskClassification {
  readonly reasoning: ReasoningRequirement;
  readonly execution: ExecutionClassification;
  readonly kind?: TaskWorkKind;
  readonly reasons: readonly string[];
}

const highKinds = new Set<TaskWorkKind>(taskWorkKinds.slice(0, 14));
const mediumKinds = new Set<TaskWorkKind>(taskWorkKinds.slice(14, 22));
const lowKinds = new Set<TaskWorkKind>(taskWorkKinds.slice(22));

export function classifyTask(input: TaskClassificationInput): TaskClassification {
  if (!isTaskWorkKind(input.kind)) {
    return failClosed('Task kind is unknown.');
  }
  if (input.ambiguous === true || (input.ambiguous !== undefined && input.ambiguous !== false)) {
    return failClosed('Task classification is ambiguous.', input.kind);
  }
  if (
    highKinds.has(input.kind) ||
    input.securitySensitive === true ||
    (input.securitySensitive !== undefined && input.securitySensitive !== false)
  ) {
    return {
      reasoning: 'high',
      execution: 'cloud_required',
      kind: input.kind,
      reasons: ['Task is security-sensitive or high-risk.'],
    };
  }
  if (mediumKinds.has(input.kind)) {
    return {
      reasoning: 'medium',
      execution: 'cloud_required',
      kind: input.kind,
      reasons: ['Task requires normal cloud execution.'],
    };
  }

  const reasons = localSafetyFailures(input);
  if (lowKinds.has(input.kind) && reasons.length === 0) {
    return {
      reasoning: 'low',
      execution: 'local_safe',
      kind: input.kind,
      reasons: ['Task has explicit complete local-safety evidence.'],
    };
  }
  return {
    reasoning: 'low',
    execution: 'cloud_required',
    kind: input.kind,
    reasons,
  };
}

function localSafetyFailures(input: TaskClassificationInput): string[] {
  const reasons: string[] = [];
  if (input.localSafeRequested !== true)
    reasons.push('Local-safe execution was not explicitly requested.');
  if (input.securitySensitive !== false)
    reasons.push('Security sensitivity was not explicitly excluded.');
  if (input.securityCriticalDependency !== false) {
    reasons.push('A security-critical dependency was not explicitly excluded.');
  }
  if (input.unresolvedExternalSideEffect !== false) {
    reasons.push('An unresolved external side effect was not explicitly excluded.');
  }
  if (input.pendingApproval !== false)
    reasons.push('A pending approval was not explicitly excluded.');
  if (input.repositoryRecoverable !== true) {
    reasons.push('Repository recoverability was not explicitly established.');
  }
  return reasons;
}

function failClosed(reason: string, kind?: TaskWorkKind): TaskClassification {
  return {
    reasoning: 'high',
    execution: 'cloud_required',
    ...(kind === undefined ? {} : { kind }),
    reasons: [reason],
  };
}

function isTaskWorkKind(value: unknown): value is TaskWorkKind {
  return typeof value === 'string' && (taskWorkKinds as readonly string[]).includes(value);
}
