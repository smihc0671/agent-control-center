import { describe, expect, it } from 'vitest';

import {
  canTransitionSession,
  executionClassifications,
  reasoningRequirements,
  sessionStates,
  taskWaitingStates,
  unsupportedCapability,
} from '../packages/core/src/index.js';

describe('session model', () => {
  it('defines the required normalized session states', () => {
    expect(sessionStates).toEqual([
      'starting',
      'running',
      'waiting',
      'waiting_for_approval',
      'paused',
      'stopped',
      'failed',
      'completed',
    ]);
  });

  it('permits documented transitions and rejects terminal resurrection', () => {
    expect(canTransitionSession('starting', 'running')).toBe(true);
    expect(canTransitionSession('running', 'waiting_for_approval')).toBe(true);
    expect(canTransitionSession('waiting_for_approval', 'running')).toBe(true);
    expect(canTransitionSession('stopped', 'running')).toBe(false);
    expect(canTransitionSession('failed', 'running')).toBe(false);
    expect(canTransitionSession('completed', 'running')).toBe(false);
  });
});

describe('task execution model', () => {
  it('uses closed reasoning, execution, and waiting classifications', () => {
    expect(reasoningRequirements).toEqual(['high', 'medium', 'low']);
    expect(executionClassifications).toEqual(['cloud_required', 'local_safe']);
    expect(taskWaitingStates).toEqual(['waiting_for_provider_quota']);
  });
});

describe('agent adapter capability result', () => {
  it('reports unsupported capabilities with an explicit reason', () => {
    expect(unsupportedCapability('pause', 'OpenCode has no validated pause semantic.')).toEqual({
      status: 'unsupported',
      capability: 'pause',
      reason: 'OpenCode has no validated pause semantic.',
    });
  });
});
