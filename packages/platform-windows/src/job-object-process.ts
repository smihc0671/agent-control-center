import path from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import type { ProcessIdentity } from '@agent-control-center/core';

import {
  activeJobProcesses,
  assertHandleNotInherited,
  assignProcess,
  closeHandle,
  createKillOnCloseJob,
  createSuspendedProcess,
  type NativeHandle,
  processExited,
  processImagePath,
  processStartTime,
  jobResourceAccounting,
  resumeThread,
  terminateJob,
  terminateProcess,
  waitForProcessExit,
} from './win32-process-native.js';
import { unprotectWorkerPassword } from './win32-credential-native.js';
import { ControllerProcessProtection } from './process-security.js';
import { verifyRestrictedProcessToken } from './win32-token-native.js';

const maximumCommandLineCharacters = 32_767;
const maximumLogonCommandLineCharacters = 1_024;
const cleanupTimeoutMilliseconds = 5_000;

export interface WindowsProcessLaunch {
  readonly executablePath: string;
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly runtimeNonce: string;
  readonly alternateIdentity?: WindowsAlternateIdentity;
  readonly controllerProtection?: ControllerProcessProtection;
}

export interface WindowsAlternateIdentity {
  readonly accountName: string;
  readonly accountSid: string;
  readonly credentialFilePath: string;
}

export interface OwnedProcessResourceSample {
  readonly sampledAt: number;
  readonly cpuPercent?: number;
  readonly memoryBytes?: number;
  readonly processCount: number;
}

export interface ProtectedControllerTarget {
  readonly process: WindowsJobProcess;
  readonly protection: ControllerProcessProtection;
}

export class WindowsJobProcess {
  readonly identity: ProcessIdentity;
  #jobHandle: NativeHandle | undefined;
  #processHandle: NativeHandle | undefined;
  #previousResource?: { readonly sampledAt: number; readonly cpuTimeMs: number };

  private constructor(
    identity: ProcessIdentity,
    jobHandle: NativeHandle,
    processHandle: NativeHandle,
  ) {
    this.identity = identity;
    this.#jobHandle = jobHandle;
    this.#processHandle = processHandle;
  }

  static launch(input: WindowsProcessLaunch): WindowsJobProcess {
    assertWindows();
    validateLaunch(input);
    if (input.alternateIdentity !== undefined) {
      ControllerProcessProtection.assertIssued(input.controllerProtection);
      input.controllerProtection.assertLaunchAuthority(input.alternateIdentity);
    } else if (input.controllerProtection !== undefined) {
      throw new Error('Controller process protection is valid only for alternate-identity launch.');
    }
    const commandLine = encodeUtf16(
      `${quoteArgument(input.executablePath)}${input.arguments
        .map((argument) => ` ${quoteArgument(argument)}`)
        .join('')}`,
    );
    const environment = encodeEnvironment(input.environment);
    let jobHandle: NativeHandle | undefined;
    let processHandle: NativeHandle | undefined;
    let threadHandle: NativeHandle | undefined;
    let processCreated = false;

    try {
      jobHandle = createKillOnCloseJob();
      assertHandleNotInherited(jobHandle);
      const password =
        input.alternateIdentity === undefined
          ? undefined
          : readProtectedPassword(input.alternateIdentity.credentialFilePath);
      let process: ReturnType<typeof createSuspendedProcess>;
      try {
        process = createSuspendedProcess({
          executablePath: input.executablePath,
          commandLine,
          environment,
          workingDirectory: input.workingDirectory,
          ...(password === undefined
            ? {}
            : {
                logon: {
                  username: input.alternateIdentity?.accountName ?? '',
                  domain: '.',
                  password,
                },
              }),
        });
      } finally {
        password?.fill(0);
      }
      if (process.hProcess === null || process.hThread === null || process.dwProcessId <= 0) {
        throw new Error('CreateProcessW returned incomplete process information.');
      }
      processCreated = true;
      processHandle = process.hProcess;
      threadHandle = process.hThread;
      assertHandleNotInherited(processHandle);
      assertHandleNotInherited(threadHandle);

      if (input.alternateIdentity !== undefined) {
        verifyRestrictedProcessToken(processHandle, input.alternateIdentity.accountSid);
      }

      const executablePath = processImagePath(processHandle);
      if (!sameWindowsPath(executablePath, input.executablePath)) {
        throw new Error('Created process executable identity does not match the configured path.');
      }
      const startTime = processStartTime(processHandle);
      assignProcess(jobHandle, processHandle);
      resumeThread(threadHandle);
      closeHandle(threadHandle);
      threadHandle = undefined;

      return new WindowsJobProcess(
        {
          pid: process.dwProcessId,
          startTime,
          executablePath,
          runtimeNonce: input.runtimeNonce,
        },
        jobHandle,
        processHandle,
      );
    } catch (error) {
      if (processCreated && processHandle !== undefined) {
        try {
          terminateProcess(processHandle);
          waitForRootExitSynchronously(processHandle, cleanupTimeoutMilliseconds);
        } catch {
          // The original launch failure remains authoritative; closing the Job is the final cleanup.
        }
      }
      closeIgnoringFailure(threadHandle);
      closeIgnoringFailure(processHandle);
      closeIgnoringFailure(jobHandle);
      throw error;
    }
  }

