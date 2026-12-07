import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { StructuredLogger } from '../apps/server/src/logging/logger.js';

const directory = path.resolve('.tmp', 'logger-test');
const now = new Date('2026-09-20T12:00:00.000Z');

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('StructuredLogger', () => {
  it('redacts secret fields and token-shaped values before persistence', async () => {
    const logger = createLogger();
    await logger.log('info', 'request completed', 'correlation_1234', {
      password: 'seeded-password',
      nested: { authorization: 'Bearer seeded-token' },
      note: 'Basic ZmFrZTpmYWtl',
    });

    const content = await readFile(path.join(directory, 'operational-2026-09-20.ndjson'), 'utf8');
    expect(content).not.toContain('seeded-password');
    expect(content).not.toContain('seeded-token');
    expect(content).not.toContain('ZmFrZTpmYWtl');
    expect(content).toContain('[REDACTED]');
  });

  it('bounds oversized fields and records', async () => {
    const logger = createLogger({ maxFieldBytes: 16, maxRecordBytes: 300 });
    await logger.log('warn', 'bounded', 'correlation_1234', { output: 'x'.repeat(10_000) });

    const file = path.join(directory, 'operational-2026-09-20.ndjson');
    expect((await stat(file)).size).toBeLessThanOrEqual(301);
    expect(await readFile(file, 'utf8')).toContain('TRUNCATED');
  });

  it('requires a bounded correlation ID', async () => {
    await expect(createLogger().log('info', 'message', 'short')).rejects.toThrow(/correlation ID/u);
  });

  it('removes old operational logs without touching unrelated files', async () => {
    const oldLog = path.join(directory, 'operational-2026-08-01.ndjson');
    const unrelated = path.join(directory, 'audit.ndjson');
    await mkdir(directory, { recursive: true });
    await writeFile(oldLog, '{}\n');
    await writeFile(unrelated, '{}\n');
    const oldDate = new Date('2026-08-01T00:00:00.000Z');
    await utimes(oldLog, oldDate, oldDate);

    await createLogger().enforceRetention();

    await expect(stat(oldLog)).rejects.toThrow();
    expect((await stat(unrelated)).isFile()).toBe(true);
  });
  it('serializes competing writers and refuses growth beyond the configured current-log quota', async () => {
    const logger = createLogger({ retentionBytes: 600 });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => logger.log('info', 'bounded', 'correlation_1234')),
    );
    expect(results.some((result) => result.status === 'rejected')).toBe(true);
    expect(
      (await stat(path.join(directory, 'operational-2026-09-20.ndjson'))).size,
    ).toBeLessThanOrEqual(600);
  });
});

function createLogger(overrides: Partial<ConstructorParameters<typeof StructuredLogger>[0]> = {}) {
  return new StructuredLogger({
    directory,
    maxFieldBytes: 4096,
    maxRecordBytes: 65_536,
    retentionDays: 14,
    retentionBytes: 256 * 1024 * 1024,
    now: () => now,
    ...overrides,
  });
}
