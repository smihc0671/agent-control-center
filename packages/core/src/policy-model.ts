import {
  policyDecisionPrecedence,
  type PolicyDecisionClass,
  type PolicyEffect,
  type PolicyRisk,
} from '@agent-control-center/contracts';

export interface PolicyDecision {
  readonly class: PolicyDecisionClass;
  readonly effect: PolicyEffect;
  readonly risk: PolicyRisk;
  readonly reason: string;
  readonly ruleId?: string;
}

const precedence = new Map(
  policyDecisionPrecedence.map((decisionClass, index) => [decisionClass, index]),
);

export function mostRestrictivePolicyDecision(
  decisions: readonly PolicyDecision[],
): PolicyDecision {
  if (decisions.length === 0) {
    return {
      class: 'deny_unknown',
      effect: 'deny',
      risk: 'high',
      reason: 'No unambiguous policy decision matched.',
    };
  }
  return decisions.reduce((selected, candidate) =>
    rank(candidate.class) < rank(selected.class) ? candidate : selected,
  );
}

function rank(decisionClass: PolicyDecisionClass): number {
  const value = precedence.get(decisionClass);
  if (value === undefined) throw new Error('Unknown policy decision class.');
  return value;
}
