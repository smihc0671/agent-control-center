import { describe, expect, it } from 'vitest';

import {
  classifyTask,
  localFallbackAvailable,
  routeExecution,
  type ExecutionRoutingPolicy,
  type ProviderCapability,
  type ReasoningRequirement,
} from '../packages/core/src/index.js';

const high = identity('cloud', 'high-model');
const medium = identity('cloud', 'medium-model');
const low = identity('cloud', 'low-model');
const local = identity('ollama', 'local-model');
const routingNow = '2026-09-22T12:00:00.000Z';

describe('task classification', () => {
  it.each([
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
  ] as const)('classifies %s as HIGH and cloud-required', (kind) => {
    expect(classifyTask({ kind })).toMatchObject({
      reasoning: 'high',
      execution: 'cloud_required',
    });
  });

  it('defaults unknown, malformed ambiguity, and security-sensitive tasks closed', () => {
    expect(classifyTask({ kind: 'invented' })).toMatchObject({
      reasoning: 'high',
      execution: 'cloud_required',
    });
    expect(classifyTask({ kind: 'documentation', ambiguous: 'maybe' })).toMatchObject({
      reasoning: 'high',
      execution: 'cloud_required',
    });
    expect(classifyTask({ kind: 'documentation', securitySensitive: true })).toMatchObject({
      reasoning: 'high',
      execution: 'cloud_required',
    });
  });

  it('classifies ordinary work as MEDIUM cloud-required', () => {
    expect(classifyTask({ kind: 'api_implementation' })).toMatchObject({
      reasoning: 'medium',
      execution: 'cloud_required',
    });
  });

  it('does not treat LOW as local authorization', () => {
    expect(classifyTask({ kind: 'documentation' })).toMatchObject({
      reasoning: 'low',
      execution: 'cloud_required',
    });
  });

  it('requires complete explicit safety evidence for local_safe', () => {
    const evidence = {
      kind: 'documentation',
      localSafeRequested: true,
      securitySensitive: false,
      securityCriticalDependency: false,
      unresolvedExternalSideEffect: false,
      pendingApproval: false,
      repositoryRecoverable: true,
    } as const;
    expect(classifyTask(evidence)).toMatchObject({ reasoning: 'low', execution: 'local_safe' });
    expect(classifyTask({ ...evidence, pendingApproval: true }).execution).toBe('cloud_required');
    expect(classifyTask({ ...evidence, repositoryRecoverable: false }).execution).toBe(
      'cloud_required',
    );
  });
});

