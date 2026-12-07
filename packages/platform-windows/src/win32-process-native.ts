import type { ProcessIdentity } from '@agent-control-center/core';
import koffi from 'koffi';

import {
  describeWin32LastError,
  utf16Characters,
  hasUtf16DoubleNullTerminator,
  normalizedExecutable,
  processCreationError,
  type NativeHandle,
  type ProcessInformation,
  type FileTime,
  type JobResourceAccounting,
  type NativeProcessLayout,
  type PersistedProcessInspection,
} from './win32-process-values.js';
export { describeWin32LastError } from './win32-process-values.js';
export type {
  NativeHandle,
  ProcessInformation,
  JobResourceAccounting,
  NativeProcessLayout,
  PersistedProcessInspection,
} from './win32-process-values.js';

const kernel32 = koffi.load('kernel32.dll');
const psapi = koffi.load('psapi.dll');
const advapi32 = koffi.load('advapi32.dll');
const HANDLE = koffi.pointer('ACC_HANDLE', koffi.opaque());
const STARTUPINFOW = koffi.struct('ACC_STARTUPINFOW', {
  cb: 'uint32_t',
  lpReserved: 'void *',
  lpDesktop: 'void *',
  lpTitle: 'void *',
  dwX: 'uint32_t',
  dwY: 'uint32_t',
  dwXSize: 'uint32_t',
  dwYSize: 'uint32_t',
  dwXCountChars: 'uint32_t',
  dwYCountChars: 'uint32_t',
  dwFillAttribute: 'uint32_t',
  dwFlags: 'uint32_t',
  wShowWindow: 'uint16_t',
  cbReserved2: 'uint16_t',
  lpReserved2: 'void *',
  hStdInput: HANDLE,
  hStdOutput: HANDLE,
  hStdError: HANDLE,
});
const PROCESS_INFORMATION = koffi.struct('ACC_PROCESS_INFORMATION', {
  hProcess: HANDLE,
  hThread: HANDLE,
  dwProcessId: 'uint32_t',
  dwThreadId: 'uint32_t',
});
export const nativeProcessLayout: NativeProcessLayout = {
  pointerBytes: koffi.sizeof('void *'),
  startupInfoBytes: koffi.sizeof(STARTUPINFOW),
  processInformationBytes: koffi.sizeof(PROCESS_INFORMATION),
};
const IO_COUNTERS = koffi.struct('ACC_IO_COUNTERS', {
  ReadOperationCount: 'uint64_t',
  WriteOperationCount: 'uint64_t',
  OtherOperationCount: 'uint64_t',
  ReadTransferCount: 'uint64_t',
  WriteTransferCount: 'uint64_t',
  OtherTransferCount: 'uint64_t',
});
const JOBOBJECT_BASIC_LIMIT_INFORMATION = koffi.struct('ACC_JOB_BASIC_LIMITS', {
  PerProcessUserTimeLimit: 'int64_t',
  PerJobUserTimeLimit: 'int64_t',
  LimitFlags: 'uint32_t',
  MinimumWorkingSetSize: 'uintptr_t',
  MaximumWorkingSetSize: 'uintptr_t',
  ActiveProcessLimit: 'uint32_t',
  Affinity: 'uintptr_t',
  PriorityClass: 'uint32_t',
  SchedulingClass: 'uint32_t',
});
const JOBOBJECT_EXTENDED_LIMIT_INFORMATION = koffi.struct('ACC_JOB_EXTENDED_LIMITS', {
  BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
  IoInfo: IO_COUNTERS,
  ProcessMemoryLimit: 'uintptr_t',
  JobMemoryLimit: 'uintptr_t',
  PeakProcessMemoryUsed: 'uintptr_t',
  PeakJobMemoryUsed: 'uintptr_t',
});
const JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = koffi.struct('ACC_JOB_ACCOUNTING', {
  TotalUserTime: 'int64_t',
  TotalKernelTime: 'int64_t',
  ThisPeriodTotalUserTime: 'int64_t',
  ThisPeriodTotalKernelTime: 'int64_t',
  TotalPageFaultCount: 'uint32_t',
  TotalProcesses: 'uint32_t',
  ActiveProcesses: 'uint32_t',
  TotalTerminatedProcesses: 'uint32_t',
});
koffi.struct('ACC_FILETIME', {
  dwLowDateTime: 'uint32_t',
  dwHighDateTime: 'uint32_t',
});

