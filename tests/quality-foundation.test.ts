import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { classifySourceFileSize, sourceFileThresholds } from '../tools/check-boundary-policy.mjs';

const workspacePaths = [
  'apps/server',
  'apps/web',
  'packages/contracts',
  'packages/core',
  'packages/adapter-opencode',
  'packages/integration-omniroute',
  'packages/platform-windows',
] as const;

describe('workspace quality foundation', () => {
  it.each(workspacePaths)('%s defines build and typecheck scripts', async (workspacePath) => {
    const manifestPath = new URL(`../${workspacePath}/package.json`, import.meta.url);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      scripts: Record<string, string>;
    };

    expect(manifest.scripts['build']).toBeTypeOf('string');
    expect(manifest.scripts['typecheck']).toBeTypeOf('string');
  });
});

describe('source-file responsibility thresholds', () => {
  it('warns at the review threshold without failing', () => {
    expect(sourceFileThresholds).toEqual({ reviewLines: 400, maximumLines: 600 });
    expect(classifySourceFileSize('apps/server/src/cohesive.ts', 399)).toBeUndefined();
    expect(classifySourceFileSize('apps/server/src/cohesive.ts', 400)).toMatchObject({
      level: 'warning',
    });
    expect(classifySourceFileSize('apps/server/src/cohesive.ts', 600)).toMatchObject({
      level: 'warning',
    });
  });

  it('fails only above the hard threshold and excludes reviewed generated categories', () => {
    expect(classifySourceFileSize('apps/server/src/overloaded.ts', 601)).toMatchObject({
      level: 'error',
    });
    expect(
      classifySourceFileSize('apps/server/src/persistence/migrations.ts', 900),
    ).toBeUndefined();
    expect(classifySourceFileSize('apps/server/src/fixtures/large.ts', 900)).toBeUndefined();
  });
});
