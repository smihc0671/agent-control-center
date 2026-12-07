import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import {
  ProjectService,
  type ProjectPathService,
} from '../apps/server/src/projects/project-service.js';

const databasePath = path.resolve('.tmp', 'project-service-test.sqlite');
const occurredAt = '2026-09-21T00:00:00.000Z';
const identity = {
  canonicalPath: String.raw`F:\Projects\Fixture`,
  volumeSerial: 10,
  fileId: '1:2',
};

afterEach(async () => {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
});

describe('ProjectService', () => {
  it('creates, lists, updates, and deduplicates validated adapters', async () => {
    await withService(async (service) => {
      const created = await service.create({
        authorized: true,
        displayName: 'Fixture',
        path: identity.canonicalPath,
        enabledAdapters: ['opencode', 'opencode'],
        occurredAt,
      });
      expect(created).toMatchObject({
        displayName: 'Fixture',
        enabledAdapters: ['opencode'],
        version: 1,
      });
      expect(service.list(true)).toHaveLength(1);
      const updated = await service.update({
        authorized: true,
        id: created.id,
        expectedVersion: 1,
        displayName: 'Renamed',
        path: identity.canonicalPath,
        enabledAdapters: ['opencode'],
        occurredAt,
      });
      expect(updated).toMatchObject({ displayName: 'Renamed', version: 2 });
    });
  });

  it('revalidates identity before every project-scoped operation', async () => {
    const paths = fakePaths();
    await withService(async (service) => {
      const project = await service.create({
        authorized: true,
        displayName: 'Fixture',
        path: identity.canonicalPath,
        enabledAdapters: ['opencode'],
        occurredAt,
      });
      await service.revalidateForOperation(project.id, true);
      expect(paths.revalidate).toHaveBeenCalledWith(identity);
    }, paths);
  });

  it('binds creation to an expected pre-registration path identity', async () => {
    const paths = fakePaths();
    await withService(async (service) => {
      await expect(
        service.create({
          authorized: true,
          displayName: 'Fixture',
          path: identity.canonicalPath,
          enabledAdapters: ['opencode'],
          occurredAt,
          expectedRootIdentity: { ...identity, fileId: 'replacement' },
        }),
      ).rejects.toThrow(/identity changed/u);
      expect(service.list(true)).toHaveLength(0);
    }, paths);
  });

  it('blocks changed roots, unauthorized access, and unsupported adapters', async () => {
    const paths = fakePaths();
    await withService(async (service) => {
      await expect(
        service.create({
          authorized: false,
          displayName: 'Fixture',
          path: identity.canonicalPath,
          enabledAdapters: ['opencode'],
          occurredAt,
        }),
      ).rejects.toThrow(/not authorized/u);
      await expect(
        service.create({
          authorized: true,
          displayName: 'Fixture',
          path: identity.canonicalPath,
          enabledAdapters: ['unknown'],
          occurredAt,
        }),
      ).rejects.toThrow(/Only the validated/u);
      const project = await service.create({
        authorized: true,
        displayName: 'Fixture',
        path: identity.canonicalPath,
        enabledAdapters: ['opencode'],
        occurredAt,
      });
      paths.revalidate.mockRejectedValueOnce(new Error('Path identity changed'));
      await expect(service.revalidateForOperation(project.id, true)).rejects.toThrow(
        /identity changed/u,
      );
    }, paths);
  });
});

function fakePaths() {
  return {
    authorize: vi.fn(() => Promise.resolve({ root: identity })),
    revalidate: vi.fn(() => Promise.resolve(identity)),
  } satisfies ProjectPathService;
}

async function withService(
  operation: (service: ProjectService) => Promise<void>,
  paths: ProjectPathService = fakePaths(),
): Promise<void> {
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    await operation(new ProjectService(database, paths));
  } finally {
    database.close();
  }
}