describe('execution routing', () => {
  it('selects only the exact validated cloud route for the reasoning class', () => {
    const decision = routeExecution(
      { reasoning: 'high', execution: 'cloud_required' },
      policy(),
      [capability(high, 'cloud', ['high'])],
      routingNow,
    );
    expect(decision).toMatchObject({ status: 'routed', route: { configured: high } });
  });

  it('never downgrades cloud-required work when only a lower route is available', () => {
    const decision = routeExecution(
      { reasoning: 'high', execution: 'cloud_required' },
      policy(),
      [capability(medium, 'cloud', ['medium', 'high'])],
      routingNow,
    );
    expect(decision.status).toBe('unavailable');
  });

  it('rejects unknown models and observed identity mismatches', () => {
    const unknown = capability(identity('cloud', 'unknown-model'), 'cloud', ['high']);
    const mismatch = {
      ...capability(high, 'cloud', ['high']),
      observed: identity('cloud', 'different-model'),
    };
    expect(
      routeExecution(
        { reasoning: 'high', execution: 'cloud_required' },
        policy(),
        [unknown],
        routingNow,
      ).status,
    ).toBe('unavailable');
    expect(
      routeExecution(
        { reasoning: 'high', execution: 'cloud_required' },
        policy(),
        [mismatch],
        routingNow,
      ).status,
    ).toBe('unavailable');
  });

  it('rejects stale, unavailable, and expired capability state', () => {
    const available = capability(high, 'cloud', ['high']);
    for (const candidate of [
      { ...available, status: 'stale' as const },
      { ...available, status: 'unavailable' as const },
      { ...available, expiresAt: '2026-09-22T00:00:00.000Z' },
    ]) {
      expect(
        routeExecution(
          { reasoning: 'high', execution: 'cloud_required' },
          policy(),
          [candidate],
          routingNow,
        ).status,
      ).toBe('unavailable');
    }
  });

  it('rejects capabilities whose identity is not explicitly validated', () => {
    const decision = routeExecution(
      { reasoning: 'high', execution: 'cloud_required' },
      policy(),
      [{ ...capability(high, 'cloud', ['high']), identityValidated: false }],
      routingNow,
    );
    expect(decision.status).toBe('unavailable');
  });

  it('enters quota waiting without falling back for cloud-required work', () => {
    const exhausted = capability(high, 'cloud', ['high'], 'waiting_for_provider_quota', {
      retryAt: '2026-09-22T12:00:00.000Z',
    });
    const decision = routeExecution(
      { reasoning: 'high', execution: 'cloud_required' },
      policy({ localFallbackEnabled: true, localFallbackAvailable: true }),
      [exhausted, capability(local, 'local', ['low'])],
      routingNow,
    );
    expect(decision).toEqual({
      status: 'waiting_for_provider_quota',
      retryAt: '2026-09-22T12:00:00.000Z',
      reason: 'Required validated cloud capacity is waiting for provider quota.',
    });
  });

  it('uses fake local capacity during cloud quota exhaustion only for local-safe LOW work', () => {
    const exhausted = capability(low, 'cloud', ['low'], 'waiting_for_provider_quota');
    const decision = routeExecution(
      { reasoning: 'low', execution: 'local_safe' },
      policy({ localFallbackEnabled: true, localFallbackAvailable: true }),
      [exhausted, capability(local, 'local', ['low'])],
      routingNow,
    );
    expect(decision).toMatchObject({
      status: 'routed',
      route: { locality: 'local', configured: local },
    });
  });

  it('keeps local fallback unavailable in the production capability constant', () => {
    expect(localFallbackAvailable).toBe(false);
    const decision = routeExecution(
      { reasoning: 'low', execution: 'local_safe' },
      policy({ localFallbackEnabled: true, localFallbackAvailable }),
      [capability(local, 'local', ['low'])],
      routingNow,
    );
    expect(decision.status).toBe('unavailable');
  });

  it('routes an explicitly local-safe LOW task only when fake policy gates all pass', () => {
    const decision = routeExecution(
      { reasoning: 'low', execution: 'local_safe' },
      policy({ localFallbackEnabled: true, localFallbackAvailable: true }),
      [capability(local, 'local', ['low'])],
      routingNow,
    );
    expect(decision).toMatchObject({
      status: 'routed',
      route: { locality: 'local', configured: local },
    });
  });

  it('forbids local routing for HIGH even if a caller labels it local_safe', () => {
    const decision = routeExecution(
      { reasoning: 'high', execution: 'local_safe' },
      policy({ localFallbackEnabled: true, localFallbackAvailable: true }),
      [capability(local, 'local', ['high', 'low'])],
      routingNow,
    );
    expect(decision.status).toBe('unavailable');
  });
});

function policy(overrides: Partial<ExecutionRoutingPolicy> = {}): ExecutionRoutingPolicy {
  return {
    cloudRoutes: { high: [high], medium: [medium], low: [low] },
    localRoutes: [local],
    localFallbackEnabled: false,
    localFallbackAvailable: false,
    ...overrides,
  };
}

function identity(providerId: string, modelId: string) {
  return { providerId, modelId } as const;
}

function capability(
  route: ReturnType<typeof identity>,
  locality: 'cloud' | 'local',
  supportedReasoning: readonly ReasoningRequirement[],
  quotaState: ProviderCapability['quotaState'] = 'available',
  extra: Pick<ProviderCapability, 'retryAt'> | Record<string, never> = {},
): ProviderCapability {
  return {
    configured: route,
    observed: route,
    locality,
    identityValidated: true,
    supportedReasoning,
    quotaState,
    status: 'available',
    discoveredAt: '2026-09-22T00:00:00.000Z',
    expiresAt: '2026-09-23T00:00:00.000Z',
    ...extra,
  };
}
