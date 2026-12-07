import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { inside, inventory, verifyArtifact } from '../tools/windows-staging/staging-artifact.mjs';

// The artifact tool is deliberately independent of application/runtime package exports.
const commit = 'a'.repeat(40);

describe('isolated staging artifact verification', () => {
  it('refuses the snapshot artifact CLI without importing private history or creating an artifact', async () => {
    const result = await promisify(execFile)(
      process.execPath,
      [path.resolve('tools/windows-staging/staging-artifact.mjs'), '--plan', commit],
      { timeout: 5000, windowsHide: true },
    ).then(
      () => undefined,
      (error: unknown) => error as { code: number; stdout: string; stderr: string },
    );
    expect(result?.code).toBe(1);
    expect(result?.stdout).toBe('');
    expect(result?.stderr).toContain('Staging artifact operation failed');
  });
  it('rejects traversal, sibling-prefix and cross-drive containment', () => {
    const root = path.resolve('.tmp/artifact');
    expect(inside(root, path.join(root, 'source'))).toBe(true);
    for (const target of [root, `${root}-other`, path.resolve(root, '..'), 'Z:\\other']) {
      expect(inside(root, target)).toBe(false);
    }
  });

  it('requires the exact commit, inventory, and unapproved activation state', async () => {
    const root = await mkdtemp(path.resolve('.tmp/staging-inventory-'));
    try {
      await mkdir(path.join(root, 'runtime'));
      await writeFile(path.join(root, 'runtime/node.exe'), 'fake binary for inventory only');
      const manifestPath = path.join(root, 'artifact-manifest.json');
      const manifest = {
        version: 1,
        commit,
        activationApproved: false,
        files: await inventory(root),
      };
      await writeFile(manifestPath, JSON.stringify(manifest));
      expect(await verifyArtifact(root, commit)).toMatchObject({ verified: true });
      await expect(verifyArtifact(root, commit, '0'.repeat(64))).rejects.toThrow(
        'Manifest digest mismatch',
      );
      await expect(verifyArtifact(root, 'b'.repeat(40))).rejects.toThrow('pin mismatch');
      await writeFile(path.join(root, 'extra.js'), 'unexpected addition');
      await expect(verifyArtifact(root, commit)).rejects.toThrow('inventory mismatch');
      await rm(path.join(root, 'extra.js'));
      await writeFile(path.join(root, '__proto__'), 'unexpected root file');
      await expect(verifyArtifact(root, commit)).rejects.toThrow('inventory mismatch');
      await rm(path.join(root, '__proto__'));
      await writeFile(path.join(root, 'runtime/node.exe'), 'modified binary');
      await expect(verifyArtifact(root, commit)).rejects.toThrow('inventory mismatch');
      await writeFile(manifestPath, JSON.stringify({ ...manifest, activationApproved: true }));
      await expect(verifyArtifact(root, commit)).rejects.toThrow('pin mismatch');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses an unexpected directory junction without reading its target files', async () => {
    const root = await mkdtemp(path.resolve('.tmp/staging-links-'));
    const external = await mkdtemp(path.resolve('.tmp/staging-external-'));
    try {
      await writeFile(path.join(external, 'untouched.txt'), 'outside');
      await symlink(
        external,
        path.join(root, 'unexpected'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await expect(inventory(root)).rejects.toThrow('Unexpected artifact link');
      expect(await readFile(path.join(external, 'untouched.txt'), 'utf8')).toBe('outside');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(external, { recursive: true, force: true });
    }
  });
});
