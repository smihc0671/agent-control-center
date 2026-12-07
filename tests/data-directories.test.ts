import { lstat, mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DataDirectoryError,
  initializeDataDirectories,
} from '../packages/platform-windows/src/data-directories.js';

const fixtureRoot = path.win32.resolve('.tmp', 'data-directories-test');

afterEach(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe('initializeDataDirectories', () => {
  it('creates the bounded application directory structure', async () => {
    const directories = await initializeDataDirectories(fixtureRoot);

    expect(Object.keys(directories)).toEqual(['root', 'database', 'logs', 'backups']);
    for (const directory of [
      directories.root,
      directories.database,
      directories.logs,
      directories.backups,
    ]) {
      expect((await lstat(directory)).isDirectory()).toBe(true);
    }
  });

  it('rejects relative and network paths before filesystem access', async () => {
    await expect(initializeDataDirectories('relative')).rejects.toBeInstanceOf(DataDirectoryError);
    await expect(initializeDataDirectories(String.raw`\\server\share`)).rejects.toBeInstanceOf(
      DataDirectoryError,
    );
  });

  it('rejects a root directory alias', async () => {
    const target = path.win32.join(fixtureRoot, 'target');
    const alias = path.win32.join(fixtureRoot, 'alias');
    await mkdir(target, { recursive: true });
    await symlink(target, alias, 'junction');

    await expect(initializeDataDirectories(alias)).rejects.toThrow(/alias|reparse/u);
  });
});
