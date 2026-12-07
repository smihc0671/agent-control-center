import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import {
  controllerProcessDenyMask,
  ControllerProcessProtection,
  withProcessSecurityNativeForTest,
} from '../packages/platform-windows/src/process-security.js';
import { parseWorkerProcessCensus } from '../packages/platform-windows/src/process-security.js';
import type {
  AceSnapshot,
  DescriptorSnapshot,
  ProcessSecurityNative,
} from '../packages/platform-windows/src/process-security-types.js';

const execFileAsync = promisify(execFile);

describe.runIf(process.platform === 'win32')('Windows controller process security', () => {
  const accountSid = 'S-1-5-21-1-2-3-1001';
  const processHandle = 701n;
  const runtimeNonce = 'test_process_security_1234';

  it('uses the exact reviewed deny mask without generic or PROCESS_ALL_ACCESS bits', () => {
    expect(controllerProcessDenyMask).toBe(0x000c_0ffb);
    expect(controllerProcessDenyMask & 0x001f_ffff).toBe(0x000c_0ffb);
    expect(controllerProcessDenyMask & 0xf000_0000).toBe(0);
    expect(controllerProcessDenyMask & 0x0010_0000).toBe(0);
  });

  it('rejects account aliases and malformed or nonlocal-user SID shapes before native mutation', () => {
    expect(() =>
      ControllerProcessProtection.installForHandle(1n, 'test_nonce_123456789', {
        accountName: 'Administrators',
        accountSid: 'S-1-5-32-544',
      }),
    ).toThrow(/requires ACCWorker/u);
    expect(() =>
      ControllerProcessProtection.installForHandle(1n, 'test_nonce_123456789', {
        accountName: 'ACCWorker',
        accountSid: 'S-1-5-32-545',
      }),
    ).toThrow(/SID is invalid/u);
  });

  it('validates fail-closed exact-SID census results', () => {
    expect(
      parseWorkerProcessCensus(
        JSON.stringify({
          status: 'stable_observation',
          workerProcessCount: 0,
          ambiguousProcessCount: 0,
          atomic: false,
        }),
      ),
    ).toEqual({
      status: 'stable_observation',
      workerProcessCount: 0,
      ambiguousProcessCount: 0,
      atomic: false,
    });
    expect(
      parseWorkerProcessCensus(
        JSON.stringify({
          status: 'incomplete',
          workerProcessCount: 0,
          ambiguousProcessCount: 7,
          atomic: false,
        }),
      ),
    ).toEqual({
      status: 'incomplete',
      workerProcessCount: 0,
      ambiguousProcessCount: 7,
      atomic: false,
    });
    for (const malformed of [
      'not-json',
      JSON.stringify({
        status: 'stable_observation',
        workerProcessCount: 0,
        ambiguousProcessCount: 1,
        atomic: false,
      }),
      JSON.stringify({
        status: 'incomplete',
        workerProcessCount: -1,
        ambiguousProcessCount: 1,
        atomic: false,
      }),
      JSON.stringify({
        status: 'stable_observation',
        workerProcessCount: 0,
        ambiguousProcessCount: 0,
        atomic: true,
      }),
    ]) {
      expect(() => parseWorkerProcessCensus(malformed)).toThrow(/invalid result/u);
    }
  });

  it('installs one exact deny before allows while preserving unrelated ACE bytes and descriptor state', () => {
    const workerSid = fakeSid(1001);
    const explicitDeny = accessAce(0x01, 0, 0x10, fakeSid(1002));
    const explicitAllow = accessAce(0x00, 0, 0x20, fakeSid(1003));
    const inheritedAllow = accessAce(0x00, 0x10, 0x40, fakeSid(1004));
    const original = snapshot([explicitDeny, explicitAllow, inheritedAllow]);
    let current = original;
    let installed: Buffer | undefined;
    const native = fakeNative(
      workerSid,
      () => current,
      (dacl) => {
        installed = Buffer.from(dacl);
        current = snapshot([explicitDeny, parseAce(dacl, 1), explicitAllow, inheritedAllow]);
      },
    );

    const protection = withProcessSecurityNativeForTest(native, () =>
      ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
        accountName: 'ACCWorker',
        accountSid,
      }),
    );
    const expectedWorkerSid = fakeSid(1001);

    expect(installed).toBeDefined();
    expect(current.owner).toEqual(original.owner);
    expect(current.group).toEqual(original.group);
    expect(current.control).toBe(original.control);
    expect(current.aces.map((ace) => ace.bytes)).toEqual([
      explicitDeny.bytes,
      current.aces[1]?.bytes,
      explicitAllow.bytes,
      inheritedAllow.bytes,
    ]);
    expect(current.aces[1]).toMatchObject({ type: 1, flags: 0, mask: controllerProcessDenyMask });
    expect(current.aces[1]?.sid).toEqual(expectedWorkerSid);
    expect(() => {
      protection.assertLaunchAuthority({ accountName: 'ACCWorker', accountSid });
    }).not.toThrow();
  });

  it('keeps exact policy idempotent without a second DACL write', () => {
    const workerSid = fakeSid(1001);
    const exact = accessAce(0x01, 0, controllerProcessDenyMask, workerSid);
    const current = snapshot([exact, accessAce(0x00, 0, 0x20, fakeSid(1002))]);
    const native = fakeNative(workerSid, () => current);

    const protection = withProcessSecurityNativeForTest(native, () =>
      ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
        accountName: 'ACCWorker',
        accountSid,
      }),
    );

    expect(native.installDacl).not.toHaveBeenCalled();
    expect(() => {
      protection.assertLaunchAuthority({ accountName: 'ACCWorker', accountSid });
    }).not.toThrow();
  });

  it.each([
    ['partial worker deny', [accessAce(0x01, 0, 0x10, fakeSid(1001))]],
    ['worker allow', [accessAce(0x00, 0, controllerProcessDenyMask, fakeSid(1001))]],
    [
      'duplicate worker deny',
      [
        accessAce(0x01, 0, controllerProcessDenyMask, fakeSid(1001)),
        accessAce(0x01, 0, controllerProcessDenyMask, fakeSid(1001)),
      ],
    ],
  ])('rejects a conflicting %s before DACL installation', (_name, aces) => {
    const workerSid = fakeSid(1001);
    const native = fakeNative(workerSid, () => snapshot(aces));

    expect(() =>
      withProcessSecurityNativeForTest(native, () =>
        ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
          accountName: 'ACCWorker',
          accountSid,
        }),
      ),
    ).toThrow(/conflicting|duplicate/u);
    expect(native.installDacl).not.toHaveBeenCalled();
  });

  it('fails closed on native inspection failure and clears resolved SID memory', () => {
    const workerSid = fakeSid(1001);
    let resolvedBytes: Buffer | undefined;
    const native = fakeNative(
      workerSid,
      () => {
        throw new Error('GetSecurityInfo failed');
      },
      undefined,
      (bytes) => {
        resolvedBytes = bytes;
      },
    );

    expect(() =>
      withProcessSecurityNativeForTest(native, () =>
        ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
          accountName: 'ACCWorker',
          accountSid,
        }),
      ),
    ).toThrow(/GetSecurityInfo/u);
    expect(resolvedBytes?.equals(Buffer.alloc(workerSid.length))).toBe(true);
    expect(native.installDacl).not.toHaveBeenCalled();
  });

  it('rejects read-back owner, unrelated ACE, and missing-policy drift', () => {
    const cases: readonly [string, (installed: AceSnapshot) => DescriptorSnapshot][] = [
      ['owner changed', (installed) => snapshot([installed], { owner: fakeSid(2001) })],
      [
        'unrelated ACE changed',
        (installed) => snapshot([installed, accessAce(0x00, 0, 0x40, fakeSid(2002))]),
      ],
      ['policy missing', () => snapshot([])],
    ];
    for (const [name, readBack] of cases) {
      const workerSid = fakeSid(1001);
      const original = snapshot([]);
      let inspections = 0;
      let installed: AceSnapshot | undefined;
      const native = fakeNative(
        workerSid,
        () => {
          inspections += 1;
          if (inspections === 1) return original;
          if (installed === undefined) throw new Error('Test DACL was not installed.');
          return readBack(installed);
        },
        (dacl) => {
          installed = parseAce(dacl, 0);
        },
      );

      expect(
        () =>
          withProcessSecurityNativeForTest(native, () =>
            ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
              accountName: 'ACCWorker',
              accountSid,
            }),
          ),
        name,
      ).toThrow(/changed|verification failed/u);
    }
  });

  it('does not issue a protection capability when DACL installation fails', () => {
    const workerSid = fakeSid(1001);
    const native = fakeNative(
      workerSid,
      () => snapshot([]),
      () => {
        throw new Error('SetSecurityInfo failed');
      },
    );

    expect(() =>
      withProcessSecurityNativeForTest(native, () =>
        ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
          accountName: 'ACCWorker',
          accountSid,
        }),
      ),
    ).toThrow(/SetSecurityInfo/u);
  });

  it('rejects stale handle, process identity, SID, and descriptor drift at launch revalidation', () => {
    for (const drift of ['exited', 'identity', 'sid', 'descriptor'] as const) {
      const workerSid = fakeSid(1001);
      const exact = accessAce(0x01, 0, controllerProcessDenyMask, workerSid);
      let current = snapshot([exact]);
      const native = fakeNative(workerSid, () => current);
      const protection = withProcessSecurityNativeForTest(native, () =>
        ControllerProcessProtection.installForHandle(processHandle, runtimeNonce, {
          accountName: 'ACCWorker',
          accountSid,
        }),
      );
      if (drift === 'exited') native.isExited.mockReturnValue(true);
      if (drift === 'identity') {
        native.identity.mockReturnValue({
          ...processIdentity(runtimeNonce),
          startTime: '2026-09-26T00:00:01.000Z',
        });
      }
      if (drift === 'sid') {
        native.resolveLocalUser.mockReturnValue({
          bytes: Buffer.from(fakeSid(1002)),
          canonical: accountSid,
        });
      }
      if (drift === 'descriptor') {
        current = snapshot([exact], { control: 0x1004 });
      }

      expect(() => {
        protection.assertLaunchAuthority({ accountName: 'ACCWorker', accountSid });
      }, drift).toThrow(/stale|identity changed|different worker SID|descriptor drifted/u);
    }
  });
});

