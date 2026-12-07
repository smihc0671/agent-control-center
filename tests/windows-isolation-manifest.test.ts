import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  readAndVerifyWindowsIsolationManifest,
  windowsIsolationProbeProtocolVersion,
  windowsProcessProbeProtocolVersion,
} from '../apps/server/src/supervisor/windows-isolation-manifest.js';

const enabled = process.platform === 'win32';
const names = ['openCode', 'node', 'probe', 'processProbe', 'controllerTarget'] as const;

describe.runIf(enabled)('Windows isolation version-5 manifest', () => {
  it('verifies reviewed source and staged target hashes with an exact Runtime inventory', async () => {
    const fixture = await createFixture();
    try {
      const manifest = await readAndVerifyWindowsIsolationManifest(fixture.manifestPath);
      expect(manifest.version).toBe(5);
      expect(manifest.protocols).toEqual({ isolationProbe: 1, processProbe: 1 });
    } finally {
      await fixture.remove();
    }
  });

  it('rejects stale, mismatched, missing, and unexpected staged files', async () => {
    for (const mutation of ['mismatch', 'missing', 'unexpected'] as const) {
      const fixture = await createFixture();
      try {
        if (mutation === 'mismatch') await writeFile(fixture.targets.node, 'stale target');
        if (mutation === 'missing') await rm(fixture.targets.processProbe);
        if (mutation === 'unexpected') {
          await writeFile(path.join(fixture.runtimeRoot, 'unexpected.dll'), 'unexpected');
        }
        await expect(readAndVerifyWindowsIsolationManifest(fixture.manifestPath)).rejects.toThrow(
          mutation === 'unexpected' ? /Unexpected isolation Runtime artifact/u : /hash|ENOENT/u,
        );
      } finally {
        await fixture.remove();
      }
    }
  });

  it('rejects missing and incompatible manifest or helper protocol versions', async () => {
    for (const mutate of [
      (manifest: Record<string, unknown>) => delete manifest['protocols'],
      (manifest: Record<string, unknown>) => {
        (manifest['protocols'] as Record<string, unknown>)['isolationProbe'] = 2;
      },
      (manifest: Record<string, unknown>) => {
        const artifacts = manifest['artifacts'] as Record<string, Record<string, unknown>>;
        delete artifacts['processProbe']?.['protocolVersion'];
      },
    ]) {
      const fixture = await createFixture();
      try {
        const manifest = JSON.parse(await readFile(fixture.manifestPath, 'utf8')) as Record<
          string,
          unknown
        >;
        mutate(manifest);
        await writeFile(fixture.manifestPath, JSON.stringify(manifest));
        await expect(readAndVerifyWindowsIsolationManifest(fixture.manifestPath)).rejects.toThrow(
          /protocol/u,
        );
      } finally {
        await fixture.remove();
      }
    }
  });
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acc-isolation-manifest-'));
  const sourceRoot = path.join(root, 'Sources');
  const sandboxRoot = path.join(root, 'Sandbox');
  const runtimeRoot = path.join(sandboxRoot, 'Runtime');
  await Promise.all([mkdir(sourceRoot), mkdir(runtimeRoot, { recursive: true })]);
  const files = {
    openCode: 'opencode.exe',
    node: 'node.exe',
    probe: 'windows-isolation-probe.mjs',
    processProbe: 'AccProcessAccessProbe.exe',
    controllerTarget: 'protected-controller-target.mjs',
  } as const;
  const artifacts: Record<string, Record<string, unknown>> = {};
  const targets = {} as Record<(typeof names)[number], string>;
  for (const name of names) {
    const sourcePath = path.join(sourceRoot, `${name}.source`);
    const targetPath = path.join(runtimeRoot, files[name]);
    const contents = `reviewed ${name}`;
    const digest = createHash('sha256').update(contents).digest('hex');
    await Promise.all([writeFile(sourcePath, contents), writeFile(targetPath, contents)]);
    targets[name] = targetPath;
    artifacts[name] = {
      kind: name === 'processProbe' ? 'compiled' : 'copied',
      sourcePath,
      sourceSha256: digest,
      targetPath,
      targetSha256: digest,
      ...(name === 'probe'
        ? { protocolVersion: windowsIsolationProbeProtocolVersion }
        : name === 'processProbe'
          ? { protocolVersion: windowsProcessProbeProtocolVersion }
          : {}),
    };
  }
  const manifestPath = path.join(root, 'manifest.json');
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 5,
      operationId: randomUUID().replaceAll('-', ''),
      workerSid: 'S-1-5-21-1-2-3-1001',
      credentialPath: path.join(sandboxRoot, 'Control', 'worker-credential.dpapi'),
      sandboxRoot,
      protocols: {
        isolationProbe: windowsIsolationProbeProtocolVersion,
        processProbe: windowsProcessProbeProtocolVersion,
      },
      artifacts,
    }),
  );
  return {
    manifestPath,
    runtimeRoot,
    targets,
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
