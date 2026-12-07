import { describe, expect, it } from 'vitest';

import { evaluatePolicy } from '../packages/core/src/policy-evaluator.js';
import { loadPolicy } from '../packages/core/src/policy-loader.js';

const policy = loadPolicy({
  version: 1,
  rules: [
    {
      id: 'allow-source-read',
      action: { kind: 'exact', value: 'filesystem.read' },
      resource: { kind: 'prefix', value: 'workspace.source' },
      effect: 'allow',
      risk: 'low',
      reason: 'Reviewed source read.',
    },
    {
      id: 'ask-sensitive-read',
      action: { kind: 'exact', value: 'filesystem.read' },
      resource: { kind: 'exact', value: 'workspace.source.secret' },
      effect: 'ask',
      risk: 'elevated',
      reason: 'Sensitive source requires approval.',
    },
    {
      id: 'deny-secret-read',
      action: { kind: 'exact', value: 'filesystem.read' },
      resource: { kind: 'exact', value: 'workspace.source.secret' },
      effect: 'deny',
      risk: 'high',
      reason: 'Secret source is denied.',
    },
  ],
});

const validWorkspace = { valid: true, contained: true } as const;

describe('workspace-aware policy evaluation', () => {
  it('returns an explainable matching low-risk allow', () => {
    expect(
      evaluatePolicy(policy, {
        action: 'filesystem.read',
        resource: 'workspace.source.file',
        workspace: validWorkspace,
      }),
    ).toEqual({
      class: 'low_risk_allow',
      effect: 'allow',
      risk: 'low',
      reason: 'Reviewed source read.',
      ruleId: 'allow-source-read',
    });
  });

  it('applies deny over ask and allow regardless of configured order', () => {
    expect(
      evaluatePolicy(policy, {
        action: 'filesystem.read',
        resource: 'workspace.source.secret',
        workspace: validWorkspace,
      }),
    ).toEqual({
      class: 'configured_deny',
      effect: 'deny',
      risk: 'high',
      reason: 'Secret source is denied.',
      ruleId: 'deny-secret-read',
    });
  });

  it.each([
    { valid: false, contained: true, reason: 'Workspace identity changed.' },
    { valid: true, contained: false, reason: 'Resource escaped the registered root.' },
  ])('workspace failure overrides configured allow', (workspace) => {
    expect(
      evaluatePolicy(policy, {
        action: 'filesystem.read',
        resource: 'workspace.source.file',
        workspace,
      }),
    ).toEqual({
      class: 'workspace_failure',
      effect: 'deny',
      risk: 'high',
      reason: workspace.reason,
    });
  });

  it.each(['git.commit', 'git.checkout', 'git.reset', 'git.clean', 'git.push', 'git.rollback'])(
    'centrally denies %s before configured matching',
    (action) => {
      expect(
        evaluatePolicy(policy, {
          action,
          resource: 'workspace.repository',
          workspace: validWorkspace,
        }),
      ).toMatchObject({ class: 'central_deny', effect: 'deny', risk: 'high' });
    },
  );

  it.each([
    { action: '', resource: 'workspace.source.file' },
    { action: 'filesystem.read', resource: '' },
    { action: 'filesystem.read', resource: 'workspace\0secret' },
    { action: 'filesystem.read', resource: 'workspace.source.file', ambiguous: true },
    { action: 'unknown.action', resource: 'workspace.source.file' },
  ])('denies unknown, malformed, ambiguous, or unmatched request %#', (request) => {
    expect(evaluatePolicy(policy, { ...request, workspace: validWorkspace })).toMatchObject({
      class: 'deny_unknown',
      effect: 'deny',
      risk: 'high',
    });
  });
});
