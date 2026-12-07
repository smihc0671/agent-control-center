import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ProjectCreationError,
  ProjectCreationService,
  validateProjectName,
} from '../apps/server/src/projects/project-creation-service.js';
import type { ProjectService } from '../apps/server/src/projects/project-service.js';
import {
  PathContainmentError,
  type PathIdentity,
} from '../packages/platform-windows/src/path-containment.js';

const root = path.resolve('.tmp', 'project-creation-root');

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ProjectCreationService', () => {
  it('creates an empty direct child and registers it through ProjectService', async () => {
    await mkdir(root, { recursive: true });
    const create = vi.fn<ProjectService['create']>((input) =>
      Promise.resolve(projectRecord(input.displayName, input.path)),
    );
    const revalidateForOperation = vi.fn<ProjectService['revalidateForOperation']>((id) =>
      Promise.resolve(projectRecord('RemoteTestApp', path.join(root, 'RemoteTestApp'), id)),
    );
    const service = new ProjectCreationService(
      { create, revalidateForOperation },
      { root, paths: fakePaths(root) },
    );

    const result = await service.create({
      authorized: true,
      name: 'RemoteTestApp',
      occurredAt: '2026-10-01T00:00:00.000Z',
    });

    expect(result.canonicalRoot).toBe(path.join(root, 'RemoteTestApp'));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'RemoteTestApp',
        path: path.join(root, 'RemoteTestApp'),
        enabledAdapters: ['opencode'],
        expectedRootIdentity: identity(path.join(root, 'RemoteTestApp')),
      }),
    );
    expect(revalidateForOperation).toHaveBeenCalledWith('project_1', true);
    await expect(readFile(path.join(root, 'RemoteTestApp', 'missing.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('does not overwrite an existing directory or file', async () => {
    await mkdir(path.join(root, 'Existing'), { recursive: true });
    await writeFile(path.join(root, 'Existing', 'keep.txt'), 'untouched');
    const service = serviceFixture(root);

    await expect(
      service.create({ authorized: true, name: 'Existing', occurredAt: new Date().toISOString() }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(readFile(path.join(root, 'Existing', 'keep.txt'), 'utf8')).resolves.toBe(
      'untouched',
    );
  });

  it.each([
    '',
    '.',
    '..',
    '../escape',
    '..\\escape',
    String.raw`C:\Windows`,
    String.raw`\\server\share`,
    'nested/name',
    'nested\\name',
    'NUL',
    'con.txt',
    'trailing.',
    'trailing ',
    'null\0byte',
  ])('rejects unsafe project name %j before filesystem creation', async (name) => {
    expect(() => validateProjectName(name)).toThrow(ProjectCreationError);
    await expect(readFile(path.resolve(root, '..', 'escape'))).rejects.toBeDefined();
  });

  it('rejects a canonicalized child outside the trusted root after creation', async () => {
    await mkdir(root, { recursive: true });
    const outside = path.resolve('.tmp', 'outside-project');
    const service = new ProjectCreationService(
      {
        create: vi.fn(),
        revalidateForOperation: vi.fn(),
      },
      {
        root,
        paths: {
          authorize: vi.fn((authorizedRoot: string, target: string) =>
            Promise.resolve({
              root: identity(authorizedRoot),
              target: identity(target === authorizedRoot ? authorizedRoot : outside),
            }),
          ),
          revalidate: vi.fn((value: PathIdentity) => Promise.resolve(value)),
        },
      },
    );

    await expect(
      service.create({ authorized: true, name: 'Escape', occurredAt: new Date().toISOString() }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('emits only bounded helper diagnostics when trusted root identity cannot run', async () => {
    const diagnose = vi.fn(() => Promise.resolve());
    const service = new ProjectCreationService(
      { create: vi.fn(), revalidateForOperation: vi.fn() },
      {
        root,
        diagnose,
        paths: {
          authorize: vi.fn(() =>
            Promise.reject(
              new PathContainmentError('Unable to establish path identity.', {
                classification: 'identity_helper_unavailable',
                helper: 'powershell',
                systemCode: 'ENOENT',
              }),
            ),
          ),
          revalidate: vi.fn(),
        },
      },
    );

    await expect(
      service.create({
        authorized: true,
        name: 'RemoteTestApp',
        occurredAt: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({
      message: 'The trusted project root is unavailable.',
    });
    expect(diagnose).toHaveBeenCalledWith('trusted_project_root_identity_helper_unavailable', {
      helper: 'powershell',
      systemCode: 'ENOENT',
    });
    expect(JSON.stringify(diagnose.mock.calls)).not.toContain(root);
  });
});

function serviceFixture(projectRoot: string): ProjectCreationService {
  return new ProjectCreationService(
    {
      create: vi.fn<ProjectService['create']>((input) =>
        Promise.resolve(projectRecord(input.displayName, input.path)),
      ),
      revalidateForOperation: vi.fn<ProjectService['revalidateForOperation']>((id) =>
        Promise.resolve(projectRecord('Existing', path.join(projectRoot, 'Existing'), id)),
      ),
    },
    { root: projectRoot, paths: fakePaths(projectRoot) },
  );
}

function fakePaths(projectRoot: string) {
  return {
    authorize: vi.fn((authorizedRoot: string, target: string) =>
      Promise.resolve({ root: identity(authorizedRoot), target: identity(target) }),
    ),
    revalidate: vi.fn(() => Promise.resolve(identity(projectRoot))),
  };
}

function identity(canonicalPath: string) {
  return { canonicalPath, volumeSerial: 1, fileId: canonicalPath.toLocaleLowerCase('en-US') };
}

function projectRecord(displayName: string, canonicalRoot: string, id = 'project_1') {
  return {
    id,
    displayName,
    userPath: canonicalRoot,
    canonicalRoot,
    allowedRoot: canonicalRoot,
    rootIdentity: identity(canonicalRoot),
    enabledAdapters: ['opencode'],
    version: 1,
  };
}
