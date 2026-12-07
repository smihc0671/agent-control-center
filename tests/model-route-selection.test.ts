import { describe, expect, it } from 'vitest';

import {
  classifyTask,
  resolveNativeModelRoute,
  selectManualModelRoute,
  selectModelRouteBeforeLaunch,
  type ModelRouteSelectionInput,
} from '../packages/core/src/index.js';

const capabilities = {
  localToolFreeSuitable: true,
  simpleToolUseVerified: true,
} as const;

describe('automatic model route selection', () => {
  it('resolves only verified native models and keeps local unconfigured', () => {
    expect(resolveNativeModelRoute('acc-simple')).toEqual({
      providerId: 'omniroute',
      modelId: 'cx/gpt-5.6-sol-low',
    });
    expect(resolveNativeModelRoute('acc-balanced')).toEqual({
      providerId: 'omniroute',
      modelId: 'cx/gpt-5.6-sol-medium',
    });
    expect(resolveNativeModelRoute('acc-strong')).toEqual({
      providerId: 'omniroute',
      modelId: 'cx/gpt-5.6-sol-high',
    });
    expect(resolveNativeModelRoute('acc-local')).toBeUndefined();
    expect(resolveNativeModelRoute('acc-unknown')).toBeUndefined();
  });

  it('maps explicit manual choices and never exposes local', () => {
    expect(selectManualModelRoute('simple', 'ignored')).toBe('acc-simple');
    expect(selectManualModelRoute('balanced', 'ignored')).toBe('acc-balanced');
    expect(selectManualModelRoute('strong', 'ignored')).toBe('acc-strong');
  });

  it('routes only clearly bounded work to Simple and routine development to Balanced', () => {
    expect(selectManualModelRoute('auto', 'Fix the typo in the heading.')).toBe('acc-simple');
    expect(selectManualModelRoute('auto', 'Add a unit test for the date formatter.')).toBe(
      'acc-balanced',
    );
  });

  it('routes security, destructive, ambiguous, and unclassified prompts to Strong', () => {
    for (const prompt of [
      'Fix the authentication policy.',
      'Delete the old migration.',
      'Investigate the intermittent process race.',
      'Make this better.',
    ]) {
      expect(selectManualModelRoute('auto', prompt)).toBe('acc-strong');
    }
  });

  it('selects acc-local only for explicitly local-safe, tool-free LOW work', () => {
    expect(
      selectModelRouteBeforeLaunch({
        classification: localSafeLowClassification(),
        toolRequirement: 'none',
        capabilities,
      }),
    ).toBe('acc-local');

    expect(
      selectModelRouteBeforeLaunch({
        classification: classifyTask({ kind: 'documentation' }),
        toolRequirement: 'none',
        capabilities,
      }),
    ).toBe('acc-simple');
  });

  it('selects acc-simple when the local route is not affirmatively suitable', () => {
    expect(
      selectModelRouteBeforeLaunch({
        classification: localSafeLowClassification(),
        toolRequirement: 'none',
        capabilities: { ...capabilities, localToolFreeSuitable: false },
      }),
    ).toBe('acc-simple');
  });

  it('uses acc-simple for LOW tool work only with verified capability', () => {
    const classification = classifyTask({ kind: 'documentation' });
    expect(
      selectModelRouteBeforeLaunch({
        classification,
        toolRequirement: 'required',
        capabilities,
      }),
    ).toBe('acc-simple');
    expect(
      selectModelRouteBeforeLaunch({
        classification,
        toolRequirement: 'required',
        capabilities: { ...capabilities, simpleToolUseVerified: false },
      }),
    ).toBe('acc-balanced');
  });

  it('maps trusted MEDIUM and HIGH classifications directly', () => {
    expect(
      selectModelRouteBeforeLaunch({
        classification: classifyTask({ kind: 'api_implementation' }),
        toolRequirement: 'required',
        capabilities,
      }),
    ).toBe('acc-balanced');
    expect(
      selectModelRouteBeforeLaunch({
        classification: classifyTask({ kind: 'authentication' }),
        toolRequirement: 'none',
        capabilities,
      }),
    ).toBe('acc-strong');
  });

  it('maps security-sensitive and unknown trusted classifications to acc-strong', () => {
    for (const classification of [
      classifyTask({ kind: 'documentation', securitySensitive: true }),
      classifyTask({ kind: 'unknown' }),
    ]) {
      expect(
        selectModelRouteBeforeLaunch({ classification, toolRequirement: 'none', capabilities }),
      ).toBe('acc-strong');
    }
  });

  it('fails a malformed classification closed to acc-strong', () => {
    const selectMalformed = selectModelRouteBeforeLaunch as (input: unknown) => string;
    expect(
      selectMalformed({
        classification: { reasoning: 'unknown', execution: 'cloud_required' },
        toolRequirement: 'none',
        capabilities,
      }),
    ).toBe('acc-strong');
  });
});

function localSafeLowClassification(): ModelRouteSelectionInput['classification'] {
  return classifyTask({
    kind: 'documentation',
    localSafeRequested: true,
    securitySensitive: false,
    securityCriticalDependency: false,
    unresolvedExternalSideEffect: false,
    pendingApproval: false,
    repositoryRecoverable: true,
  });
}