describe.runIf(
  process.platform === 'win32' && process.env['ACC_PROCESS_SECURITY_NATIVE_TEST'] === 'true',
)('disposable native Windows controller process security', () => {
  it('protects only a newly created disposable target and preserves owner termination authority', async () => {
    const sid = await workerSid();
    const fixture = path.resolve('tests', 'fixtures', 'protected-controller-target.mjs');
    const launcher = pathToFileURL(
      path.resolve('packages', 'platform-windows', 'dist', 'job-object-process.js'),
    ).href;
    const marker = `acc-process-security-target-${randomUUID()}`;
    const phaseFilename = path.join(os.tmpdir(), `${marker}.phase`);
    const source = [
      `import { WindowsJobProcess } from ${JSON.stringify(launcher)};`,
      "import { appendFileSync } from 'node:fs';",
      `const phaseFile=${JSON.stringify(phaseFilename)};`,
      "const mark=(phase)=>appendFileSync(phaseFile,`${new Date().toISOString()} ${phase}\\n`,{encoding:'utf8',flush:true});",
      'let target;',
      'try {',
      "mark('before launchProtectedController');",
      `target=WindowsJobProcess.launchProtectedController({executablePath:process.execPath,arguments:[${JSON.stringify(fixture)},'60000',${JSON.stringify(marker)}],workingDirectory:process.cwd(),environment:{SystemRoot:process.env.SystemRoot??'C:\\Windows'},runtimeNonce:'disposable_process_security_1234',workerIdentity:{accountName:'ACCWorker',accountSid:${JSON.stringify(sid)}}});`,
      'mark(`after launchProtectedController pid=${String(target.process.identity.pid)} created=${target.process.identity.startTime}`);',
      "if(!target.process.isRunning())throw new Error('target not alive');",
      "mark('target verified alive');",
      '} finally {',
      'if(target!==undefined){',
      "mark('before retained Job cleanup');",
      "if(!await target.process.terminate(5000))throw new Error('target cleanup failed');",
      'target.process.releaseAfterExit();',
      "mark('after retained Job cleanup');",
      '}',
      '}',
    ].join('\n');
    const filename = path.join(os.tmpdir(), `${marker}.mjs`);
    const expectedCommandLine = windowsCommandLine(process.execPath, [fixture, '60000', marker]);
    const startedAt = new Date();
    let harnessPid: number | undefined;
    let cleanupError: Error | undefined;
    try {
      await writeFile(filename, source);
      const result = await runDisposableHarness(filename);
      harnessPid = result.pid;
      const phases = await readFile(phaseFilename, 'utf8').catch(() => '<phase file missing>');
      expect(result, `durable phases:\n${phases}`).toMatchObject({
        code: 0,
        signal: null,
        timedOut: false,
      });
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    } finally {
      try {
        if (harnessPid !== undefined) {
          await cleanupCrashedDisposableTarget({
            expectedCommandLine,
            expectedExecutable: process.execPath,
            harnessPid,
            startedAt,
          });
        }
      } catch (error) {
        cleanupError =
          error instanceof Error ? error : new Error('Disposable target cleanup failed.');
      }
      await Promise.all([rm(filename, { force: true }), rm(phaseFilename, { force: true })]);
    }
    if (cleanupError !== undefined) throw cleanupError;
  });
});

