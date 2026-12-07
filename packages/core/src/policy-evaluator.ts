import type { PolicyDocument, PolicyMatcher } from '@agent-control-center/contracts';

import { mostRestrictivePolicyDecision, type PolicyDecision } from './policy-model.js';

export interface PolicyRequest {
  readonly action: string;
  readonly resource: string;
  readonly workspace: {
    readonly valid: boolean;
    readonly contained: boolean;
    readonly reason?: string;
  };
  readonly ambiguous?: boolean;
}

const gitMutationActions = new Set([
  'git.commit',
  'git.checkout',
  'git.clean',
  'git.push',
  'git.reset',
  'git.rollback',
]);

export function evaluatePolicy(policy: PolicyDocument, request: PolicyRequest): PolicyDecision {
  if (
    !validToken(request.action) ||
    !validResource(request.resource) ||
    request.ambiguous === true
  ) {
    return {
      class: 'deny_unknown',
      effect: 'deny',
      risk: 'high',
      reason: 'Request action or resource is unknown, truncated, or ambiguous.',
    };
  }
  if (gitMutationActions.has(request.action)) {
    return {
      class: 'central_deny',
      effect: 'deny',
      risk: 'high',
      reason: 'Git mutations are centrally denied in MVP.',
    };
  }
  if (!request.workspace.valid || !request.workspace.contained) {
    return {
      class: 'workspace_failure',
      effect: 'deny',
      risk: 'high',
      reason: boundedReason(request.workspace.reason, 'Workspace identity or containment failed.'),
    };
  }

  const matches: PolicyDecision[] = [];
  for (const rule of policy.rules) {
    if (
      !matchesValue(rule.action, request.action) ||
      !matchesValue(rule.resource, request.resource)
    ) {
      continue;
    }
    matches.push({
      class:
        rule.effect === 'deny'
          ? 'configured_deny'
          : rule.effect === 'ask'
            ? 'ask'
            : 'low_risk_allow',
      effect: rule.effect,
      risk: rule.risk,
      reason: rule.reason,
      ruleId: rule.id,
    });
  }
  return mostRestrictivePolicyDecision(matches);
}

function matchesValue(matcher: PolicyMatcher, value: string): boolean {
  if (matcher.kind === 'all') return true;
  return matcher.kind === 'exact' ? value === matcher.value : value.startsWith(matcher.value);
}

function validToken(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value);
}

function validResource(value: string): boolean {
  return value.length >= 1 && value.length <= 512 && !value.includes('\0');
}

function boundedReason(reason: string | undefined, fallback: string): string {
  return reason === undefined || reason.length < 1 || reason.length > 512 ? fallback : reason;
}