const CreateJobObjectW = kernel32.func(
  'ACC_HANDLE __stdcall CreateJobObjectW(void *attributes, const char16_t *name)',
);
const SetInformationJobObject = kernel32.func(
  'int32_t __stdcall SetInformationJobObject(ACC_HANDLE job, int32_t infoClass, const ACC_JOB_EXTENDED_LIMITS *info, uint32_t length)',
);
const CreateProcessW = kernel32.func(
  'int32_t __stdcall CreateProcessW(const char16_t *applicationName, char16_t *commandLine, void *processAttributes, void *threadAttributes, int32_t inheritHandles, uint32_t creationFlags, void *environment, const char16_t *currentDirectory, const ACC_STARTUPINFOW *startupInfo, _Out_ ACC_PROCESS_INFORMATION *processInformation)',
);
const CreateProcessWithLogonW = advapi32.func(
  'int32_t __stdcall CreateProcessWithLogonW(const char16_t *username, const char16_t *domain, const char16_t *password, uint32_t logonFlags, const char16_t *applicationName, char16_t *commandLine, uint32_t creationFlags, void *environment, const char16_t *currentDirectory, const ACC_STARTUPINFOW *startupInfo, _Out_ ACC_PROCESS_INFORMATION *processInformation)',
);
const AssignProcessToJobObject = kernel32.func(
  'int32_t __stdcall AssignProcessToJobObject(ACC_HANDLE job, ACC_HANDLE process)',
);
const ResumeThread = kernel32.func('uint32_t __stdcall ResumeThread(ACC_HANDLE thread)');
const TerminateProcess = kernel32.func(
  'int32_t __stdcall TerminateProcess(ACC_HANDLE process, uint32_t exitCode)',
);
const TerminateJobObject = kernel32.func(
  'int32_t __stdcall TerminateJobObject(ACC_HANDLE job, uint32_t exitCode)',
);
const WaitForSingleObject = kernel32.func(
  'uint32_t __stdcall WaitForSingleObject(ACC_HANDLE handle, uint32_t milliseconds)',
);
const QueryInformationJobObject = kernel32.func(
  'int32_t __stdcall QueryInformationJobObject(ACC_HANDLE job, int32_t infoClass, _Out_ ACC_JOB_ACCOUNTING *info, uint32_t length, void *returnLength)',
);
const QueryInformationJobObjectBuffer = kernel32.func(
  'int32_t __stdcall QueryInformationJobObject(ACC_HANDLE job, int32_t infoClass, _Out_ void *info, uint32_t length, void *returnLength)',
);
const QueryFullProcessImageNameW = kernel32.func(
  'int32_t __stdcall QueryFullProcessImageNameW(ACC_HANDLE process, uint32_t flags, _Out_ char16_t *name, _Inout_ uint32_t *size)',
);
const GetProcessTimes = kernel32.func(
  'int32_t __stdcall GetProcessTimes(ACC_HANDLE process, _Out_ ACC_FILETIME *creation, _Out_ ACC_FILETIME *exit, _Out_ ACC_FILETIME *kernel, _Out_ ACC_FILETIME *user)',
);
const GetHandleInformation = kernel32.func(
  'int32_t __stdcall GetHandleInformation(ACC_HANDLE handle, _Out_ uint32_t *flags)',
);
const SetHandleInformation = kernel32.func(
  'int32_t __stdcall SetHandleInformation(ACC_HANDLE handle, uint32_t mask, uint32_t flags)',
);
const CreateFileW = kernel32.func(
  'ACC_HANDLE __stdcall CreateFileW(const char16_t *filename, uint32_t desiredAccess, uint32_t shareMode, void *securityAttributes, uint32_t creationDisposition, uint32_t flagsAndAttributes, ACC_HANDLE templateFile)',
);
const OpenProcess = kernel32.func(
  'ACC_HANDLE __stdcall OpenProcess(uint32_t access, int32_t inheritHandle, uint32_t processId)',
);
const PROCESS_MEMORY_COUNTERS_EX = koffi.struct('ACC_PROCESS_MEMORY_COUNTERS_EX', {
  cb: 'uint32_t',
  PageFaultCount: 'uint32_t',
  PeakWorkingSetSize: 'uintptr_t',
  WorkingSetSize: 'uintptr_t',
  QuotaPeakPagedPoolUsage: 'uintptr_t',
  QuotaPagedPoolUsage: 'uintptr_t',
  QuotaPeakNonPagedPoolUsage: 'uintptr_t',
  QuotaNonPagedPoolUsage: 'uintptr_t',
  PagefileUsage: 'uintptr_t',
  PeakPagefileUsage: 'uintptr_t',
  PrivateUsage: 'uintptr_t',
});
const GetProcessMemoryInfo = psapi.func(
  'int32_t __stdcall GetProcessMemoryInfo(ACC_HANDLE process, _Out_ ACC_PROCESS_MEMORY_COUNTERS_EX *counters, uint32_t size)',
);
const CloseHandle = kernel32.func('int32_t __stdcall CloseHandle(ACC_HANDLE handle)');
const GetLastError = kernel32.func('uint32_t __stdcall GetLastError(void)');
const GetCurrentProcess = kernel32.func('ACC_HANDLE __stdcall GetCurrentProcess(void)');
const GetProcessId = kernel32.func('uint32_t __stdcall GetProcessId(ACC_HANDLE process)');