function fakeNative(
  workerSid: Buffer,
  inspect: () => DescriptorSnapshot,
  install?: (dacl: Buffer) => void,
  resolved?: (bytes: Buffer) => void,
) {
  const canonicalSid = Buffer.from(workerSid);
  return {
    resolveLocalUser: vi.fn(() => {
      const bytes = Buffer.from(canonicalSid);
      resolved?.(bytes);
      return { bytes, canonical: 'S-1-5-21-1-2-3-1001' };
    }),
    inspect: vi.fn(inspect),
    installDacl: vi.fn((_handle: bigint, dacl: Buffer) => install?.(dacl)),
    isExited: vi.fn(() => false),
    identity: vi.fn((_handle: bigint, runtimeNonce: string) => processIdentity(runtimeNonce)),
  } satisfies ProcessSecurityNative;
}

function processIdentity(runtimeNonce: string) {
  return {
    pid: 7001,
    startTime: '2026-09-26T00:00:00.000Z',
    executablePath: String.raw`C:\Program Files\nodejs\node.exe`,
    runtimeNonce,
  };
}

function fakeSid(rid: number): Buffer {
  const sid = Buffer.alloc(16);
  sid.writeUInt8(1, 0);
  sid.writeUInt8(2, 1);
  sid.writeUInt8(5, 7);
  sid.writeUInt32LE(21, 8);
  sid.writeUInt32LE(rid, 12);
  return sid;
}

