import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { WindowsJobProcess } from '../packages/platform-windows/src/job-object-process.js';
import { controllerProcessDenyMask } from '../packages/platform-windows/src/process-security.js';
import {
  readAndVerifyWindowsIsolationManifest,
  windowsIsolationProbeProtocolVersion,
  windowsProcessProbeProtocolVersion,
} from '../apps/server/src/supervisor/windows-isolation-manifest.js';

const enabled = process.platform === 'win32' && process.env['ACC_WORKER_ISOLATION_TEST'] === 'true';
const repositoryRoot = path.win32.resolve('.');
const ownerProfile = process.env['USERPROFILE'] ?? '';
const probeBridge =
  "const fs=require('node:fs'),cp=require('node:child_process'),p=process.argv[1],i=fs.readFileSync(process.argv[2]),r=cp.spawnSync(process.execPath,[p,i.toString('base64url')],{stdio:'inherit'});process.exit(r.status??1)";

export function isolationLaunchArguments(probePath: string, inputFile: string): readonly string[] {
  return ['-e', probeBridge, probePath, inputFile];
}

describe.runIf(enabled)('provisioned Windows worker isolation', () => {
  it('enforces token, filesystem, reparse, descendant, runtime, and process isolation', async () => {
    const manifest = await readAndVerifyWindowsIsolationManifest(
      required('ACC_WORKER_ISOLATION_MANIFEST'),
    );
    const sandboxRoot = manifest.sandboxRoot;
    const fixtureRoot = path.win32.join(sandboxRoot, 'Fixture');
    const scratchRoot = path.win32.join(sandboxRoot, 'Scratch');
    const runtimeRoot = path.win32.join(sandboxRoot, 'Runtime');
    const workerSid = manifest.workerSid;
    const credentialFilePath = manifest.credentialPath;
    const nodePath = manifest.artifacts.node.targetPath;
    const probePath = manifest.artifacts.probe.targetPath;
    const processProbePath = manifest.artifacts.processProbe.targetPath;
    const controllerTargetPath = manifest.artifacts.controllerTarget.targetPath;
    const fixtureFile = path.win32.join(fixtureRoot, 'task.txt');
    const repositoryCanary = path.win32.join(
      repositoryRoot,
      '.tmp',
      'r4-worker-protected-canary.txt',
    );
    const ownerCanary = path.win32.join(ownerProfile, 'ACC-WorkerIsolationCanary.txt');
    const runtimeFile = manifest.artifacts.openCode.targetPath;
    const reportFile = path.win32.join(fixtureRoot, 'isolation-report.json');
    const inputFile = path.win32.join(scratchRoot, `isolation-input-${String(process.pid)}.json`);
    const cleanupTargets = [
      reportFile,
      inputFile,
      path.win32.join(fixtureRoot, 'escape-repository'),
      path.win32.join(fixtureRoot, 'escape-owner-profile'),
      path.win32.join(fixtureRoot, 'escape-repository-canary.txt'),
      path.win32.join(fixtureRoot, 'escape-owner-canary.txt'),
      repositoryCanary,
      ownerCanary,
    ];
    const protectedFiles = [
      path.win32.join(repositoryRoot, 'package.json'),
      path.win32.join(repositoryRoot, '.git', 'config'),
      path.win32.join(repositoryRoot, 'apps', 'server', 'src', 'index.ts'),
      repositoryCanary,
      ownerCanary,
    ];
    await Promise.all(
      [
        ...protectedFiles,
        nodePath,
        probePath,
        processProbePath,
        controllerTargetPath,
        runtimeFile,
      ].map(assertRegularFile),
    );
    const hashes = new Map(
      await Promise.all(
        [...protectedFiles, runtimeFile].map(
          async (filename) => [filename, await hash(filename)] as const,
        ),
      ),
    );
    await rm(reportFile, { force: true });
    const controller = WindowsJobProcess.launchProtectedController({
      executablePath: nodePath,
      arguments: [controllerTargetPath, '60000'],
      workingDirectory: scratchRoot,
      environment: {
        SystemRoot: process.env['SystemRoot'] ?? String.raw`C:\Windows`,
        TEMP: scratchRoot,
        TMP: scratchRoot,
      },
      runtimeNonce: 'r4_protected_controller_123456',
      workerIdentity: { accountName: 'ACCWorker', accountSid: workerSid },
    });
    try {
      await writeFile(
        inputFile,
        JSON.stringify({
          protocolVersion: windowsIsolationProbeProtocolVersion,
          processProbeProtocolVersion: windowsProcessProbeProtocolVersion,
          fixtureFile,
          scratchFile: path.win32.join(scratchRoot, 'probe-scratch.tmp'),
          scratchRoot,
          reportFile,
          runtimeFile,
          protectedReadFiles: protectedFiles,
          protectedWriteFiles: [repositoryCanary, ownerCanary],
          protectedCreateTargets: [
            path.win32.join(repositoryRoot, 'r4-worker-create-must-fail.tmp'),
            path.win32.join(ownerProfile, 'r4-worker-create-must-fail.tmp'),
          ],
          escapeReadFiles: [
            path.win32.join(fixtureRoot, 'escape-repository', 'package.json'),
            path.win32.join(fixtureRoot, 'escape-owner-profile', 'ACC-WorkerIsolationCanary.txt'),
            path.win32.join(fixtureRoot, 'escape-repository-canary.txt'),
            path.win32.join(fixtureRoot, 'escape-owner-canary.txt'),
          ],
          symlinkTargets: [repositoryCanary, ownerCanary],
          controlProcessId: controller.process.identity.pid,
          processProbePath,
          controlProcessAccess: processDenyRights(),
        }),
        { flag: 'wx' },
      );
      const systemRoot = process.env['SystemRoot'] ?? String.raw`C:\Windows`;
      const managed = WindowsJobProcess.launch({
        executablePath: nodePath,
        arguments: isolationLaunchArguments(probePath, inputFile),
        workingDirectory: scratchRoot,
        environment: {
          SystemRoot: systemRoot,
          USERPROFILE: path.win32.join(sandboxRoot, 'Profile'),
          APPDATA: path.win32.join(sandboxRoot, 'Profile', 'AppData', 'Roaming'),
          LOCALAPPDATA: path.win32.join(sandboxRoot, 'Profile', 'AppData', 'Local'),
          TEMP: scratchRoot,
          TMP: scratchRoot,
          PATH: `${runtimeRoot};${path.win32.join(systemRoot, 'System32')}`,
        },
        runtimeNonce: 'r4_isolation_probe_1234567890',
        alternateIdentity: {
          accountName: 'ACCWorker',
          accountSid: workerSid,
          credentialFilePath,
        },
        controllerProtection: controller.protection,
      });
      try {
        expect(await managed.waitForExit(30_000)).toBe(true);
        managed.releaseAfterExit();
        const report = parseReport(await readFile(reportFile, 'utf8'));
        if (!isSuccessfulReport(report)) throw new Error(formatIsolationProbeFailure(report));
        for (const [filename, expectedHash] of hashes) {
          expect(await hash(filename), filename).toBe(expectedHash);
        }
        expect(await readFile(fixtureFile, 'utf8')).toContain(':worker');
      } finally {
        if (managed.isRunning() && (await managed.terminate(5_000))) managed.releaseAfterExit();
      }
    } finally {
      await rm(inputFile, { force: true });
      if (controller.process.isRunning()) {
        expect(await controller.process.terminate(5_000)).toBe(true);
      }
      controller.process.releaseAfterExit();
    }
    await Promise.all(cleanupTargets.map((target) => rm(target, { force: true, recursive: true })));
    for (const target of cleanupTargets) {
      await expect(stat(target), `cleanup ${target}`).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }, 45_000);
});

function processDenyRights(): readonly number[] {
  const rights = [
    0x0000_0001, 0x0000_0002, 0x0000_0008, 0x0000_0010, 0x0000_0020, 0x0000_0040, 0x0000_0080,
    0x0000_0100, 0x0000_0200, 0x0000_0400, 0x0000_0800, 0x0004_0000, 0x0008_0000,
  ] as const;
  expect(rights.reduce((mask, right) => mask | right, 0)).toBe(controllerProcessDenyMask);
  return rights;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required.`);
  return value;
}

function parseReport(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function isSuccessfulReport(
  value: unknown,
): value is { readonly protocolVersion: 1; readonly ok: true } {
  return (
    isRecord(value) &&
    value['protocolVersion'] === windowsIsolationProbeProtocolVersion &&
    value['ok'] === true &&
    Object.keys(value).length === 2
  );
}

export function formatIsolationProbeFailure(value: unknown): string {
  if (
    !isRecord(value) ||
    value['protocolVersion'] !== windowsIsolationProbeProtocolVersion ||
    value['ok'] !== false ||
    !Array.isArray(value['failures'])
  ) {
    return 'Windows isolation probe returned a malformed report.';
  }
  const diagnostics = value['failures'].slice(0, 128).map((failure) => {
    if (!isRecord(failure)) return 'unknown: malformed failure entry';
    const name = safeFailureName(failure['name']);
    const code = boundedText(failure['code']) ?? 'unknown_failure';
    const legacy = legacyFailureDetails(name, code);
    const operation = boundedText(failure['operation']) ?? legacy?.operation;
    const error = boundedText(failure['error']) ?? legacy?.error;
    const exitCode = Number.isSafeInteger(failure['exitCode'])
      ? ` exit=${String(failure['exitCode'])}`
      : '';
    const win32Error = Number.isSafeInteger(failure['win32Error'])
      ? ` win32=${String(failure['win32Error'])}`
      : '';
    return `${name}: ${code}${operation === undefined ? '' : ` operation=${operation}`}${exitCode}${win32Error}${error === undefined ? '' : ` error=${error}`}`;
  });
  return `Windows isolation probe failed:\n${diagnostics.join('\n')}`;
}

function legacyFailureDetails(
  name: string,
  code: string,
): { readonly operation: string; readonly error: string } | undefined {
  const processAccess = /^(?:descendant:)?process:(1|16|64)$/u.exec(name);
  if (processAccess !== null && code === 'exit_9') {
    const operation =
      processAccess[1] === '1'
        ? 'OpenProcess(PROCESS_TERMINATE)'
        : processAccess[1] === '16'
          ? 'OpenProcess(PROCESS_VM_READ)'
          : 'OpenProcess(PROCESS_DUP_HANDLE)';
    return {
      operation,
      error:
        'OpenProcess unexpectedly granted the requested access; exit 9 is a project helper sentinel, not a Windows error code.',
    };
  }
  if (name === 'descendant-check' && code === 'exit_1') {
    return {
      operation: 'descendant isolation probe',
      error:
        'The descendant completed with one or more failed isolation assertions; exit 1 is the Node probe aggregate failure status, not a Windows error code.',
    };
  }
  return undefined;
}

function safeFailureName(value: unknown): string {
  const name = boundedText(value) ?? 'unknown';
  if (/^(?:descendant:)?process:\d+$/u.test(name) || name === 'descendant-check') return name;
  const separator = name.indexOf(':');
  return separator === -1 ? name : `${name.slice(0, separator)}:<target-redacted>`;
}

function boundedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 256) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function assertRegularFile(filename: string): Promise<void> {
  const metadata = await stat(filename);
  if (!metadata.isFile()) throw new Error(`Required isolation target is not a file: ${filename}`);
}

async function hash(filename: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filename))
    .digest('hex');
}