  static launchProtectedController(input: {
    readonly executablePath: string;
    readonly arguments: readonly string[];
    readonly workingDirectory: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly runtimeNonce: string;
    readonly workerIdentity: Pick<WindowsAlternateIdentity, 'accountName' | 'accountSid'>;
  }): ProtectedControllerTarget {
    assertWindows();
    const launch: WindowsProcessLaunch = {
      executablePath: input.executablePath,
      arguments: input.arguments,
      workingDirectory: input.workingDirectory,
      environment: input.environment,
      runtimeNonce: input.runtimeNonce,
    };
    validateLaunch(launch);
    const commandLine = encodeUtf16(
      `${quoteArgument(input.executablePath)}${input.arguments
        .map((argument) => ` ${quoteArgument(argument)}`)
        .join('')}`,
    );
    const environment = encodeEnvironment(input.environment);
    let jobHandle: NativeHandle | undefined;
    let processHandle: NativeHandle | undefined;
    let threadHandle: NativeHandle | undefined;
    let processCreated = false;

    try {
      jobHandle = createKillOnCloseJob();
      assertHandleNotInherited(jobHandle);
      const created = createSuspendedProcess({
        executablePath: input.executablePath,
        commandLine,
        environment,
        workingDirectory: input.workingDirectory,
      });
      if (created.hProcess === null || created.hThread === null || created.dwProcessId <= 0) {
        throw new Error('CreateProcessW returned incomplete process information.');
      }
      processCreated = true;
      processHandle = created.hProcess;
      threadHandle = created.hThread;
      assertHandleNotInherited(processHandle);
      assertHandleNotInherited(threadHandle);
      const executablePath = processImagePath(processHandle);
      if (!sameWindowsPath(executablePath, input.executablePath)) {
        throw new Error('Created controller target executable identity does not match.');
      }
      const startTime = processStartTime(processHandle);
      // Establish kernel-owned crash cleanup before invoking the process-security FFI.
      assignProcess(jobHandle, processHandle);
      const protection = ControllerProcessProtection.installForHandle(
        processHandle,
        input.runtimeNonce,
        input.workerIdentity,
      );
      resumeThread(threadHandle);
      closeHandle(threadHandle);
      threadHandle = undefined;
      const managed = new WindowsJobProcess(
        {
          pid: created.dwProcessId,
          startTime,
          executablePath,
          runtimeNonce: input.runtimeNonce,
        },
        jobHandle,
        processHandle,
      );
      return { process: managed, protection };
    } catch (error) {
      if (processCreated && processHandle !== undefined) {
        try {
          terminateProcess(processHandle);
          waitForRootExitSynchronously(processHandle, cleanupTimeoutMilliseconds);
        } catch {
          // Closing the retained Job is the final cleanup after the authoritative failure.
        }
      }
      closeIgnoringFailure(threadHandle);
      closeIgnoringFailure(processHandle);
      closeIgnoringFailure(jobHandle);
      throw error;
    }
  }