function accessAce(type: number, flags: number, mask: number, sid: Buffer): AceSnapshot {
  const bytes = Buffer.alloc(8 + sid.length);
  bytes.writeUInt8(type, 0);
  bytes.writeUInt8(flags, 1);
  bytes.writeUInt16LE(bytes.length, 2);
  bytes.writeUInt32LE(mask, 4);
  sid.copy(bytes, 8);
  return { bytes, type, flags, mask, sid: Buffer.from(sid) };
}

function parseAce(acl: Buffer, index: number): AceSnapshot {
  let offset = 8;
  for (let current = 0; current < index; current += 1) {
    offset += acl.readUInt16LE(offset + 2);
  }
  const size = acl.readUInt16LE(offset + 2);
  const bytes = Buffer.from(acl.subarray(offset, offset + size));
  return {
    bytes,
    type: bytes.readUInt8(0),
    flags: bytes.readUInt8(1),
    mask: bytes.readUInt32LE(4),
    sid: Buffer.from(bytes.subarray(8)),
  };
}

function snapshot(
  aces: readonly AceSnapshot[],
  overrides: Partial<DescriptorSnapshot> = {},
): DescriptorSnapshot {
  const owner = overrides.owner ?? fakeSid(500);
  const group = overrides.group ?? fakeSid(513);
  const control = overrides.control ?? 0x0004;
  const revision = overrides.revision ?? 1;
  const aclRevision = overrides.aclRevision ?? 2;
  return {
    owner,
    group,
    control,
    revision,
    aclRevision,
    aces,
    descriptorFingerprint:
      overrides.descriptorFingerprint ??
      fingerprint(owner, group, control, revision, aclRevision, aces),
  };
}

function fingerprint(
  owner: Buffer,
  group: Buffer,
  control: number,
  revision: number,
  aclRevision: number,
  aces: readonly AceSnapshot[],
): string {
  const hash = createHash('sha256');
  hash.update(owner);
  hash.update(group);
  const metadata = Buffer.alloc(12);
  metadata.writeUInt32LE(control, 0);
  metadata.writeUInt32LE(revision, 4);
  metadata.writeUInt32LE(aclRevision, 8);
  hash.update(metadata);
  for (const ace of aces) hash.update(ace.bytes);
  return hash.digest('hex');
}

