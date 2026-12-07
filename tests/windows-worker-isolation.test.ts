import { describe, expect, it } from 'vitest';

import {
  isolatedWorkerEnvironment,
  resolveWindowsWorkerIsolation,
} from '../apps/server/src/supervisor/windows-worker-isolation.js';

const environment = {
  SystemRoot: String.raw`C:\Windows`,
  PATH: String.raw`C:\owner\bin`,
  USERPROFILE: String.raw`C:\Users\owner`,
  APPDATA: String.raw`C:\Users\owner\AppData\Roaming`,
  LOCALAPPDATA: String.raw`C:\Users\owner\AppData\Local`,
  TEMP: String.raw`C:\Users\owner\Temp`,
  TMP: String.raw`C:\Users\owner\Temp`,
  ACC_WORKER_ACCOUNT_SID: 'S-1-5-21-1-2-3-1001',
  ACC_WORKER_CREDENTIAL_FILE: String.raw`F:\ACC-WorkerSandbox\Control\worker-credential.dpapi`,
  ACC_WORKER_SANDBOX_ROOT: String.raw`F:\ACC-WorkerSandbox`,
} satisfies NodeJS.ProcessEnv;

describe('Windows worker isolation configuration', () => {
  it('derives only the approved sandbox paths and removes owner profile paths', () => {
    const executablePath = String.raw`F:\ACC-WorkerSandbox\Runtime\opencode.exe`;
    const isolation = resolveWindowsWorkerIsolation(environment, {
      required: true,
      executablePath,
      dataRoot: String.raw`F:\ACC-WorkerSandbox\Control\Data`,
    });
    expect(isolation).toMatchObject({
      fixtureRoot: String.raw`F:\ACC-WorkerSandbox\Fixture`,
      scratchRoot: String.raw`F:\ACC-WorkerSandbox\Scratch`,
      profileRoot: String.raw`F:\ACC-WorkerSandbox\Profile`,
      runtimeRoot: String.raw`F:\ACC-WorkerSandbox\Runtime`,
      alternateIdentity: {
        accountName: 'ACCWorker',
        accountSid: environment.ACC_WORKER_ACCOUNT_SID,
      },
    });

    const child = isolatedWorkerEnvironment(environment, executablePath, isolation);
    expect(child).toMatchObject({
      SystemRoot: String.raw`C:\Windows`,
      USERPROFILE: String.raw`F:\ACC-WorkerSandbox\Profile`,
      TEMP: String.raw`F:\ACC-WorkerSandbox\Scratch`,
      TMP: String.raw`F:\ACC-WorkerSandbox\Scratch`,
      APPDATA: String.raw`F:\ACC-WorkerSandbox\Profile\AppData\Roaming`,
      LOCALAPPDATA: String.raw`F:\ACC-WorkerSandbox\Profile\AppData\Local`,
    });
    expect(Object.values(child)).not.toContain(String.raw`C:\Users\owner`);
    expect(child['PATH']).not.toContain(String.raw`C:\owner\bin`);
  });

  it('fails closed on partial identity configuration or paths outside protected roots', () => {
    const input = {
      required: true,
      executablePath: String.raw`F:\ACC-WorkerSandbox\Runtime\opencode.exe`,
      dataRoot: String.raw`F:\ACC-WorkerSandbox\Control\Data`,
    };
    expect(() =>
      resolveWindowsWorkerIsolation({ ...environment, ACC_WORKER_ACCOUNT_SID: undefined }, input),
    ).toThrow(/complete/u);
    expect(() =>
      resolveWindowsWorkerIsolation(environment, {
        ...input,
        executablePath: String.raw`C:\Users\owner\opencode.exe`,
      }),
    ).toThrow(/Runtime root/u);
    expect(() =>
      resolveWindowsWorkerIsolation(environment, {
        ...input,
        dataRoot: String.raw`F:\ACC-WorkerSandbox\Scratch\Data`,
      }),
    ).toThrow(/Control root/u);
  });

  it('keeps non-live development behavior unchanged when isolation is absent', () => {
    expect(
      resolveWindowsWorkerIsolation(
        { SystemRoot: String.raw`C:\Windows` },
        {
          required: false,
          executablePath: String.raw`C:\Tools\opencode.exe`,
          dataRoot: String.raw`F:\Data`,
        },
      ),
    ).toBeUndefined();
  });
});
