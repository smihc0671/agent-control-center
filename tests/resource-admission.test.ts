import { describe, expect, it } from 'vitest';

import {
  defaultResourceThresholds,
  ResourceAdmission,
} from '../packages/core/src/resource-admission.js';
import { WindowsResourceSampler } from '../packages/platform-windows/src/resource-sampler.js';

describe('ResourceAdmission', () => {
  it('fails conservatively during cold start and for stale samples', () => {
    const admission = new ResourceAdmission(defaultResourceThresholds, 0);
    admission.addSample(sample(10_000, 10, 20));
    expect(admission.evaluate(10_000).level).toBe('cold_start');
    expect(admission.evaluate(70_000)).toMatchObject({ allowed: false, level: 'unavailable' });
  });

  it('blocks critical RAM, disk, and sustained CPU independently', () => {
    const ram = warmedAdmission(sample(60_000, 10, 86));
    expect(ram.evaluate(60_000).reasons).toContain('RAM usage is critical.');
    const disk = warmedAdmission({ ...sample(60_000, 10, 20), diskFreeBytes: 1 });
    expect(disk.evaluate(60_000).reasons).toContain('Disk reserve is critical.');
    const cpu = new ResourceAdmission(defaultResourceThresholds, 0);
    for (let time = 0; time <= 60_000; time += 5000) cpu.addSample(sample(time, 95, 20));
    expect(cpu.evaluate(60_000).reasons).toContain('Sustained CPU usage is critical.');
  });

  it('uses five-point CPU hysteresis before clearing critical state', () => {
    const admission = new ResourceAdmission(defaultResourceThresholds, 0);
    admission.addSample(sample(60_000, 95, 20));
    expect(admission.evaluate(60_000).allowed).toBe(false);
    admission.addSample(sample(120_000, 87, 20));
    expect(admission.evaluate(120_000).allowed).toBe(false);
    admission.addSample(sample(180_001, 84, 20));
    expect(admission.evaluate(180_001).allowed).toBe(true);
  });

  it('fails closed under simulated local-model resource pressure', () => {
    const unavailable = new ResourceAdmission(defaultResourceThresholds, 0);
    unavailable.addSample({
      sampledAt: 60_000,
      cpuPercent: 10,
      diskFreeBytes: 10 * 1024 * 1024 * 1024,
    });
    expect(unavailable.evaluate(60_000)).toMatchObject({ allowed: false, level: 'critical' });

    const pressured = new ResourceAdmission(defaultResourceThresholds, 0);
    pressured.addSample(sample(60_000, 95, 90));
    expect(pressured.evaluate(60_000)).toMatchObject({ allowed: false, level: 'critical' });
  });
});

describe('WindowsResourceSampler', () => {
  it('returns bounded RAM/disk samples and warms CPU over two samples', async () => {
    const sampler = new WindowsResourceSampler(process.cwd());
    const first = await sampler.sample();
    const second = await sampler.sample();
    expect(first.ramPercent).toBeGreaterThanOrEqual(0);
    expect(first.ramPercent).toBeLessThanOrEqual(100);
    expect(first.diskFreeBytes).toBeGreaterThan(0);
    if (second.cpuPercent !== undefined) {
      expect(second.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(second.cpuPercent).toBeLessThanOrEqual(100);
    }
  });

  it('reports unavailable disk data rather than inventing zero', async () => {
    const sample = await new WindowsResourceSampler(String.raw`Z:\definitely-missing`).sample();
    expect(sample.diskFreeBytes).toBeUndefined();
  });
});

function sample(sampledAt: number, cpuPercent: number, ramPercent: number) {
  return { sampledAt, cpuPercent, ramPercent, diskFreeBytes: 10 * 1024 * 1024 * 1024 };
}

function warmedAdmission(resourceSample: ReturnType<typeof sample>) {
  const admission = new ResourceAdmission(defaultResourceThresholds, 0);
  admission.addSample(resourceSample);
  return admission;
}
