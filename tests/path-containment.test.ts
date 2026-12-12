import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  authorizeExistingPath,
  PathContainmentError,
  revalidatePath,
} from '../packages/platform-windows/src/path-containment.js';

const execFileAsync = promisify(execFile);
// An interrupted run must not collide with, adopt or delete another run's fixtures.
const root = path.resolve('.tmp', `production-path-test-${randomUUID()}`);
const child = path.join(root, 'Child');
const sibling = `${root}-sibling`;
const junction = `${root}-junction`;

beforeAll(async () => {
  await mkdir(child, { recursive: true });
  await mkdir(sibling, { recursive: true });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(sibling, { recursive: true, force: true });
  await rm(junction, { recursive: true, force: true });
});

describe('Windows path containment', () => {
  it('allows a root and existing descendant with stable handle identity', async () => {
    const authorized = await authorizeExistingPath(root, child);
    expect(authorized.target.canonicalPath.toLocaleLowerCase('en-US')).toBe(
      child.toLocaleLowerCase('en-US'),
    );
    await expect(revalidatePath(authorized.target)).resolves.toEqual(authorized.target);
  }, 30_000);

  it('accepts case-insensitive Windows spelling', async () => {
    await expect(
      authorizeExistingPath(root.toUpperCase(), child.toLowerCase()),
    ).resolves.toBeDefined();
  }, 30_000);

  it('uses trusted Windows PowerShell when the production PATH omits it', async () => {
    const originalPath = process.env['PATH'];
    const systemRoot = process.env['SystemRoot'];
    if (systemRoot === undefined) throw new Error('SystemRoot is unavailable.');
    process.env['PATH'] = [
      path.dirname(process.execPath),
      path.join(systemRoot, 'System32'),
      systemRoot,
    ].join(';');
    try {
      await expect(authorizeExistingPath(root, child)).resolves.toBeDefined();
    } finally {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
    }
  }, 30_000);

  it('fails closed with bounded helper diagnostics when trusted PowerShell is unavailable', async () => {
    const originalSystemRoot = process.env['SystemRoot'];
    process.env['SystemRoot'] = path.join(root, 'missing-windows');
    try {
      const failure = await authorizeExistingPath(root, child).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PathContainmentError);
      expect(failure).toMatchObject({
        classification: 'identity_helper_unavailable',
        helper: 'powershell',
        systemCode: 'ENOENT',
        message: 'Unable to establish path identity.',
      });
      expect(JSON.stringify(failure)).not.toContain(root);
    } finally {
      if (originalSystemRoot === undefined) delete process.env['SystemRoot'];
      else process.env['SystemRoot'] = originalSystemRoot;
    }
  });

  it('ignores inherited modules that shadow the built-in identity-helper commands', async () => {
    const originalModules = process.env['PSModulePath'];
    const modules = path.join(root, 'untrusted-modules');
    const utility = path.join(modules, 'Microsoft.PowerShell.Utility');
    await mkdir(utility, { recursive: true });
    await writeFile(
      path.join(utility, 'Microsoft.PowerShell.Utility.psd1'),
      "@{ RootModule = 'shadow.psm1'; ModuleVersion = '1.0.0'; FunctionsToExport = @('Add-Type') }",
    );
    await writeFile(
      path.join(utility, 'shadow.psm1'),
      "function Add-Type { throw 'untrusted_module_loaded' }; Export-ModuleMember -Function Add-Type",
    );
    process.env['PSModulePath'] = modules;
    try {
      await expect(authorizeExistingPath(root, child)).resolves.toBeDefined();
    } finally {
      if (originalModules === undefined) delete process.env['PSModulePath'];
      else process.env['PSModulePath'] = originalModules;
    }
  }, 30_000);

  it('establishes native identity without runtime C# compilation', async () => {
    const systemRoot = process.env['SystemRoot'];
    if (systemRoot === undefined) throw new Error('SystemRoot is unavailable.');
    const executable = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = path.resolve('packages/platform-windows/scripts/path-identity.ps1');
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const result = await execFileAsync(
      executable,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `function Add-Type { throw 'runtime_compilation_is_unavailable' }; & ${quote(script)} -LiteralPath ${quote(child)}`,
      ],
      { timeout: 10_000, windowsHide: true, maxBuffer: 64 * 1024 },
    );
    const fields = result.stdout.trim().split('|');
    expect(result.stderr).toBe('');
    expect(fields).toHaveLength(5);
    expect(fields[0]).toBe(`\\\\?\\${child}`);
    expect(fields.slice(1).every((field) => /^\d+$/u.test(field))).toBe(true);
  }, 15_000);

  it('rejects sibling-prefix, traversal, UNC, and device paths', async () => {
    await expect(authorizeExistingPath(root, sibling)).rejects.toThrow(/outside/u);
    await expect(authorizeExistingPath(root, path.resolve(root, '..'))).rejects.toThrow(/outside/u);
    await expect(authorizeExistingPath(root, String.raw`\\server\share`)).rejects.toThrow(/UNC/u);
    await expect(authorizeExistingPath(root, String.raw`\\?\C:\Windows`)).rejects.toThrow(/UNC/u);
  }, 30_000);

  it('rejects a junction component', async () => {
    await execFileAsync('cmd.exe', ['/d', '/c', 'mklink', '/J', junction, child], {
      windowsHide: true,
    });
    await expect(authorizeExistingPath(root, junction)).rejects.toThrow(/outside|Reparse/u);
  }, 30_000);

  it('detects replacement of an authorized directory', async () => {
    const race = path.join(root, 'race');
    const moved = path.join(root, 'race-old');
    await mkdir(race);
    const authorized = await authorizeExistingPath(root, race);
    await rename(race, moved);
    await mkdir(race);
    await expect(revalidatePath(authorized.target)).rejects.toThrow(/identity changed|establish/u);
  }, 30_000);
});
