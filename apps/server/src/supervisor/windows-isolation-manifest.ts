import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

export const windowsIsolationManifestVersion = 5;
export const windowsIsolationProbeProtocolVersion = 1;
export const windowsProcessProbeProtocolVersion = 1;

const artifactNames = ['openCode', 'node', 'probe', 'processProbe', 'controllerTarget'] as const;

type ArtifactName = (typeof artifactNames)[number];

export interface WindowsIsolationArtifact {
  readonly kind: 'copied' | 'compiled';
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly targetPath: string;
  readonly targetSha256: string;
  readonly protocolVersion?: number;
}

export interface WindowsIsolationManifest {
  readonly version: 5;
  readonly operationId: string;
  readonly workerSid: string;
  readonly credentialPath: string;
  readonly sandboxRoot: string;
  readonly protocols: {
    readonly isolationProbe: 1;
    readonly processProbe: 1;
  };
  readonly artifacts: Readonly<Record<ArtifactName, WindowsIsolationArtifact>>;
}

export async function readAndVerifyWindowsIsolationManifest(
  manifestPath: string,
): Promise<WindowsIsolationManifest> {
  const manifest = parseManifest(await readFile(manifestPath, 'utf8'));
  const runtimeRoot = path.win32.join(manifest.sandboxRoot, 'Runtime');
  const expectedTargets = new Set<string>();

  for (const name of artifactNames) {
    const artifact = manifest.artifacts[name];
    const targetPath = path.win32.normalize(artifact.targetPath);
    if (!inside(runtimeRoot, targetPath)) {
      throw new Error(`Isolation manifest ${name} target is outside the Runtime root.`);
    }
    const key = targetPath.toLowerCase();
    if (expectedTargets.has(key)) throw new Error('Isolation manifest contains duplicate targets.');
    expectedTargets.add(key);
    await verifyRegularFile(artifact.sourcePath, artifact.sourceSha256, `${name} source`);
    await verifyRegularFile(targetPath, artifact.targetSha256, `${name} target`);
  }

  const entries = await readdir(runtimeRoot, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.win32.join(runtimeRoot, entry.name);
    if (!entry.isFile() || !expectedTargets.has(path.win32.normalize(entryPath).toLowerCase())) {
      throw new Error(`Unexpected isolation Runtime artifact: ${entry.name}`);
    }
  }
  if (entries.length !== expectedTargets.size) {
    throw new Error('Isolation Runtime inventory is incomplete.');
  }
  return manifest;
}

function parseManifest(json: string): WindowsIsolationManifest {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    throw new Error('Windows isolation manifest is not valid JSON.');
  }
  if (!isRecord(value) || value['version'] !== windowsIsolationManifestVersion) {
    throw new Error('Windows isolation manifest version 5 is required.');
  }
  if (
    !isRecord(value['protocols']) ||
    value['protocols']['isolationProbe'] !== windowsIsolationProbeProtocolVersion ||
    value['protocols']['processProbe'] !== windowsProcessProbeProtocolVersion
  ) {
    throw new Error('Windows isolation manifest protocol versions are incompatible.');
  }
  if (
    typeof value['operationId'] !== 'string' ||
    !/^[0-9a-f]{32}$/u.test(value['operationId']) ||
    typeof value['workerSid'] !== 'string' ||
    !/^S-1-(?:\d+-){1,14}\d+$/u.test(value['workerSid']) ||
    !isLocalPath(value['credentialPath']) ||
    !isLocalPath(value['sandboxRoot']) ||
    !isRecord(value['artifacts']) ||
    !sameKeys(value['artifacts'], artifactNames)
  ) {
    throw new Error('Windows isolation manifest structure is invalid.');
  }

  for (const name of artifactNames) {
    const artifact = value['artifacts'][name];
    if (
      (name === 'probe' &&
        (!isRecord(artifact) ||
          artifact['protocolVersion'] !== windowsIsolationProbeProtocolVersion)) ||
      (name === 'processProbe' &&
        (!isRecord(artifact) || artifact['protocolVersion'] !== windowsProcessProbeProtocolVersion))
    ) {
      throw new Error(`Windows isolation manifest helper protocol is incompatible: ${name}`);
    }
    if (
      !isRecord(artifact) ||
      (artifact['kind'] !== 'copied' && artifact['kind'] !== 'compiled') ||
      !isLocalPath(artifact['sourcePath']) ||
      !sha256(artifact['sourceSha256']) ||
      !isLocalPath(artifact['targetPath']) ||
      !sha256(artifact['targetSha256']) ||
      (artifact['kind'] === 'copied' && artifact['sourceSha256'] !== artifact['targetSha256'])
    ) {
      throw new Error(`Windows isolation manifest artifact is invalid: ${name}`);
    }
  }
  return value as unknown as WindowsIsolationManifest;
}

async function verifyRegularFile(
  filename: string,
  expectedHash: string,
  name: string,
): Promise<void> {
  const metadata = await lstat(filename);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error(`Isolation ${name} is not a single-link regular file.`);
  }
  const actualHash = createHash('sha256')
    .update(await readFile(filename))
    .digest('hex');
  if (actualHash !== expectedHash) throw new Error(`Isolation ${name} hash does not match.`);
}

function inside(root: string, candidate: string): boolean {
  const relative = path.win32.relative(path.win32.normalize(root), path.win32.normalize(candidate));
  return relative.length > 0 && !relative.startsWith('..') && !path.win32.isAbsolute(relative);
}

function isLocalPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z]:[\\/]/u.test(value) &&
    !value.includes('\0') &&
    !/^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  );
}

function sha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

function sameKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return (
    actual.length === sortedExpected.length &&
    sortedExpected.every((key, index) => actual[index] === key)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
