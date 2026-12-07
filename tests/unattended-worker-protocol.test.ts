import { describe, expect, it } from 'vitest';

import {
  parseUnattendedWorkerProtocol,
  validateUnattendedWorkerObservation,
} from '../packages/core/src/unattended-task.js';

describe('unattended worker protocol', () => {
  it('accepts bounded completion and checkpoint messages bound to the expected task', () => {
    expect(
      parseUnattendedWorkerProtocol(
        {
          protocol: 1,
          type: 'completed',
          taskId: 'task_1234',
          summary: 'Implemented the bounded task.',
          verifiedTests: ['Focused test passed.'],
        },
        'task_1234',
      ),
    ).toMatchObject({ type: 'completed', taskId: 'task_1234' });

    expect(
      parseUnattendedWorkerProtocol(
        {
          protocol: 1,
          type: 'checkpoint',
          taskId: 'task_1234',
          checkpoint: checkpoint(),
        },
        'task_1234',
      ),
    ).toMatchObject({ type: 'checkpoint', checkpoint: { safeNextAction: 'Continue safely.' } });
  });

  it.each([
    {},
    { protocol: 2, type: 'completed', taskId: 'task_1234', summary: 'x', verifiedTests: [] },
    { protocol: 1, type: 'completed', taskId: 'other', summary: 'x', verifiedTests: [] },
    { protocol: 1, type: 'completed', taskId: 'task_1234', summary: '', verifiedTests: [] },
    {
      protocol: 1,
      type: 'failed',
      taskId: 'task_1234',
      failureCode: 'contains spaces',
      summary: 'failed',
    },
    {
      protocol: 1,
      type: 'checkpoint',
      taskId: 'task_1234',
      checkpoint: { ...checkpoint(), projectId: '' },
    },
    {
      protocol: 1,
      type: 'checkpoint',
      taskId: 'task_1234',
      checkpoint: { ...checkpoint(), completedWork: [1] },
    },
  ])('rejects malformed, stale, or mismatched protocol message %#', (value) => {
    expect(() => parseUnattendedWorkerProtocol(value, 'task_1234')).toThrow();
  });

  it('validates observations before they can drive supervisor state', () => {
    expect(
      validateUnattendedWorkerObservation({
        status: 'completed',
        completionEvidence: 'verified_worker_protocol',
        context: {
          status: 'unknown',
          reason: 'Unavailable.',
          observedAt: '2026-09-22T12:00:00.000Z',
        },
      }),
    ).toMatchObject({ status: 'completed' });
    expect(() =>
      validateUnattendedWorkerObservation({
        status: 'completed',
        completionEvidence: 'unverified',
        context: {
          status: 'unknown',
          reason: 'Unavailable.',
          observedAt: '2026-09-22T12:00:00.000Z',
        },
      }),
    ).toThrow();
    expect(() =>
      validateUnattendedWorkerObservation({
        status: 'running',
        context: { status: 'known', usedTokens: -1, limitTokens: 100, observedAt: 'bad' },
      }),
    ).toThrow();
  });
});

function checkpoint() {
  return {
    projectId: 'project_1234',
    taskId: 'task_1234',
    completedWork: ['First step complete.'],
    currentStep: 'Checkpointing.',
    remainingWork: ['Second step.'],
    unresolvedBlockers: [],
    lastVerifiedTests: ['Focused tests passed.'],
    sourceSessionId: 'worker_session_1234',
    safeNextAction: 'Continue safely.',
  };
}
