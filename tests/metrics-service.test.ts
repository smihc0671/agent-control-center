import { describe, expect, it, vi } from 'vitest';

import { MetricsService } from '../apps/server/src/metrics/metrics-service.js';
import {
  ResourceAdmission,
  defaultResourceThresholds,
} from '../packages/core/src/resource-admission.js';

describe('MetricsService', () => {
  it('maps dashboard host and owned-tree samples into admission state', async () => {
    let now = 60_000;
    const admission = new ResourceAdmission(defaultResourceThresholds, 0);
    const service = new MetricsService({
      sampler: {
        sample: vi.fn(() =>
          Promise.resolve({
            sampledAt: now,
            cpuPercent: 25,
            ramPercent: 40,
            diskFreeBytes: 10 * 1024 ** 3,
          }),
        ),
      },
      admission,
      owned: {
        sampleOwnedResources: () => ({
          sampledAt: now,
          cpuPercent: 5,
          memoryBytes: 256 * 1024 ** 2,
          processCount: 2,
        }),
      },
      activeIntervalMs: 5_000,
      idleIntervalMs: 30_000,
      staleAfterMs: 45_000,
      now: () => now,
    });
    await service.sampleNow();
    expect(service.snapshot()).toMatchObject({
      stale: false,
      host: { cpuPercent: 25, ramPercent: 40 },
      ownedProcesses: { cpuPercent: 5, memoryBytes: 256 * 1024 ** 2, processCount: 2 },
      pressure: { allowed: true, level: 'normal' },
    });
    now += 45_001;
    expect(service.snapshot()).toMatchObject({
      stale: true,
      host: {},
      ownedProcesses: {},
      pressure: { allowed: false, level: 'unavailable' },
    });
  });

  it('keeps failed host and owned-process probes unavailable', async () => {
    const admission = new ResourceAdmission(defaultResourceThresholds, 0);
    const service = new MetricsService({
      sampler: { sample: vi.fn(async () => Promise.reject(new Error('probe failed'))) },
      admission,
      owned: {
        sampleOwnedResources: () => {
          throw new Error('ownership probe failed');
        },
      },
      activeIntervalMs: 5_000,
      idleIntervalMs: 30_000,
      staleAfterMs: 45_000,
      now: () => 60_000,
    });
    await service.sampleNow();
    expect(service.snapshot()).toMatchObject({ stale: true, host: {}, ownedProcesses: {} });
  });
});
