import { access, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { WindowsJobProcess } from '../packages/platform-windows/src/job-object-process.js';

const fixturePath = path.resolve('spikes', 'windows-process', 'process-tree-fixture.mjs');
const signalPath = path.resolve('.tmp', 'windows-job-process-signal.json');
const noisySignalPath = path.resolve('.tmp', 'windows-job-process-noisy-signal.json');
const runtimeNonce = 'runtime_1234567890123456';

afterEach(async () => {
  await Promise.all([rm(signalPath, { force: true }), rm(noisySignalPath, { force: true })]);
});

describe.runIf(process.platform === 'win32')('WindowsJobProcess', () => {
  it('samples only the retained owned process tree', async () => {
    const managed = launchFixture('hold');
    try {
      const first = managed.sampleResources(1_000);
      const second = managed.sampleResources(2_000);
      expect(first.processCount).toBeGreaterThanOrEqual(1);
      expect(first.memoryBytes).toBeDefined();
      expect(first.memoryBytes ?? 0).toBeGreaterThan(0);
      if (second.cpuPercent !== undefined) {
        expect(second.cpuPercent).toBeGreaterThanOrEqual(0);
        expect(second.cpuPercent).toBeLessThanOrEqual(100);
      }
    } finally {
      await cleanup(managed);
    }
  });
  it('assigns before resume, retains exact identity, and terminates the entire non-breakaway Job', async () => {
    const managed = launchFixture('hold');
    try {
      await waitForFile(signalPath, 5_000);
      const fixture = JSON.parse(await readFile(signalPath, 'utf8')) as {
        parentPid: number;
        childPid: number;
      };

      expect(managed.identity).toMatchObject({
        pid: fixture.parentPid,
        executablePath: process.execPath,
        runtimeNonce,
      });
      expect(Date.parse(managed.identity.startTime)).not.toBeNaN();
      expect(await managed.waitForExit(10)).toBe(false);
      expect(await managed.terminate(5_000)).toBe(true);
      managed.releaseAfterExit();
      await expectProcessGone(fixture.parentPid);
      await expectProcessGone(fixture.childPid);
    } finally {
      await cleanup(managed);
    }
  }, 15_000);

  it('observes concurrent natural root and descendant exit before releasing handles', async () => {
    const managed = launchFixture('exit');
    try {
      await waitForFile(signalPath, 5_000);
      expect(await managed.waitForExit(5_000)).toBe(true);
      managed.releaseAfterExit();
    } finally {
      await cleanup(managed);
    }
  }, 15_000);

  it('isolates stdin, stdout, and stderr from a noisy child before it executes', async () => {
    const managed = launchFixture('noisy', noisySignalPath);
    try {
      await waitForFile(noisySignalPath, 5_000);
      const fixture = JSON.parse(await readFile(noisySignalPath, 'utf8')) as {
        stdinIsTTY: boolean;
        stdinClosed: boolean;
        stdoutIsTTY: boolean;
        stderrIsTTY: boolean;
      };
      expect(fixture).toMatchObject({
        stdinIsTTY: false,
        stdinClosed: true,
        stdoutIsTTY: false,
        stderrIsTTY: false,
      });
    } finally {
      await cleanup(managed);
    }
  }, 15_000);

  it('terminates only the owned Job and preserves an unrelated process', async () => {
    const managed = launchFixture('hold');
    const unrelated = launchFixture(
      'hold',
      path.resolve('.tmp', 'windows-job-unrelated-signal.json'),
    );
    const unrelatedSignal = path.resolve('.tmp', 'windows-job-unrelated-signal.json');
    try {
      await Promise.all([waitForFile(signalPath, 5_000), waitForFile(unrelatedSignal, 5_000)]);
      const unrelatedFixture = JSON.parse(await readFile(unrelatedSignal, 'utf8')) as {
        parentPid: number;
      };

      expect(await managed.terminate(5_000)).toBe(true);
      managed.releaseAfterExit();
      expect(process.kill(unrelatedFixture.parentPid, 0)).toBe(true);
    } finally {
      await cleanup(managed);
      await cleanup(unrelated);
      await rm(unrelatedSignal, { force: true });
    }
  }, 15_000);

  it('rejects unregistered launch shapes before creating a process', () => {
    expect(() =>
      WindowsJobProcess.launch({
        executablePath: 'node.exe',
        arguments: [],
        workingDirectory: process.cwd(),
        environment: {},
        runtimeNonce,
      }),
    ).toThrow(/absolute local drive path/u);
    expect(() =>
      WindowsJobProcess.launch({
        executablePath: process.execPath,
        arguments: ['bad\0argument'],
        workingDirectory: process.cwd(),
        environment: {},
        runtimeNonce,
      }),
    ).toThrow(/NUL/u);
  });
});

function launchFixture(
  mode: 'hold' | 'exit' | 'noisy',
  fixtureSignalPath = signalPath,
): WindowsJobProcess {
  return WindowsJobProcess.launch({
    executablePath: process.execPath,
    arguments: [fixturePath, fixtureSignalPath, mode],
    workingDirectory: process.cwd(),
    environment: narrowEnvironment(),
    runtimeNonce,
  });
}

function narrowEnvironment(): Readonly<Record<string, string>> {
  const systemRoot = process.env['SystemRoot'];
  if (systemRoot === undefined) throw new Error('SystemRoot is unavailable.');
  return { SystemRoot: systemRoot };
}

async function waitForFile(filename: string, timeoutMilliseconds: number): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    try {
      await access(filename);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error('Timed out waiting for process-tree fixture.');
}

async function expectProcessGone(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } catch {
      return;
    }
  }
  throw new Error(`Process ${String(pid)} remained alive after Job termination.`);
}

async function cleanup(managed: WindowsJobProcess): Promise<void> {
  try {
    if (managed.isRunning() && (await managed.terminate(2_000))) managed.releaseAfterExit();
  } catch {
    // The test's primary assertion reports the failure; kill-on-close still applies at process exit.
  }
}
