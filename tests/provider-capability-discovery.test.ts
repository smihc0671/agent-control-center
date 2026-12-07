import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProviderCapabilityDiscoveryService } from '../apps/server/src/execution/provider-capability-discovery.js';
import { ProviderCapabilityRepository } from '../apps/server/src/execution/provider-capability-repository.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';

const databasePath = path.resolve('.tmp', 'provider-capability-discovery-test.sqlite');
const configured = { providerId: 'cloud-provider', modelId: 'high-model' } as const;
const request = { sourceId: 'fake-cloud', configured, locality: 'cloud' } as const;
const firstCheck = new Date('2026-09-22T00:00:00.000Z');

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('ProviderCapabilityDiscoveryService', () => {
  it('persists a validated bounded read-only capability and reloads it for routing', async () => {
    await withRepository(async (repository) => {
      const discover = vi.fn(() =>
        Promise.resolve({
          identity: configured,
          supportedReasoning: ['high'],
          quotaState: 'available',
        }),
      );
      const service = serviceAt(repository, firstCheck);

      await expect(
        service.discover(request, { sourceId: request.sourceId, discover }),
      ).resolves.toMatchObject({
        configured,
        observed: configured,
        identityValidated: true,
        status: 'available',
        discoveredAt: firstCheck.toISOString(),
        expiresAt: '2026-09-22T00:05:00.000Z',
      });
      expect(discover).toHaveBeenCalledWith(expect.any(AbortSignal));
      expect(repository.listForRouting('2026-09-22T00:04:59.999Z')).toHaveLength(1);
    });
  });

  it('marks expired capability data stale and excludes it from routing', async () => {
    await withRepository(async (repository) => {
      await serviceAt(repository, firstCheck).discover(request, fakeProvider());

      expect(repository.refreshStale('2026-09-22T00:05:00.000Z')).toBe(1);
      expect(repository.listForRouting('2026-09-22T00:05:00.000Z')).toEqual([]);
      expect(repository.get(request.sourceId, configured)).toMatchObject({
        status: 'stale',
        failureReason: 'Capability discovery expired.',
      });
    });
  });

  it('rejects observed identity mismatch without persisting unverified identity', async () => {
    await withRepository(async (repository) => {
      const result = await serviceAt(repository, firstCheck).discover(
        request,
        fakeProvider({ identity: { providerId: 'cloud-provider', modelId: 'other-model' } }),
      );

      expect(result).toMatchObject({
        status: 'unavailable',
        identityValidated: false,
        supportedReasoning: [],
        quotaState: 'unavailable',
      });
      expect(result.observed).toBeUndefined();
      expect(repository.listForRouting(firstCheck.toISOString())).toEqual([]);
    });
  });

  it('rejects a discovery implementation whose source identity does not match configuration', async () => {
    await withRepository(async (repository) => {
      const discover = vi.fn(() => Promise.resolve({}));
      const result = await serviceAt(repository, firstCheck).discover(request, {
        sourceId: 'different-source',
        discover,
      });

      expect(result).toMatchObject({ status: 'unavailable', identityValidated: false });
      expect(discover).not.toHaveBeenCalled();
    });
  });

  it('rejects missing capabilities and retains prior validated data only as stale', async () => {
    await withRepository(async (repository) => {
      const service = serviceAt(repository, firstCheck);
      await service.discover(request, fakeProvider());

      const result = await service.discover(request, fakeProvider({ supportedReasoning: [] }));
      expect(result).toMatchObject({
        status: 'stale',
        identityValidated: true,
        supportedReasoning: ['high'],
      });
      expect(repository.listForRouting(firstCheck.toISOString())).toEqual([]);
    });
  });

  it('records provider failure as unavailable and bounds a non-returning provider', async () => {
    await withRepository(async (repository) => {
      const failed = await serviceAt(repository, firstCheck).discover(request, {
        sourceId: request.sourceId,
        discover: () => Promise.reject(new Error('sensitive upstream error')),
      });
      expect(failed).toMatchObject({ status: 'unavailable', quotaState: 'unavailable' });
      expect(JSON.stringify(failed)).not.toContain('sensitive upstream error');

      const timed = await new ProviderCapabilityDiscoveryService({
        repository,
        now: () => new Date('2026-09-22T00:01:00.000Z'),
        timeoutMs: 5,
        maximumAgeMs: 300_000,
      }).discover(request, {
        sourceId: request.sourceId,
        discover: (signal: AbortSignal) =>
          new Promise((_, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('Discovery aborted.'));
              },
              { once: true },
            );
          }),
      });
      expect(timed.status).toBe('stale');
    });
  });

  it('refuses direct persistence of unverified provider/model identity', async () => {
    await withRepository((repository) => {
      expect(() =>
        repository.replaceAvailable(
          request.sourceId,
          {
            configured,
            observed: { providerId: configured.providerId, modelId: 'other-model' },
            locality: 'cloud',
            identityValidated: false,
            supportedReasoning: ['high'],
            quotaState: 'available',
            status: 'available',
            discoveredAt: firstCheck.toISOString(),
            expiresAt: '2026-09-22T00:05:00.000Z',
          },
          firstCheck.toISOString(),
        ),
      ).toThrow(/state is invalid/u);
      expect(repository.get(request.sourceId, configured)).toBeUndefined();
    });
  });
});

function serviceAt(repository: ProviderCapabilityRepository, now: Date) {
  return new ProviderCapabilityDiscoveryService({
    repository,
    now: () => now,
    timeoutMs: 50,
    maximumAgeMs: 300_000,
  });
}

function fakeProvider(overrides: Record<string, unknown> = {}) {
  return {
    sourceId: request.sourceId,
    discover: () =>
      Promise.resolve({
        identity: configured,
        supportedReasoning: ['high'],
        quotaState: 'available',
        ...overrides,
      }),
  };
}

async function withRepository(
  operation: (repository: ProviderCapabilityRepository) => void | Promise<void>,
): Promise<void> {
  const database: DatabaseConnection = openDatabase(databasePath);
  try {
    applyMigrations(database);
    await operation(new ProviderCapabilityRepository(database));
  } finally {
    database.close();
  }
}