interface HarnessResult {
  readonly pid: number;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

async function runDisposableHarness(filename: string): Promise<HarnessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [filename], {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid === undefined) {
      reject(new Error('Disposable native harness returned no PID.'));
      return;
    }
    const pid = child.pid;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 20_000);
    timeout.unref();
    const capture = (chunks: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > 16 * 1024) child.kill();
      else chunks.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      capture(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      capture(stderr, chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolve({
        pid,
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
      });
    });
  });
}

async function cleanupCrashedDisposableTarget(input: {
  readonly expectedCommandLine: string;
  readonly expectedExecutable: string;
  readonly harnessPid: number;
  readonly startedAt: Date;
}): Promise<void> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$expectedExecutable = $env:ACC_DISPOSABLE_TARGET_EXECUTABLE',
    '$expectedCommandLine = $env:ACC_DISPOSABLE_TARGET_COMMAND_LINE',
    '$expectedParent = [uint32]$env:ACC_DISPOSABLE_HARNESS_PID',
    '$startedAt = [DateTimeOffset]::Parse($env:ACC_DISPOSABLE_STARTED_AT).UtcDateTime',
    '$matches = @(Get-CimInstance Win32_Process | Where-Object { [uint32]$_.ParentProcessId -eq $expectedParent -and $_.CommandLine -ceq $expectedCommandLine })',
    "if ($matches.Count -gt 1) { throw 'Multiple disposable targets matched the unique command line.' }",
    'if ($matches.Count -eq 1) {',
    '  $candidate = $matches[0]',
    '  $created = $candidate.CreationDate.ToUniversalTime()',
    "  if ([string]::IsNullOrWhiteSpace([string]$candidate.ExecutablePath) -or -not [string]::Equals([IO.Path]::GetFullPath([string]$candidate.ExecutablePath), [IO.Path]::GetFullPath($expectedExecutable), [StringComparison]::OrdinalIgnoreCase)) { throw 'Disposable target executable identity mismatched.' }",
    "  if ($created -lt $startedAt.AddSeconds(-2) -or $created -gt [DateTime]::UtcNow.AddSeconds(1)) { throw 'Disposable target creation identity is outside the harness lifetime.' }",
    '  $process = Get-Process -Id ([uint32]$candidate.ProcessId) -ErrorAction Stop',
    "  if ([Math]::Abs(($process.StartTime.ToUniversalTime() - $created).TotalMilliseconds) -ge 1) { throw 'Disposable target process creation identity mismatched.' }",
    '  $verified = Get-CimInstance Win32_Process -Filter ("ProcessId = " + [string]$candidate.ProcessId) -ErrorAction Stop',
    "  if ($verified.CommandLine -cne $expectedCommandLine -or $verified.CreationDate.ToUniversalTime().Ticks -ne $created.Ticks) { throw 'Disposable target identity changed before cleanup.' }",
    '  $process.Kill()',
    "  if (-not $process.WaitForExit(10000)) { throw 'Disposable target did not exit after exact-identity cleanup.' }",
    '  $remaining = Get-CimInstance Win32_Process -Filter ("ProcessId = " + [string]$candidate.ProcessId) -ErrorAction SilentlyContinue',
    "  if ($null -ne $remaining -and $remaining.CreationDate.ToUniversalTime().Ticks -eq $created.Ticks) { throw 'Disposable target remained after cleanup.' }",
    '}',
  ].join('; ');
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ACC_DISPOSABLE_TARGET_EXECUTABLE: input.expectedExecutable,
      ACC_DISPOSABLE_TARGET_COMMAND_LINE: input.expectedCommandLine,
      ACC_DISPOSABLE_HARNESS_PID: String(input.harnessPid),
      ACC_DISPOSABLE_STARTED_AT: input.startedAt.toISOString(),
    },
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 16 * 1024,
  });
}

function windowsCommandLine(executable: string, arguments_: readonly string[]): string {
  return [executable, ...arguments_].map(quoteWindowsArgument).join(' ');
}

function quoteWindowsArgument(argument: string): string {
  if (argument.length > 0 && !/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') backslashes += 1;
    else if (character === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      quoted += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

async function workerSid(): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "(Get-LocalUser -Name 'ACCWorker' -ErrorAction Stop).SID.Value",
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 },
  );
  return stdout.trim();
}
