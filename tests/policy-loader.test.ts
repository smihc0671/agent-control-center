import { describe, expect, it } from 'vitest';

import { compileNativePermissionRules, loadPolicy } from '../packages/core/src/policy-loader.js';

describe('policy loading', () => {
  it('loads reviewed ordered policy and compiles only narrow low-risk native allows', () => {
    const policy = loadPolicy({
      version: 1,
      rules: [
        {
          id: 'allow-known-read',
          action: { kind: 'exact', value: 'filesystem.read' },
          resource: { kind: 'prefix', value: 'workspace.source' },
          effect: 'allow',
          risk: 'low',
          reason: 'Reviewed source read.',
        },
        {
          id: 'ask-write',
          action: { kind: 'exact', value: 'filesystem.write' },
          resource: { kind: 'all' },
          effect: 'ask',
          risk: 'elevated',
          reason: 'Writes require one-time approval.',
        },
        {
          id: 'deny-git',
          action: { kind: 'prefix', value: 'git.' },
          resource: { kind: 'all' },
          effect: 'deny',
          risk: 'high',
          reason: 'Git mutations are denied in MVP.',
        },
      ],
    });
    expect(compileNativePermissionRules(policy)).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'external_directory', pattern: '*', action: 'deny' },
      { permission: 'bash', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: 'workspace.source*', action: 'allow' },
    ]);
  });

  it.each([
    {
      name: 'duplicate identifier',
      rules: [
        rule('duplicate', 'filesystem.read', 'deny', 'high'),
        rule('duplicate', 'filesystem.write', 'deny', 'high'),
      ],
    },
    {
      name: 'elevated allow',
      rules: [rule('unsafe-allow', 'filesystem.write', 'allow', 'elevated')],
    },
    {
      name: 'exact Git mutation allow',
      rules: [rule('git-commit', 'git.commit', 'allow', 'low')],
    },
    {
      name: 'broad Git mutation allow',
      rules: [
        {
          ...rule('broad', 'placeholder', 'allow', 'low'),
          action: { kind: 'all' },
        },
      ],
    },
    {
      name: 'Git mutation prefix allow',
      rules: [
        {
          ...rule('git-prefix', 'placeholder', 'allow', 'low'),
          action: { kind: 'prefix', value: 'git.' },
        },
      ],
    },
  ])('fails closed for $name', ({ rules }) => {
    expect(() => loadPolicy({ version: 1, rules })).toThrow();
  });

  it('does not compile broad, unknown, ask, deny, shell, or elevated rules into auto-allows', () => {
    const policy = loadPolicy({
      version: 1,
      rules: [
        rule('ask-read', 'filesystem.read', 'ask', 'elevated'),
        rule('deny-read', 'filesystem.read', 'deny', 'high'),
        rule('allow-shell', 'shell.execute', 'allow', 'low'),
        {
          ...rule('broad-read', 'filesystem.read', 'allow', 'low'),
          resource: { kind: 'all' },
        },
      ],
    });
    expect(compileNativePermissionRules(policy)).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'external_directory', pattern: '*', action: 'deny' },
      { permission: 'bash', pattern: '*', action: 'deny' },
    ]);
  });
});

function rule(id: string, action: string, effect: string, risk: string) {
  return {
    id,
    action: { kind: 'exact', value: action },
    resource: { kind: 'exact', value: 'workspace.file' },
    effect,
    risk,
    reason: 'Fixture rule.',
  };
}
