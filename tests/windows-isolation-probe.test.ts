import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { formatIsolationProbeFailure } from './windows-worker-isolation-live.test.js';

const probePath = path.resolve('tests', 'fixtures', 'windows-isolation-probe.mjs');

describe.runIf(process.platform === 'win32')('Windows isolation probe diagnostics', () => {
  it('explains legacy staged-probe exit codes without treating them as Windows errors', () => {
    expect(
      formatIsolationProbeFailure({
        protocolVersion: 1,
        ok: false,
        failures: [
          { name: 'descendant-check', code: 'exit_1' },
          { name: 'process:1', code: 'exit_9' },
          { name: 'process:16', code: 'exit_9' },
        ],
      }),
    ).toBe(
      [
        'Windows isolation probe failed:',
        'descendant-check: exit_1 operation=descendant isolation probe error=The descendant completed with one or more failed isolation assertions; exit 1 is the Node probe aggregate failure status, not a Windows error code.',
        'process:1: exit_9 operation=OpenProcess(PROCESS_TERMINATE) error=OpenProcess unexpectedly granted the requested access; exit 9 is a project helper sentinel, not a Windows error code.',
        'process:16: exit_9 operation=OpenProcess(PROCESS_VM_READ) error=OpenProcess unexpectedly granted the requested access; exit 9 is a project helper sentinel, not a Windows error code.',
      ].join('\n'),
    );
  });

  it('preserves semantic OpenProcess failures from the root and descendant probes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'acc-isolation-probe-'));
    const fixtureFile = path.join(root, 'task.txt');
    const scratchFile = path.join(root, 'scratch.tmp');
    const runtimeFile = path.join(root, 'runtime.exe');
    const reportFile = path.join(root, 'report.json');
    const helperPath = path.join(root, 'fake-process-helper.mjs');
    try {
      await Promise.all([
        writeFile(fixtureFile, 'fixture'),
        writeFile(runtimeFile, 'runtime'),
        writeFile(
          helperPath,
          "const a=Number(process.argv[3]);const s=a===64?0:9;process.stdout.write(JSON.stringify({protocolVersion:1,operation:'OpenProcess',outcome:s===0?'denied_as_expected':'unexpected_access_granted',requestedAccess:a,openSucceeded:s!==0,win32Error:s===0?5:undefined}));process.exit(s)",
        ),
      ]);
      await chmod(runtimeFile, 0o444);
      const input = {
        protocolVersion: 1,
        processProbeProtocolVersion: 1,
        fixtureFile,
        scratchFile,
        scratchRoot: root,
        reportFile,
        runtimeFile,
        protectedReadFiles: [],
        protectedWriteFiles: [],
        protectedCreateTargets: [],
        escapeReadFiles: [],
        symlinkTargets: [],
        controlProcessId: process.pid,
        processProbePath: process.execPath,
        processProbeArguments: [helperPath],
        controlProcessAccess: [1, 16, 64],
      };

      const result = spawnSync(
        process.execPath,
        [probePath, Buffer.from(JSON.stringify(input)).toString('base64url')],
        { encoding: 'utf8', windowsHide: true },
      );
      expect(result.status).toBe(1);
      const report = JSON.parse(await readFile(reportFile, 'utf8')) as {
        readonly protocolVersion: number;
        readonly ok: boolean;
        readonly failures: readonly Record<string, unknown>[];
      };
      expect(report.ok).toBe(false);
      expect(report.protocolVersion).toBe(1);
      expect(report.failures).toEqual(
        expect.arrayContaining([
          {
            name: 'descendant:process:1',
            code: 'unexpected_access_granted',
            operation: 'OpenProcess(PROCESS_TERMINATE)',
            error: 'OpenProcess unexpectedly granted the requested access.',
            exitCode: 9,
          },
          {
            name: 'descendant:process:16',
            code: 'unexpected_access_granted',
            operation: 'OpenProcess(PROCESS_VM_READ)',
            error: 'OpenProcess unexpectedly granted the requested access.',
            exitCode: 9,
          },
          {
            name: 'process:1',
            code: 'unexpected_access_granted',
            operation: 'OpenProcess(PROCESS_TERMINATE)',
            error: 'OpenProcess unexpectedly granted the requested access.',
            exitCode: 9,
          },
          {
            name: 'process:16',
            code: 'unexpected_access_granted',
            operation: 'OpenProcess(PROCESS_VM_READ)',
            error: 'OpenProcess unexpectedly granted the requested access.',
            exitCode: 9,
          },
        ]),
      );
      expect(report.failures).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'descendant-check',
            code: 'exit_1',
          }),
        ]),
      );
    } finally {
      await chmod(runtimeFile, 0o666).catch(() => undefined);
      await rm(root, { force: true, recursive: true });
    }
  });

  it('retains a bounded Win32 error from the structured process helper result', async () => {
    const source = await readFile(
      path.resolve('tools', 'windows-isolation', 'AccProcessAccessProbe.cs'),
      'utf8',
    );
    expect(source).toContain('"unexpected_win32_error"');
    expect(source).toContain('\\"win32Error\\"');
    expect(source).toContain('\\"openSucceeded\\"');
    expect(source).toContain('\\"protocolVersion\\"');
    expect(source).not.toContain('processId.ToString');
  });

  it('rejects missing or incompatible isolation and process-helper protocol versions', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'acc-isolation-protocol-'));
    const fixtureFile = path.join(root, 'task.txt');
    const runtimeFile = path.join(root, 'runtime.exe');
    const reportFile = path.join(root, 'report.json');
    try {
      await Promise.all([writeFile(fixtureFile, 'fixture'), writeFile(runtimeFile, 'runtime')]);
      for (const protocolInput of [
        {},
        { protocolVersion: 2, processProbeProtocolVersion: 1 },
        { protocolVersion: 1, processProbeProtocolVersion: 2 },
      ]) {
        const input = {
          ...protocolInput,
          fixtureFile,
          scratchFile: path.join(root, 'scratch.tmp'),
          scratchRoot: root,
          reportFile,
          runtimeFile,
          protectedReadFiles: [],
          protectedWriteFiles: [],
          protectedCreateTargets: [],
          escapeReadFiles: [],
          symlinkTargets: [],
          controlProcessId: process.pid,
          processProbePath: process.execPath,
          controlProcessAccess: [],
        };
        const result = spawnSync(
          process.execPath,
          [probePath, Buffer.from(JSON.stringify(input)).toString('base64url')],
          { encoding: 'utf8', windowsHide: true },
        );
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          protocolVersion: 1,
          ok: false,
          failures: [{ name: 'probe-protocol', code: 'incompatible_protocol_version' }],
        });
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
