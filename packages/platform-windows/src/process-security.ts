import type { ProcessIdentity } from '@agent-control-center/core';

import { currentProcessHandle, type NativeHandle } from './win32-process-native.js';
import {
  buildProtectedDacl,
  classifyWorkerPolicy,
  controllerProcessDenyMask,
  controllerProcessPolicyVersion,
  verifyInstalledDescriptor,
} from './process-security-policy.js';
import type { ProcessSecurityNative } from './process-security-types.js';
import { windowsProcessSecurityNative } from './win32-process-security-native.js';

export { controllerProcessDenyMask, controllerProcessPolicyVersion };

interface VerifiedPolicyState {
  readonly policyVersion: number;
  readonly workerSid: string;
  readonly descriptorFingerprint: string;
  readonly processIdentity: ProcessIdentity;
}

export interface WorkerProcessCensusResult {
  readonly status: 'stable_observation' | 'incomplete';
  readonly workerProcessCount: number;
  readonly ambiguousProcessCount: number;
  readonly atomic: false;
}

const issuedProtections = new WeakSet<ControllerProcessProtection>();
const testNativeOverrides: ProcessSecurityNative[] = [];

/** @internal Test-only native override; unavailable through the package root export. */
export function withProcessSecurityNativeForTest<T>(
  native: ProcessSecurityNative,
  run: () => T,
): T {
  if (process.env['NODE_ENV'] !== 'test') {
    throw new Error('Process security native overrides are test-only.');
  }
  testNativeOverrides.push(native);
  try {
    return run();
  } finally {
    testNativeOverrides.pop();
  }
}

export async function censusWorkerProcesses(
  accountSid: string,
): Promise<WorkerProcessCensusResult> {
  validateAccountConfiguration('ACCWorker', accountSid);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$workerSid = [Environment]::GetEnvironmentVariable('ACC_CENSUS_WORKER_SID')",
    "if ($workerSid -notmatch '^S-1-5-21-(?:\\d+-){3}\\d+$') { throw 'Worker SID environment value is invalid.' }",
    '$worker = 0',
    '$ambiguous = 0',
    'foreach ($process in @(Get-CimInstance Win32_Process -OperationTimeoutSec 5)) {',
    '  if ([uint32]$process.ProcessId -in @(0, 4)) { continue }',
    '  try {',
    '    $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 5',
    '    if ($owner.ReturnValue -ne 0 -or [string]::IsNullOrWhiteSpace([string]$owner.Sid)) { $ambiguous += 1; continue }',
    '    if ([string]$owner.Sid -eq $workerSid) { $worker += 1 }',
    '  } catch { $ambiguous += 1 }',
    '}',
    "[Console]::Out.Write((ConvertTo-Json -Compress @{ status = $(if ($ambiguous -eq 0) { 'stable_observation' } else { 'incomplete' }); workerProcessCount = $worker; ambiguousProcessCount = $ambiguous; atomic = $false }))",
  ].join('; ');
  const result = await promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 600_000,
      maxBuffer: 16 * 1024,
      env: { ...process.env, ACC_CENSUS_WORKER_SID: accountSid },
    },
  );
  const value = parseWorkerProcessCensus(result.stdout);
  return value;
}

/** @internal Exported only from this source module for deterministic parser tests. */
export function parseWorkerProcessCensus(stdout: string): WorkerProcessCensusResult {
  if (Buffer.byteLength(stdout, 'utf8') > 16 * 1024) {
    throw new Error('Worker process census returned an invalid result.');
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('Worker process census returned an invalid result.');
  }
  if (
    !isRecord(value) ||
    (value['status'] !== 'stable_observation' && value['status'] !== 'incomplete') ||
    !boundedCount(value['workerProcessCount']) ||
    !boundedCount(value['ambiguousProcessCount']) ||
    value['atomic'] !== false ||
    (value['status'] === 'stable_observation') !== (value['ambiguousProcessCount'] === 0)
  ) {
    throw new Error('Worker process census returned an invalid result.');
  }
  return {
    status: value['status'],
    workerProcessCount: value['workerProcessCount'],
    ambiguousProcessCount: value['ambiguousProcessCount'],
    atomic: false,
  };
}

export class ControllerProcessProtection {
  readonly #processHandle: NativeHandle;
  readonly #workerSid: Buffer;
  readonly #state: VerifiedPolicyState;
  readonly #native: ProcessSecurityNative;

