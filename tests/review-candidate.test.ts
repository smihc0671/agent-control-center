import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  candidateSourceAllowed,
  verifyReviewCandidate,
} from '../tools/windows-staging/review-candidate.mjs';
import { inventory, verifyArtifact } from '../tools/windows-staging/staging-artifact.mjs';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
describe('content-pinned uncommitted release review candidate', () => {
  it.each([
    '.env',
    '.npmrc',
    'auth.json',
    'docs/report.docx',
    '.tmp/recovery.json',
    'nested/private.pem',
    'node_modules/package.json',
    'data/backup.sqlite',
  ])('excludes sensitive/generated file %s', (name) => {
    expect(candidateSourceAllowed(name)).toBe(false);
  });
  it('verifies an exact inventory and refuses its use as a commit-approved production artifact', async () => {
    const root = await mkdtemp(path.resolve('.tmp/review-candidate-test-'));
    try {
      await mkdir(path.join(root, 'source'));
      await writeFile(path.join(root, 'source', 'fixture.ts'), 'fixture');
      const files = { 'fixture.ts': hash('fixture') },
        sourceSha256 = hash(JSON.stringify(files));
      await writeFile(path.join(root, 'source-pin.json'), JSON.stringify({ files, sourceSha256 }));
      const manifest = JSON.stringify({
        version: 'review-candidate-v1',
        sourceSha256,
        commitPinned: false,
        publicationApproved: false,
        activationApproved: false,
        files: await inventory(root),
      });
      await writeFile(path.join(root, 'artifact-manifest.json'), manifest);
      expect(await verifyReviewCandidate(root, sourceSha256, hash(manifest))).toMatchObject({
        verified: true,
        commitPinned: false,
        activationApproved: false,
      });
      await expect(verifyArtifact(root, 'a'.repeat(40), hash(manifest))).rejects.toThrow(
        'pin mismatch',
      );
      await writeFile(path.join(root, 'source', 'fixture.ts'), 'changed');
      await expect(verifyReviewCandidate(root, sourceSha256, hash(manifest))).rejects.toThrow(
        'inventory mismatch',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