  async waitForExit(timeoutMilliseconds: number, signal?: AbortSignal): Promise<boolean> {
    validateTimeout(timeoutMilliseconds);
    const deadline = Date.now() + timeoutMilliseconds;
    for (;;) {
      if (this.#observedTreeExit()) return true;
      if (signal?.aborted || Date.now() >= deadline) return false;
      await delay(Math.min(25, Math.max(1, deadline - Date.now())), undefined, { signal }).catch(
        () => undefined,
      );
    }
  }

  isRunning(): boolean {
    return !this.#observedTreeExit();
  }

  sampleResources(now: number = Date.now()): OwnedProcessResourceSample {
    if (this.#jobHandle === undefined) throw new Error('Owned process tree is unavailable.');
    const accounting = jobResourceAccounting(this.#jobHandle);
    const previous = this.#previousResource;
    this.#previousResource = { sampledAt: now, cpuTimeMs: accounting.cpuTimeMs };
    const elapsed = previous === undefined ? 0 : now - previous.sampledAt;
    const cpuTime = previous === undefined ? 0 : accounting.cpuTimeMs - previous.cpuTimeMs;
    const cpuPercent =
      elapsed <= 0 || cpuTime < 0
        ? undefined
        : Math.max(0, Math.min(100, (cpuTime / elapsed) * 100));
    return {
      sampledAt: now,
      ...(cpuPercent === undefined ? {} : { cpuPercent }),
      ...(accounting.memoryBytes === undefined ? {} : { memoryBytes: accounting.memoryBytes }),
      processCount: accounting.processCount,
    };
  }

  async terminate(timeoutMilliseconds: number, signal?: AbortSignal): Promise<boolean> {
    validateTimeout(timeoutMilliseconds);
    if (this.#jobHandle === undefined) return true;
    if (!this.#observedTreeExit()) terminateJob(this.#jobHandle);
    return this.waitForExit(timeoutMilliseconds, signal);
  }

  releaseAfterExit(): void {
    if (this.#jobHandle === undefined && this.#processHandle === undefined) return;
    if (!this.#observedTreeExit()) {
      throw new Error('Cannot release process ownership before the owned process tree exits.');
    }
    const failures: Error[] = [];
    if (this.#processHandle !== undefined) {
      try {
        closeHandle(this.#processHandle);
        this.#processHandle = undefined;
      } catch (error) {
        failures.push(cleanupError('process_handle_close', error));
      }
    }
    if (this.#jobHandle !== undefined) {
      try {
        closeHandle(this.#jobHandle);
        this.#jobHandle = undefined;
      } catch (error) {
        failures.push(cleanupError('job_handle_close', error));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Owned process handles could not be fully released.');
    }
  }

  #observedTreeExit(): boolean {
    if (this.#jobHandle === undefined || this.#processHandle === undefined) return true;
    return processExited(this.#processHandle) && activeJobProcesses(this.#jobHandle) === 0;
  }
}

function validateLaunch(input: WindowsProcessLaunch): void {
  validateLocalAbsolutePath(input.executablePath, 'Executable');
  validateLocalAbsolutePath(input.workingDirectory, 'Working directory');
  if (
    input.runtimeNonce.length < 16 ||
    input.runtimeNonce.length > 128 ||
    input.runtimeNonce.includes('\0')
  ) {
    throw new Error('Runtime nonce must contain between 16 and 128 safe characters.');
  }
  if (input.arguments.length > 256) throw new Error('Too many process arguments.');
  for (const argument of input.arguments) {
    if (argument.includes('\0'))
      throw new Error('Process arguments cannot contain NUL characters.');
  }
  const commandLength =
    quoteArgument(input.executablePath).length +
    input.arguments.reduce((length, argument) => length + quoteArgument(argument).length + 1, 0) +
    1;
  const commandLineLimit =
    input.alternateIdentity === undefined
      ? maximumCommandLineCharacters
      : maximumLogonCommandLineCharacters;
  if (commandLength > commandLineLimit) throw new Error('Process command line is too long.');
  if (input.alternateIdentity !== undefined) {
    if (
      !/^[A-Za-z0-9._-]{1,20}$/u.test(input.alternateIdentity.accountName) ||
      input.alternateIdentity.accountName.endsWith('.') ||
      /^\.+$/u.test(input.alternateIdentity.accountName)
    ) {
      throw new Error('Alternate account name is invalid.');
    }
    if (!/^S-1-(?:\d+-){1,14}\d+$/u.test(input.alternateIdentity.accountSid)) {
      throw new Error('Alternate account SID is invalid.');
    }
    validateLocalAbsolutePath(
      input.alternateIdentity.credentialFilePath,
      'Protected credential file',
    );
  }
}

function readProtectedPassword(filename: string): Buffer {
  const metadata = lstatSync(filename);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size < 16 ||
    metadata.size > 16_384
  ) {
    throw new Error('Protected worker credential is not a bounded regular file.');
  }
  if (!sameWindowsPath(realpathSync.native(filename), filename)) {
    throw new Error('Protected worker credential resolves through an alias or reparse point.');
  }
  const ciphertext = readFileSync(filename);
  try {
    return unprotectWorkerPassword(ciphertext);
  } finally {
    ciphertext.fill(0);
  }
}

function validateLocalAbsolutePath(value: string, label: string): void {
  if (
    value.includes('\0') ||
    !/^[A-Za-z]:[\\/]/u.test(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    throw new Error(`${label} must be an absolute local drive path.`);
  }
}

function encodeEnvironment(environment: Readonly<Record<string, string>>): Buffer {
  const seen = new Set<string>();
  const entries = Object.entries(environment)
    .map(([key, value]) => {
      if (key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) {
        throw new Error('Process environment contains an invalid entry.');
      }
      const folded = key.toUpperCase();
      if (seen.has(folded)) throw new Error('Process environment contains duplicate keys.');
      seen.add(folded);
      return { key, value };
    })
    .sort((left, right) => compareEnvironmentNames(left.key, right.key))
    .map(({ key, value }) => `${key}=${value}`);
  const block = `${entries.join('\0')}\0\0`;
  if (block.length > maximumCommandLineCharacters)
    throw new Error('Process environment is too large.');
  return Buffer.from(block, 'utf16le');
}

function compareEnvironmentNames(left: string, right: string): number {
  const foldedLeft = left.toUpperCase();
  const foldedRight = right.toUpperCase();
  if (foldedLeft < foldedRight) return -1;
  if (foldedLeft > foldedRight) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function encodeUtf16(value: string): Buffer {
  return Buffer.from(`${value}\0`, 'utf16le');
}

function quoteArgument(argument: string): string {
  if (argument.length > 0 && !/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
    } else if (character === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      quoted += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

function sameWindowsPath(left: string, right: string): boolean {
  return (
    path.win32.normalize(left).toLocaleLowerCase('en-US') ===
    path.win32.normalize(right).toLocaleLowerCase('en-US')
  );
}

function waitForRootExitSynchronously(
  processHandle: NativeHandle,
  timeoutMilliseconds: number,
): void {
  if (!waitForProcessExit(processHandle, timeoutMilliseconds)) {
    throw new Error('Timed out cleaning up a suspended process.');
  }
}

function cleanupError(operation: string, error: unknown): Error {
  return new Error(`${operation} failed.`, { cause: error });
}

function closeIgnoringFailure(handle: NativeHandle | undefined): void {
  if (handle === undefined) return;
  try {
    closeHandle(handle);
  } catch {
    // Cleanup is best-effort after the authoritative operation has already failed.
  }
}

function validateTimeout(timeoutMilliseconds: number): void {
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds < 0 ||
    timeoutMilliseconds > 300_000
  ) {
    throw new Error('Process timeout is invalid.');
  }
}

function assertWindows(): void {
  if (process.platform !== 'win32') throw new Error('Windows Job Objects require Windows.');
}