  private constructor(
    processHandle: NativeHandle,
    workerSid: Buffer,
    state: VerifiedPolicyState,
    native: ProcessSecurityNative,
  ) {
    this.#processHandle = processHandle;
    this.#workerSid = workerSid;
    this.#state = state;
    this.#native = native;
    issuedProtections.add(this);
  }

  static installCurrentProcess(input: {
    readonly accountName: string;
    readonly accountSid: string;
  }): ControllerProcessProtection {
    return ControllerProcessProtection.installForHandle(
      currentProcessHandle(),
      `controller-${String(process.pid)}`,
      input,
    );
  }

  static installForHandle(
    processHandle: NativeHandle,
    runtimeNonce: string,
    input: { readonly accountName: string; readonly accountSid: string },
  ): ControllerProcessProtection {
    validateAccountConfiguration(input.accountName, input.accountSid);
    const native = testNativeOverrides.at(-1) ?? windowsProcessSecurityNative;
    const resolved = native.resolveLocalUser(input.accountName, input.accountSid);
    try {
      if (native.isExited(processHandle)) throw new Error('Controller process is not alive.');
      const identity = native.identity(processHandle, runtimeNonce);
      const original = native.inspect(processHandle, resolved.bytes);
      const policy = classifyWorkerPolicy(original, resolved.bytes);
      if (policy === 'absent') {
        const updatedDacl = buildProtectedDacl(original, resolved.bytes);
        native.installDacl(processHandle, updatedDacl);
      }
      const verified = native.inspect(processHandle, resolved.bytes);
      verifyInstalledDescriptor(original, verified, resolved.bytes, policy === 'exact');
      return new ControllerProcessProtection(
        processHandle,
        Buffer.from(resolved.bytes),
        {
          policyVersion: controllerProcessPolicyVersion,
          workerSid: resolved.canonical,
          descriptorFingerprint: verified.descriptorFingerprint,
          processIdentity: identity,
        },
        native,
      );
    } finally {
      resolved.bytes.fill(0);
    }
  }

  static assertIssued(value: unknown): asserts value is ControllerProcessProtection {
    if (!(value instanceof ControllerProcessProtection) || !issuedProtections.has(value)) {
      throw new Error('Alternate-identity launch requires issued controller process protection.');
    }
  }

  assertLaunchAuthority(input: {
    readonly accountName: string;
    readonly accountSid: string;
  }): void {
    if (this.#state.policyVersion !== controllerProcessPolicyVersion) {
      throw new Error('Controller process protection policy version is incompatible.');
    }
    validateAccountConfiguration(input.accountName, input.accountSid);
    const resolved = this.#native.resolveLocalUser(input.accountName, input.accountSid);
    try {
      if (resolved.canonical !== this.#state.workerSid || !resolved.bytes.equals(this.#workerSid)) {
        throw new Error('Controller process protection is bound to a different worker SID.');
      }
      if (this.#native.isExited(this.#processHandle)) {
        throw new Error('Controller process protection handle is stale.');
      }
      const identity = this.#native.identity(
        this.#processHandle,
        this.#state.processIdentity.runtimeNonce,
      );
      if (!sameProcessIdentity(identity, this.#state.processIdentity)) {
        throw new Error('Controller process protection identity changed.');
      }
      const descriptor = this.#native.inspect(this.#processHandle, resolved.bytes);
      if (
        classifyWorkerPolicy(descriptor, resolved.bytes) !== 'exact' ||
        descriptor.descriptorFingerprint !== this.#state.descriptorFingerprint
      ) {
        throw new Error('Controller process protection descriptor drifted.');
      }
    } finally {
      resolved.bytes.fill(0);
    }
  }
}

function validateAccountConfiguration(accountName: string, accountSid: string): void {
  if (accountName !== 'ACCWorker') throw new Error('Controller protection requires ACCWorker.');
  const match = /^S-1-5-21-\d+-\d+-\d+-(\d+)$/u.exec(accountSid);
  if (match === null || Number(match[1]) < 1000) {
    throw new Error('Controller protection worker SID is invalid.');
  }
}

function sameProcessIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.executablePath === right.executablePath &&
    left.runtimeNonce === right.runtimeNonce
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 100_000;
}