export const nativeConstants = {
  createSuspended: 0x0000_0004,
  createUnicodeEnvironment: 0x0000_0400,
  createNoWindow: 0x0800_0000,
  startfUseStdHandles: 0x0000_0100,
  genericRead: 0x8000_0000,
  genericWrite: 0x4000_0000,
  fileShareRead: 0x0000_0001,
  fileShareWrite: 0x0000_0002,
  openExisting: 3,
  fileAttributeNormal: 0x0000_0080,
  jobObjectExtendedLimitInformation: 9,
  jobObjectBasicAccountingInformation: 1,
  jobObjectBasicProcessIdList: 3,
  jobObjectLimitKillOnJobClose: 0x0000_2000,
  waitObject0: 0x0000_0000,
  waitTimeout: 0x0000_0102,
  handleFlagInherit: 0x0000_0001,
  processQueryLimitedInformation: 0x0000_1000,
  processVmRead: 0x0000_0010,
  synchronize: 0x0010_0000,
} as const;

export function createKillOnCloseJob(): NativeHandle {
  const job = CreateJobObjectW(null, null) as NativeHandle | null;
  if (job === null) throw lastError('CreateJobObjectW');
  const limits = {
    BasicLimitInformation: { LimitFlags: nativeConstants.jobObjectLimitKillOnJobClose },
  };
  if (
    !SetInformationJobObject(
      job,
      nativeConstants.jobObjectExtendedLimitInformation,
      limits,
      koffi.sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION),
    )
  ) {
    const error = lastError('SetInformationJobObject');
    CloseHandle(job);
    throw error;
  }
  return job;
}

export function currentProcessHandle(): NativeHandle {
  return GetCurrentProcess() as NativeHandle;
}

export function processId(process: NativeHandle): number {
  const value = GetProcessId(process) as number;
  if (value === 0) throw lastError('GetProcessId');
  return value;
}

