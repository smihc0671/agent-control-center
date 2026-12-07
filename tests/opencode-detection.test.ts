import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  detectOpenCode,
  detectManualOpenCode,
  supportedManualOpenCodeVersion,
  supportedOpenCodeVersion,
  type OpenCodeCompatibilityReport,
  verifyOpenCodeVersionEvidence,
} from '../packages/adapter-opencode/src/index.js';

const fixturePath = path.resolve('.tmp', 'opencode.exe');

describe('detectOpenCode', () => {
  it('reports the exact validated version and capability boundary', async () => {
    const probe = vi.fn(() => Promise.resolve(supportedOpenCodeVersion));

    await expect(
      detectOpenCode(fixturePath, new AbortController().signal, probe),
    ).resolves.toMatchObject({
      available: true,
      compatible: true,
      version: supportedOpenCodeVersion,
      capabilities: {
        prompt: { level: 'supported' },
        approvals: { level: 'supported' },
        approveAlways: { level: 'unsupported' },
        pause: { level: 'unsupported' },
      },
    });
    expect(probe).toHaveBeenCalledWith(fixturePath, expect.any(AbortSignal));
  });

  it('fails closed for unknown or malformed versions', async () => {
    for (const output of ['1.18.32', 'OpenCode development build']) {
      const result = await detectOpenCode(fixturePath, new AbortController().signal, () =>
        Promise.resolve(output),
      );
      expect(result.compatible).toBe(false);
      expect(result.capabilities.prompt.level).toBe('unsupported');
    }
  });

  it('keeps production pinned while accepting 1.18.35 only for manual owner mode', async () => {
    expect(supportedOpenCodeVersion).toBe('1.18.31');
    expect(supportedManualOpenCodeVersion).toBe('1.18.35');
    await expect(
      detectOpenCode(fixturePath, new AbortController().signal, () => Promise.resolve('1.18.35')),
    ).resolves.toMatchObject({
      available: true,
      compatible: false,
      version: '1.18.35',
      capabilities: { prompt: { level: 'unsupported' } },
    });
    await expect(
      detectManualOpenCode(fixturePath, new AbortController().signal, () =>
        Promise.resolve('1.18.35'),
      ),
    ).resolves.toMatchObject({
      available: true,
      compatible: true,
      version: '1.18.35',
      capabilities: { prompt: { level: 'supported' } },
    });
    await expect(
      detectManualOpenCode(fixturePath, new AbortController().signal, () =>
        Promise.resolve('1.18.34'),
      ),
    ).resolves.toMatchObject({
      available: true,
      compatible: false,
      version: '1.18.34',
      capabilities: { prompt: { level: 'unsupported' } },
    });
  });

  it('reports missing executables and cancellation without leaking process errors', async () => {
    const missing = await detectOpenCode(
      path.resolve('.tmp', 'missing-opencode.exe'),
      new AbortController().signal,
    );
    expect(missing).toMatchObject({
      available: false,
      compatible: false,
      reason: 'Configured OpenCode executable could not be verified.',
    });

    const cancelled = new AbortController();
    cancelled.abort();
    const probe = vi.fn(() => Promise.resolve(supportedOpenCodeVersion));
    await expect(detectOpenCode(fixturePath, cancelled.signal, probe)).resolves.toMatchObject({
      available: false,
      reason: 'Detection was cancelled.',
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it('rejects relative, UNC, and device executable paths before execution', async () => {
    for (const executablePath of [
      'opencode.exe',
      '\\\\server\\share\\opencode.exe',
      '\\\\?\\C:\\opencode.exe',
    ]) {
      await expect(detectOpenCode(executablePath, new AbortController().signal)).rejects.toThrow(
        /absolute local-drive/u,
      );
    }
  });

  it('accepts only exact owner-token version evidence for the same executable', () => {
    const evidence: OpenCodeCompatibilityReport = {
      available: true,
      compatible: true,
      executablePath: fixturePath,
      version: supportedOpenCodeVersion,
      capabilities: {
        prompt: { level: 'supported' as const },
        liveEvents: { level: 'supported' as const },
        approvals: { level: 'supported' as const },
        approveAlways: { level: 'unsupported' as const, reason: 'test' },
        pause: { level: 'unsupported' as const, reason: 'test' },
        resume: { level: 'unsupported' as const, reason: 'test' },
        modelInfo: { level: 'supported' as const },
        tokenUsage: { level: 'unsupported' as const, reason: 'test' },
        gracefulAbort: { level: 'supported' as const },
      },
    };
    expect(verifyOpenCodeVersionEvidence(evidence, fixturePath)).toBe(evidence);
    expect(() =>
      verifyOpenCodeVersionEvidence({ ...evidence, version: '1.18.32' }, fixturePath),
    ).toThrow(/evidence is invalid/u);
    expect(() =>
      verifyOpenCodeVersionEvidence(evidence, path.resolve('.tmp', 'other-opencode.exe')),
    ).toThrow(/evidence is invalid/u);
  });
});
