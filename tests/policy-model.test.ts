import {
  parseContract,
  PolicyDocumentSchema,
  policyDecisionPrecedence,
} from '@agent-control-center/contracts';
import { describe, expect, it } from 'vitest';

import { mostRestrictivePolicyDecision } from '../packages/core/src/policy-model.js';

describe('policy contract', () => {
  it('accepts a versioned ordered policy with structured matchers', () => {
    const policy = parseContract(PolicyDocumentSchema, {
      version: 1,
      rules: [
        {
          id: 'read-source',
          action: { kind: 'exact', value: 'filesystem.read' },
          resource: { kind: 'prefix', value: 'workspace.source' },
          effect: 'ask',
          risk: 'elevated',
          reason: 'Source reads require an explicit one-time decision.',
        },
      ],
    });
    expect(policy.rules[0]?.id).toBe('read-source');
  });

  it.each([
    { version: 2, rules: [] },
    { version: 1, rules: [] },
    {
      version: 1,
      rules: [
        {
          id: 'rule',
          action: { kind: 'glob', value: '*' },
          resource: { kind: 'all' },
          effect: 'allow',
          risk: 'low',
          reason: 'invalid matcher',
        },
      ],
    },
    {
      version: 1,
      rules: [
        {
          id: 'rule',
          action: { kind: 'all' },
          resource: { kind: 'all' },
          effect: 'always',
          risk: 'low',
          reason: 'invalid persistent approval',
        },
      ],
    },
  ])('rejects unsupported or ambiguous policy data', (value) => {
    expect(() => parseContract(PolicyDocumentSchema, value)).toThrow(/required contract/u);
  });
});

describe('policy decision precedence', () => {
  it('keeps immutable security precedence separate from rule ordering', () => {
    expect(policyDecisionPrecedence).toEqual([
      'central_deny',
      'workspace_failure',
      'configured_deny',
      'ask',
      'low_risk_allow',
      'deny_unknown',
    ]);
    expect(
      mostRestrictivePolicyDecision([
        {
          class: 'low_risk_allow',
          effect: 'allow',
          risk: 'low',
          reason: 'configured allow',
          ruleId: 'allow-1',
        },
        {
          class: 'ask',
          effect: 'ask',
          risk: 'elevated',
          reason: 'approval required',
          ruleId: 'ask-1',
        },
        {
          class: 'workspace_failure',
          effect: 'deny',
          risk: 'high',
          reason: 'identity changed',
        },
      ]),
    ).toMatchObject({ class: 'workspace_failure', effect: 'deny', risk: 'high' });
  });

  it('denies unknown or unmatched requests by default', () => {
    expect(mostRestrictivePolicyDecision([])).toEqual({
      class: 'deny_unknown',
      effect: 'deny',
      risk: 'high',
      reason: 'No unambiguous policy decision matched.',
    });
  });
});