export function createSuspendedProcess(input: {
  executablePath: string;
  commandLine: Buffer;
  environment: Buffer;
  workingDirectory: string;
  logon?: {
    readonly username: string;
    readonly domain: string;
    readonly password: Buffer;
  };
}): ProcessInformation {
  const standardHandles: NativeHandle[] = [];
  let primaryError: unknown;
  let cleanupFailure: AggregateError | undefined;
  const createdResult: { value?: ProcessInformation } = {};
  try {
    const standardInput = openNullDevice(nativeConstants.genericRead);
    standardHandles.push(standardInput);
    const standardOutput = openNullDevice(nativeConstants.genericWrite);
    standardHandles.push(standardOutput);
    const standardError = openNullDevice(nativeConstants.genericWrite);
    standardHandles.push(standardError);
    setHandleInherited(standardInput, true);
    setHandleInherited(standardOutput, true);
    setHandleInherited(standardError, true);
    const startup = {
      cb: koffi.sizeof(STARTUPINFOW),
      lpReserved: null,
      lpDesktop: null,
      lpTitle: null,
      dwX: 0,
      dwY: 0,
      dwXSize: 0,
      dwYSize: 0,
      dwXCountChars: 0,
      dwYCountChars: 0,
      dwFillAttribute: 0,
      dwFlags: nativeConstants.startfUseStdHandles,
      wShowWindow: 0,
      cbReserved2: 0,
      lpReserved2: null,
      hStdInput: standardInput,
      hStdOutput: standardOutput,
      hStdError: standardError,
    };
    const processInformation = {
      hProcess: null,
      hThread: null,
      dwProcessId: 0,
      dwThreadId: 0,
    } as ProcessInformation;
    const creationFlags =
      nativeConstants.createSuspended |
      nativeConstants.createUnicodeEnvironment |
      nativeConstants.createNoWindow;
    const created =
      input.logon === undefined
        ? (CreateProcessW(
            input.executablePath,
            input.commandLine,
            null,
            null,
            1,
            creationFlags,
            input.environment,
            input.workingDirectory,
            startup,
            processInformation,
          ) as number)
        : (CreateProcessWithLogonW(
            input.logon.username,
            input.logon.domain,
            input.logon.password,
            0,
            input.executablePath,
            input.commandLine,
            creationFlags,
            input.environment,
            input.workingDirectory,
            startup,
            processInformation,
          ) as number);
    if (!created) {
      const errorCode = GetLastError() as number;
      throw processCreationError(
        input.logon === undefined ? 'CreateProcessW' : 'CreateProcessWithLogonW',
        errorCode,
        {
          alternateLogon: input.logon !== undefined,
          accountForm: input.logon === undefined ? 'current-token' : 'local-name-plus-dot-domain',
          applicationPathCharacters: input.executablePath.length,
          commandLineCharacters: utf16Characters(input.commandLine),
          environmentBytes: input.environment.length,
          environmentDoubleNullTerminated: hasUtf16DoubleNullTerminator(input.environment),
          workingDirectoryCharacters: input.workingDirectory.length,
          logonFlags: 0,
          creationFlags,
          startupInfoBytes: koffi.sizeof(STARTUPINFOW),
          processInformationBytes: koffi.sizeof(PROCESS_INFORMATION),
          startupFlags: startup.dwFlags,
          standardHandlesConfigured: true,
        },
      );
    }
    createdResult.value = processInformation;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const failures: Error[] = [];
    for (const handle of [...standardHandles].reverse()) {
      try {
        closeHandle(handle);
      } catch (error) {
        failures.push(new Error('standard_handle_close failed.', { cause: error }));
      }
    }
    if (failures.length > 0 && primaryError === undefined)
      cleanupFailure = new AggregateError(
        failures,
        'Process standard handles could not be fully released.',
      );
  }
  if (cleanupFailure !== undefined) throw cleanupFailure;
  return createdResult.value;
}

function openNullDevice(desiredAccess: number): NativeHandle {
  const handle = CreateFileW(
    'NUL',
    desiredAccess,
    nativeConstants.fileShareRead | nativeConstants.fileShareWrite,
    null,
    nativeConstants.openExisting,
    nativeConstants.fileAttributeNormal,
    null,
  ) as NativeHandle | null;
  if (handle === null || handle === -1n) throw lastError('CreateFileW');
  assertHandleNotInherited(handle);
  return handle;
}

