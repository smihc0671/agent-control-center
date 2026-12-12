import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  const events: string[] = [];
  return {
    events,
    activeJobProcesses: vi.fn(() => 0),
    assertHandleNotInherited: vi.fn(() => undefined),
    assignProcess: vi.fn(() => events.push('assign')),
    closeHandle: vi.fn(() => undefined),
    createKillOnCloseJob: vi.fn(() => 100n),
    createSuspendedProcess: vi.fn((input: unknown) => {
      events.push('create');
      return {
        hProcess: 200n,
        hThread: 300n,
        dwProcessId: typeof input === 'object' ? 4321 : 0,
        dwThreadId: 4322,
      };
    }),
    jobResourceAccounting: vi.fn(() => ({ cpuTimeMs: 0, processCount: 0 })),
    processExited: vi.fn(() => true),
    processImagePath: vi.fn(() => process.execPath),
    processStartTime: vi.fn(() => '2026-09-23T00:00:00.000Z'),
    resumeThread: vi.fn(() => events.push('resume')),
    terminateJob: vi.fn(() => undefined),
    terminateProcess: vi.fn(() => events.push('terminate')),
    waitForProcessExit: vi.fn(() => true),
  };
});
const credential = vi.hoisted(() => ({
  unprotectWorkerPassword: vi.fn(() => Buffer.from('fake-password\0', 'utf16le')),
}));
const token = vi.hoisted(() => ({
  verifyRestrictedProcessToken: vi.fn(() => native.events.push('verify-token')),
}));
const protection = vi.hoisted(() => {
  class ControllerProcessProtection {
    static assertIssued(value: unknown) {
      if (!(value instanceof ControllerProcessProtection)) {
        throw new Error('Alternate-identity launch requires issued controller process protection.');
      }
    }
    assertLaunchAuthority = vi.fn(() => native.events.push('verify-controller'));
  }
  return { ControllerProcessProtection };
});

vi.mock('../packages/platform-windows/src/win32-process-native.js', () => native);
vi.mock('../packages/platform-windows/src/win32-credential-native.js', () => credential);
vi.mock('../packages/platform-windows/src/win32-token-native.js', () => token);
vi.mock('../packages/platform-windows/src/process-security.js', () => protection);

import { WindowsJobProcess } from '../packages/platform-windows/src/job-object-process.js';

let fixtureRoot: string | undefined;

beforeEach(() => {
  native.events.length = 0;
  vi.clearAllMocks();
});

afterEach(async () => {
  if (fixtureRoot !== undefined) await rm(fixtureRoot, { force: true, recursive: true });
  fixtureRoot = undefined;
});

