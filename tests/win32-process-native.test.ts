import { describe, expect, it } from 'vitest';

import {
  createSuspendedProcess,
  describeWin32LastError,
  inspectPersistedProcess,
  nativeProcessLayout,
  processId,
  processImagePath,
  processStartTime,
  currentProcessHandle,
  waitForProcessExit,
} from '../packages/platform-windows/src/win32-process-native.js';

describe.runIf(process.platform === 'win32')('Win32 process native ABI', () => {
  it('matches the Windows x64 STARTUPINFOW and PROCESS_INFORMATION layouts', () => {
    expect(process.arch).toBe('x64');
    expect(nativeProcessLayout).toEqual({
      pointerBytes: 8,
      startupInfoBytes: 104,
      processInformationBytes: 24,
    });
  });

  it('reports the immediate raw Win32 error and only sanitized launch shape', () => {
    const password = Buffer.from('deliberately-wrong-password\0', 'utf16le');
    const commandLine = Buffer.from('"C:\\Windows\\System32\\whoami.exe"\0', 'utf16le');
    const environment = Buffer.from('SystemRoot=C:\\Windows\0\0', 'utf16le');

    let message = '';
    try {
      createSuspendedProcess({
        executablePath: String.raw`C:\Windows\System32\whoami.exe`,
        commandLine,
        environment,
        workingDirectory: String.raw`C:\Windows\System32`,
        logon: { username: 'ACCNoSuchNativeUser', domain: '.', password },
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(
      /^CreateProcessWithLogonW failed with immediate GetLastError DWORD \d+ \(0x[0-9a-f]{8}\); sanitized launch configuration \{"alternateLogon":true,"accountForm":"local-name-plus-dot-domain","applicationPathCharacters":30,"commandLineCharacters":33,"environmentBytes":46,"environmentDoubleNullTerminated":true,"workingDirectoryCharacters":19,"logonFlags":0,"creationFlags":134218756,"startupInfoBytes":104,"processInformationBytes":24,"startupFlags":256,"standardHandlesConfigured":true\}\.$/u,
    );
    expect(message).not.toContain('deliberately-wrong-password');
    expect(message).not.toContain('ACCNoSuchNativeUser');
    expect(message).not.toContain('whoami.exe');
    expect(message).not.toContain('SystemRoot');
  });

  it('identifies an HRESULT-shaped GetLastError value without treating it as raw error 87', () => {
    expect(describeWin32LastError(0x8007_0057)).toBe(
      '2147942487 (0x80070057; HRESULT FACILITY_WIN32 code 87 / 0x0057)',
    );
    expect(describeWin32LastError(87)).toBe('87 (0x00000057)');
  });

  it('distinguishes the exact live process from a reused persisted identity', () => {
    const processHandle = currentProcessHandle();
    const current = {
      pid: processId(processHandle),
      startTime: processStartTime(processHandle),
      executablePath: processImagePath(processHandle),
    };
    expect(
      inspectPersistedProcess({
        ...current,
        runtimeNonce: 'runtime_native_test_1234',
      }),
    ).toEqual({ status: 'active' });
    expect(
      inspectPersistedProcess({
        ...current,
        startTime: '2000-01-01T00:00:00.000Z',
        runtimeNonce: 'runtime_native_test_1234',
      }),
    ).toEqual({ status: 'exited' });
  });

  it('performs one bounded native wait for process exit', () => {
    expect(waitForProcessExit(currentProcessHandle(), 0)).toBe(false);
    expect(() => waitForProcessExit(currentProcessHandle(), -1)).toThrow(/timeout/u);
  });
});