function setHandleInherited(handle: NativeHandle, inherited: boolean): void {
  if (
    !SetHandleInformation(
      handle,
      nativeConstants.handleFlagInherit,
      inherited ? nativeConstants.handleFlagInherit : 0,
    )
  ) {
    throw lastError('SetHandleInformation');
  }
}

export function assignProcess(job: NativeHandle, process: NativeHandle): void {
  if (!AssignProcessToJobObject(job, process)) throw lastError('AssignProcessToJobObject');
}

export function resumeThread(thread: NativeHandle): void {
  if ((ResumeThread(thread) as number) === 0xffff_ffff) throw lastError('ResumeThread');
}

export function terminateProcess(process: NativeHandle): void {
  if (!TerminateProcess(process, 1)) throw lastError('TerminateProcess');
}

export function terminateJob(job: NativeHandle): void {
  if (!TerminateJobObject(job, 1)) throw lastError('TerminateJobObject');
}

export function processExited(process: NativeHandle): boolean {
  const result = WaitForSingleObject(process, 0) as number;
  if (result === nativeConstants.waitObject0) return true;
  if (result === nativeConstants.waitTimeout) return false;
  throw lastError('WaitForSingleObject');
}

export function waitForProcessExit(process: NativeHandle, timeoutMilliseconds: number): boolean {
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds < 0 ||
    timeoutMilliseconds > 300_000
  ) {
    throw new Error('Process wait timeout is invalid.');
  }
  const result = WaitForSingleObject(process, timeoutMilliseconds) as number;
  if (result === nativeConstants.waitObject0) return true;
  if (result === nativeConstants.waitTimeout) return false;
  throw lastError('WaitForSingleObject');
}

export function inspectPersistedProcess(identity: ProcessIdentity): PersistedProcessInspection {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0 || identity.pid > 0xffff_ffff) {
    return { status: 'unverifiable', reason: 'invalid_process_id' };
  }
  const process = OpenProcess(
    nativeConstants.processQueryLimitedInformation | nativeConstants.synchronize,
    0,
    identity.pid,
  ) as NativeHandle | null;
  if (process === null) {
    const errorCode = GetLastError() as number;
    return errorCode === 87
      ? { status: 'exited' }
      : { status: 'unverifiable', reason: `open_process_failed_${String(errorCode)}` };
  }
  try {
    if (processExited(process)) return { status: 'exited' };
    const observedStartTime = processStartTime(process);
    const observedExecutablePath = processImagePath(process);
    if (
      Math.abs(Date.parse(observedStartTime) - Date.parse(identity.startTime)) > 10 ||
      normalizedExecutable(observedExecutablePath) !== normalizedExecutable(identity.executablePath)
    ) {
      return { status: 'exited' };
    }
    return { status: 'active' };
  } catch (error) {
    const operation =
      error instanceof Error ? /^([A-Za-z0-9]+) failed/u.exec(error.message)?.[1] : undefined;
    return {
      status: 'unverifiable',
      reason:
        operation === undefined
          ? 'process_identity_query_failed'
          : `${operation.replace(/([a-z])([A-Z])/gu, '$1_$2').toLocaleLowerCase('en-US')}_failed`,
    };
  } finally {
    closeHandle(process);
  }
}

export function activeJobProcesses(job: NativeHandle): number {
  const info = {} as { ActiveProcesses: number };
  if (
    !QueryInformationJobObject(
      job,
      nativeConstants.jobObjectBasicAccountingInformation,
      info,
      koffi.sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION),
      null,
    )
  ) {
    throw lastError('QueryInformationJobObject');
  }
  return info.ActiveProcesses;
}

