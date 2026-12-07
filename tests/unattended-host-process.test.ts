import { access, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';

import { afterEach, describe, expect, it } from 'vitest';

const fixturePath = path.resolve('tests', 'fixtures', 'unattended-host-process.mjs');
const signalPath = path.resolve('.tmp', 'unattended-host-process.signal');
let child: ChildProcess | undefined;

afterEach(async () => {
  if (child !== undefined && child.exitCode === null) {
    child.kill('SIGKILL');
    await exited(child);
  }
  child = undefined;
  await rm(signalPath, { force: true });
});

describe.runIf(process.platform === 'win32')('unattended host process lifecycle fixture', () => {
  it('exits cleanly on the graceful host shutdown signal', async () => {
    child = launch('wait');
    await waitForSignal();

    child.send('shutdown');
    await expect(exited(child)).resolves.toEqual({ code: 0, signal: null });
  });

  it('retains an unresolved process until exact cleanup is performed', async () => {
    child = launch('ignore');
    await waitForSignal();
    const pid = Number((await readFile(signalPath, 'ascii')).trim());

    child.send('shutdown');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(child.exitCode).toBeNull();
    expect(process.kill(pid, 0)).toBe(true);

    expect(child.kill('SIGKILL')).toBe(true);
    await expect(exited(child)).resolves.toMatchObject({ signal: 'SIGKILL' });
  });
});

function launch(mode: 'wait' | 'ignore'): ChildProcess {
  return fork(fixturePath, [signalPath, mode], {
    cwd: process.cwd(),
    env: { SystemRoot: process.env['SystemRoot'] ?? String.raw`C:\Windows` },
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function waitForSignal(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await access(signalPath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error('Timed out waiting for unattended host process fixture.');
}

function exited(
  process: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (process.exitCode !== null || process.signalCode !== null) {
    return Promise.resolve({ code: process.exitCode, signal: process.signalCode });
  }
  return new Promise((resolve, reject) => {
    process.once('error', reject);
    process.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
}