describe.runIf(process.platform === 'win32')('alternate-token Windows Job launch', () => {
  it('decrypts in memory and verifies the exact token before Job assignment and resume', async () => {
    const input = await launchInput();

    const managed = WindowsJobProcess.launch(input);

    expect(native.events).toEqual([
      'verify-controller',
      'create',
      'verify-token',
      'assign',
      'resume',
    ]);
    expect(token.verifyRestrictedProcessToken).toHaveBeenCalledWith(
      200n,
      input.alternateIdentity?.accountSid,
    );
    const nativeInput = native.createSuspendedProcess.mock.calls[0]?.[0] as
      { logon?: { username: string; domain: string; password: Buffer } } | undefined;
    expect(nativeInput?.logon?.username).toBe('ACCWorker');
    expect(nativeInput?.logon?.domain).toBe('.');
    expect(nativeInput?.logon?.password).toEqual(
      Buffer.alloc(Buffer.byteLength('fake-password\0', 'utf16le')),
    );
    managed.releaseAfterExit();
  });

  it('terminates the still-suspended process and never assigns or resumes on token mismatch', async () => {
    const input = await launchInput();
    token.verifyRestrictedProcessToken.mockImplementationOnce(() => {
      native.events.push('verify-token');
      throw new Error('Worker token SID does not match the configured SID.');
    });

    expect(() => WindowsJobProcess.launch(input)).toThrow(/token SID/u);

    expect(native.events).toEqual(['verify-controller', 'create', 'verify-token', 'terminate']);
    expect(native.assignProcess).not.toHaveBeenCalled();
    expect(native.resumeThread).not.toHaveBeenCalled();
    expect(native.waitForProcessExit).toHaveBeenCalledOnce();
  });

  it('retains a handle whose close fails and permits a bounded retry', async () => {
    const input = await launchInput();
    const managed = WindowsJobProcess.launch(input);
    native.closeHandle.mockImplementationOnce(() => {
      throw new Error('controlled process close failure');
    });

    expect(() => {
      managed.releaseAfterExit();
    }).toThrow(/fully released/u);
    expect(native.closeHandle).toHaveBeenCalledWith(200n);
    expect(native.closeHandle).toHaveBeenCalledWith(100n);

    expect(() => {
      managed.releaseAfterExit();
    }).not.toThrow();
    const closedHandles = native.closeHandle.mock.calls.map((call) => (call as unknown[])[0]);
    expect(closedHandles.filter((handle) => handle === 200n)).toHaveLength(2);
    expect(closedHandles.filter((handle) => handle === 100n)).toHaveLength(1);
  });

  it('rejects malformed alternate identity configuration before reading a credential', async () => {
    const input = await launchInput();
    expect(() =>
      WindowsJobProcess.launch({
        ...input,
        alternateIdentity: { ...requiredAlternateIdentity(input), accountSid: 'not-a-sid' },
      }),
    ).toThrow(/SID is invalid/u);
    expect(credential.unprotectWorkerPassword).not.toHaveBeenCalled();
    expect(native.createSuspendedProcess).not.toHaveBeenCalled();
  });

  it('rejects alternate-token launch without an issued protection capability', async () => {
    const input = await launchInput();
    const unprotected = { ...input };
    delete unprotected.controllerProtection;

    expect(() => WindowsJobProcess.launch(unprotected)).toThrow(/issued controller process/u);
    expect(credential.unprotectWorkerPassword).not.toHaveBeenCalled();
    expect(native.createKillOnCloseJob).not.toHaveBeenCalled();
  });

  it('rejects an oversized local account name before reading a credential', async () => {
    const input = await launchInput();
    expect(() =>
      WindowsJobProcess.launch({
        ...input,
        alternateIdentity: {
          ...requiredAlternateIdentity(input),
          accountName: 'A'.repeat(21),
        },
      }),
    ).toThrow(/account name is invalid/u);
    expect(credential.unprotectWorkerPassword).not.toHaveBeenCalled();
    expect(native.createSuspendedProcess).not.toHaveBeenCalled();
  });

  it('rejects a CreateProcessWithLogonW command line over 1,024 characters', async () => {
    const input = await launchInput();

    expect(() => WindowsJobProcess.launch({ ...input, arguments: ['x'.repeat(1_024)] })).toThrow(
      /command line is too long/u,
    );

    expect(credential.unprotectWorkerPassword).not.toHaveBeenCalled();
    expect(native.createKillOnCloseJob).not.toHaveBeenCalled();
    expect(native.createSuspendedProcess).not.toHaveBeenCalled();
  });
});

async function launchInput() {
  // Hosted Windows TEMP can use an 8.3 alias. Supply an ordinary canonical
  // fixture path without relaxing the production credential alias refusal.
  fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'acc-worker-launch-')));
  const credentialFilePath = path.join(fixtureRoot, 'worker-credential.dpapi');
  await writeFile(credentialFilePath, Buffer.alloc(32, 7));
  return {
    executablePath: process.execPath,
    arguments: ['--version'],
    workingDirectory: fixtureRoot,
    environment: { SystemRoot: process.env['SystemRoot'] ?? String.raw`C:\Windows` },
    runtimeNonce: 'runtime_1234567890123456',
    alternateIdentity: {
      accountName: 'ACCWorker',
      accountSid: 'S-1-5-21-1-2-3-1001',
      credentialFilePath,
    },
    controllerProtection: new protection.ControllerProcessProtection(),
  } as unknown as Parameters<typeof WindowsJobProcess.launch>[0];
}

function requiredAlternateIdentity(
  input: Parameters<typeof WindowsJobProcess.launch>[0],
): NonNullable<Parameters<typeof WindowsJobProcess.launch>[0]['alternateIdentity']> {
  if (input.alternateIdentity === undefined) throw new Error('Test alternate identity is missing.');
  return input.alternateIdentity;
}