export function jobResourceAccounting(job: NativeHandle): JobResourceAccounting {
  const accounting = {} as {
    TotalUserTime: bigint;
    TotalKernelTime: bigint;
    ActiveProcesses: number;
  };
  if (
    !QueryInformationJobObject(
      job,
      nativeConstants.jobObjectBasicAccountingInformation,
      accounting,
      koffi.sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION),
      null,
    )
  ) {
    throw lastError('QueryInformationJobObject');
  }
  const processIds = jobProcessIds(job, accounting.ActiveProcesses);
  let memoryBytes = 0;
  let memorySamples = 0;
  for (const processId of processIds) {
    const process = OpenProcess(
      nativeConstants.processQueryLimitedInformation | nativeConstants.processVmRead,
      0,
      processId,
    ) as NativeHandle | null;
    if (process === null) continue;
    try {
      const counters = { cb: koffi.sizeof(PROCESS_MEMORY_COUNTERS_EX) } as {
        cb: number;
        WorkingSetSize: number | bigint;
      };
      if (GetProcessMemoryInfo(process, counters, counters.cb)) {
        const workingSet = Number(counters.WorkingSetSize);
        if (Number.isSafeInteger(workingSet) && workingSet >= 0) {
          memoryBytes += workingSet;
          memorySamples += 1;
        }
      }
    } finally {
      closeHandle(process);
    }
  }
  const cpuTicks =
    nativeInteger(accounting.TotalUserTime) + nativeInteger(accounting.TotalKernelTime);
  return {
    cpuTimeMs: Number(cpuTicks / 10_000n),
    processCount: processIds.length,
    ...(memorySamples === 0 ? {} : { memoryBytes }),
  };
}

function nativeInteger(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Win32 accounting returned an invalid integer.');
}

function jobProcessIds(job: NativeHandle, activeProcesses: number): number[] {
  if (!Number.isSafeInteger(activeProcesses) || activeProcesses < 0 || activeProcesses > 1024) {
    throw new Error('Owned process count exceeds the bounded metric limit.');
  }
  const pointerBytes = process.arch === 'x64' || process.arch === 'arm64' ? 8 : 4;
  const buffer = Buffer.alloc(8 + Math.max(1, activeProcesses) * pointerBytes);
  if (
    !QueryInformationJobObjectBuffer(
      job,
      nativeConstants.jobObjectBasicProcessIdList,
      buffer,
      buffer.length,
      null,
    )
  ) {
    throw lastError('QueryInformationJobObject');
  }
  const count = buffer.readUInt32LE(4);
  if (count > activeProcesses || count > 1024)
    throw new Error('Owned process list is inconsistent.');
  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const offset = 8 + index * pointerBytes;
    const value =
      pointerBytes === 8 ? Number(buffer.readBigUInt64LE(offset)) : buffer.readUInt32LE(offset);
    if (Number.isSafeInteger(value) && value > 0) result.push(value);
  }
  return result;
}

export function processImagePath(process: NativeHandle): string {
  const capacity = 32_768;
  const buffer = Buffer.alloc(capacity * 2);
  const size = [capacity];
  if (!QueryFullProcessImageNameW(process, 0, buffer, size)) {
    throw lastError('QueryFullProcessImageNameW');
  }
  return buffer.toString('utf16le', 0, (size[0] ?? 0) * 2);
}

export function processStartTime(process: NativeHandle): string {
  const creation = {} as FileTime;
  const exit = {} as FileTime;
  const kernel = {} as FileTime;
  const user = {} as FileTime;
  if (!GetProcessTimes(process, creation, exit, kernel, user)) throw lastError('GetProcessTimes');
  const ticks = (BigInt(creation.dwHighDateTime) << 32n) | BigInt(creation.dwLowDateTime);
  const unixMilliseconds = Number((ticks - 116_444_736_000_000_000n) / 10_000n);
  return new Date(unixMilliseconds).toISOString();
}

export function assertHandleNotInherited(handle: NativeHandle): void {
  const flags = [0];
  if (!GetHandleInformation(handle, flags)) throw lastError('GetHandleInformation');
  if (((flags[0] ?? 0) & nativeConstants.handleFlagInherit) !== 0) {
    throw new Error('A managed process handle is inheritable.');
  }
}

export function closeHandle(handle: NativeHandle): void {
  if (!CloseHandle(handle)) throw lastError('CloseHandle');
}

function lastError(operation: string): Error {
  const errorCode = GetLastError() as number;
  return new Error(`${operation} failed with Win32 error ${describeWin32LastError(errorCode)}.`);
}
