import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { UnattendedTaskDefinition } from '@agent-control-center/core';
import { afterEach, describe, expect, it } from 'vitest';

import { ProviderCapabilityRepository } from '../apps/server/src/execution/provider-capability-repository.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { DurableUnattendedQuotaPort } from '../apps/server/src/supervisor/unattended-provider-quota.js';

const databasePath = path.resolve('.tmp', 'unattended-provider-quota-test.sqlite');
const now = new Date('2026-09-23T16:00:00.000Z');
const identity = { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' } as const;
const task: UnattendedTaskDefinition = {
  id: 'task_quota',
  projectId: 'project_quota',
  title: 'Quota test',
  instruction: 'Exercise deterministic quota evidence.',
  kind: 'security_architecture',
  reasoning: 'high',
  execution: 'cloud_required',
  priority: 100,
  maximumAttempts: 1,
  ...identity,
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('durable unattended provider quota port', () => {
  it('maps only fresh exact cloud evidence to available', async () => {
    await withPort(async ({ repository, port }) => {
      persist(repository, 'available');

      await expect(port.check(task, signal())).resolves.toEqual({
        status: 'available',
        observedAt: now.toISOString(),
      });
    });
  });

  it('maps a validated quota restriction with its bounded retry time', async () => {
    await withPort(async ({ repository, port }) => {
      persist(repository, 'waiting_for_provider_quota', '2026-09-23T16:05:00.000Z');

      await expect(port.check(task, signal())).resolves.toEqual({
        status: 'quota_restricted',
        observedAt: now.toISOString(),
        retryAt: '2026-09-23T16:05:00.000Z',
      });
    });
  });

  it('fails closed for absent, expired, wrong-source, and wrong-model evidence', async () => {
    await withPort(async ({ repository, port }) => {
      await expect(port.check(task, signal())).resolves.toMatchObject({ status: 'unknown' });
      persist(repository, 'available', undefined, '2026-09-23T15:59:59.999Z');
      await expect(port.check(task, signal())).resolves.toMatchObject({ status: 'unknown' });

      const otherSource = new DurableUnattendedQuotaPort(repository, {
        sourceId: 'other-source',
        now: () => now,
      });
      await expect(otherSource.check(task, signal())).resolves.toMatchObject({ status: 'unknown' });
      await expect(
        port.check({ ...task, modelId: 'cx/gpt-5.6-sol-medium' }, signal()),
      ).resolves.toMatchObject({ status: 'unknown' });
    });
  });
});

function persist(
  repository: ProviderCapabilityRepository,
  quotaState: 'available' | 'waiting_for_provider_quota',
  retryAt?: string,
  expiresAt = '2026-09-23T16:05:00.000Z',
): void {
  repository.replaceAvailable(
    'omniroute-cloud',
    {
      configured: identity,
      observed: identity,
      locality: 'cloud',
      identityValidated: true,
      supportedReasoning: ['high'],
      quotaState,
      ...(retryAt === undefined ? {} : { retryAt }),
      status: 'available',
      discoveredAt: '2026-09-23T15:59:00.000Z',
      expiresAt,
    },
    now.toISOString(),
  );
}

async function withPort(
  operation: (context: {
    repository: ProviderCapabilityRepository;
    port: DurableUnattendedQuotaPort;
  }) => Promise<void>,
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const repository = new ProviderCapabilityRepository(database);
    await operation({
      repository,
      port: new DurableUnattendedQuotaPort(repository, {
        sourceId: 'omniroute-cloud',
        now: () => now,
      }),
    });
  } finally {
    database.close();
  }
}

function signal(): AbortSignal {
  return new AbortController().signal;
}
