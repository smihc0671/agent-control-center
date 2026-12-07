import type { ProcessIdentity } from '@agent-control-center/core';
import { describe, expect, it, vi } from 'vitest';

import {
  ProcessSupervisor,
  type ManagedProcess,
  type ProcessFactory,
} from '../apps/server/src/sessions/process-supervisor.js';
import * as WindowsPlatform from '@agent-control-center/platform-windows';

// This suite verifies opaque forwarding through an injected process factory. Native capability
// issuance/refusal is exercised separately by windows-process-security.test.ts.
vi.mock('@agent-control-center/platform-windows', async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPlatform>()),
  ControllerProcessProtection: {
    installCurrentProcess: () => Object.freeze({ fixture: 'opaque-controller-protection' }),
  },
}));

const definition = {
  executablePath: 'C:\\fixed\\agent.exe',
  arguments: ['serve', '--fixed-port', '4123'],
  workingDirectory: 'C:\\fixed\\workspace',
  environment: { SystemRoot: 'C:\\Windows' },
} as const;
const isolatedDefinition = {
  ...definition,
  alternateIdentity: {
    accountName: 'ACCWorker',
    accountSid: 'S-1-5-21-1-2-3-1001',
    credentialFilePath: String.raw`F:\ACC-WorkerSandbox\Control\worker-credential.dpapi`,
  },
  controllerProtection: WindowsPlatform.ControllerProcessProtection.installCurrentProcess({
    accountName: 'ACCWorker',
    accountSid: 'S-1-5-21-1-2-3-1001',
  }),
} as const;
const runtimeId = 'runtime_1234567890123456';

describe('ProcessSupervisor', () => {
  it('launches only registered definitions and retains ownership by opaque runtime ID', () => {
    const process = fakeProcess();
    const launch = vi.fn(() => process);
    const supervisor = createSupervisor({ launch });

    expect(() => supervisor.launch('unknown')).toThrow(/Unknown runtime definition/u);
    const launched = supervisor.launch('opencode');

    expect(launch).toHaveBeenCalledWith({ ...definition, runtimeNonce: runtimeId });
    expect(launched).toMatchObject({ runtimeId, identity: process.identity });
    expect(launched.exit).toBeInstanceOf(Promise);
    expect(supervisor.identity(runtimeId)).toEqual(process.identity);
    expect(supervisor.identity('persisted-pid-or-nonce')).toBeUndefined();
  });

  it('passes the complete alternate identity only through the registered process definition', () => {
    const process = fakeProcess();
    const launch = vi.fn(() => process);
    const supervisor = new ProcessSupervisor(
      new Map([['opencode', isolatedDefinition]]),
      { launch },
      () => runtimeId,
      { initiallyLocked: false },
    );

    supervisor.launch('opencode', {
      arguments: ['serve'],
      environment: { TEMP: String.raw`F:\ACC-WorkerSandbox\Scratch` },
    });

    expect(launch).toHaveBeenCalledWith({
      ...isolatedDefinition,
      arguments: ['serve'],
      environment: {
        ...isolatedDefinition.environment,
        TEMP: String.raw`F:\ACC-WorkerSandbox\Scratch`,
      },
      runtimeNonce: runtimeId,
    });
  });

  it('reports a graceful stop only after observed process-tree exit', async () => {
    const process = fakeProcess({ waitForExit: vi.fn(() => Promise.resolve(true)) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const gracefulAbort = vi.fn(() => Promise.resolve());

    await expect(
      supervisor.stop({
        runtimeId,
        expectedIdentity: process.identity,
        mode: 'graceful',
        gracefulAbort,
        gracefulTimeoutMilliseconds: 50,
        forceTimeoutMilliseconds: 50,
      }),
    ).resolves.toEqual({ status: 'stopped', forced: false });

    expect(gracefulAbort).toHaveBeenCalledOnce();
    expect(process.terminate.mock.calls).toHaveLength(0);
    expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
    expect(supervisor.identity(runtimeId)).toBeUndefined();
  });

  it('escalates timeout, abort failure, observation failure, and caller cancellation', async () => {
    for (const waitOutcome of [false, new Error('wait failed')]) {
      const process = fakeProcess({
        waitForExit: vi.fn(() => {
          if (waitOutcome instanceof Error) throw waitOutcome;
          return Promise.resolve(waitOutcome);
        }),
        terminate: vi.fn((_timeout, signal) => Promise.resolve(signal === undefined)),
      });
      const supervisor = createSupervisor({ launch: () => process });
      supervisor.launch('opencode');
      const caller = new AbortController();
      caller.abort();

      await expect(
        supervisor.stop({
          runtimeId,
          expectedIdentity: process.identity,
          mode: 'graceful',
          gracefulAbort: () => Promise.reject(new Error('native abort failed')),
          gracefulTimeoutMilliseconds: 1,
          forceTimeoutMilliseconds: 25,
          signal: caller.signal,
        }),
      ).resolves.toEqual({ status: 'stopped', forced: true });
      expect(process.terminate.mock.calls).toEqual([[25]]);
      expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
    }
  });

  it('retains ownership and reports stop_failed when exit cannot be proven', async () => {
    const process = fakeProcess({ terminate: vi.fn(() => Promise.resolve(false)) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');

    await expect(
      supervisor.stop({
        runtimeId,
        expectedIdentity: process.identity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'stop_failed', forced: true });

    expect(process.releaseAfterExit.mock.calls).toHaveLength(0);
    expect(supervisor.identity(runtimeId)).toEqual(process.identity);
  });

  it('never controls a process from diagnostic identity metadata', async () => {
    const process = fakeProcess();
    const supervisor = createSupervisor({ launch: () => process });

    await expect(
      supervisor.stop({
        runtimeId: process.identity.runtimeNonce,
        expectedIdentity: process.identity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'not_owned', forced: false });
    expect(process.terminate.mock.calls).toHaveLength(0);
  });

  it('rejects stale identity for a reused runtime ID before marking or controlling it', async () => {
    const process = fakeProcess();
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');

    await expect(
      supervisor.stop({
        runtimeId,
        expectedIdentity: { ...process.identity, pid: process.identity.pid + 1 },
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'not_owned', forced: false });
    expect(process.terminate.mock.calls).toHaveLength(0);
    expect(supervisor.owns(runtimeId, process.identity)).toBe(true);
  });

  it('independently observes an unexpected exit and releases ownership once', async () => {
    const exited = deferred<boolean>();
    const process = fakeProcess({ waitForExit: vi.fn(() => exited.promise) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');

    const first = supervisor.observeExit(runtimeId);
    const second = supervisor.observeExit(runtimeId);
    exited.resolve(true);

    await expect(first).resolves.toEqual({ status: 'exited', expected: false });
    await expect(second).resolves.toEqual({ status: 'exited', expected: false });
    expect(process.waitForExit.mock.calls).toHaveLength(1);
    expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
    expect(supervisor.identity(runtimeId)).toBeUndefined();
  });

  it('binds retained exit observations to the exact process identity', async () => {
    const exited = deferred<boolean>();
    const process = fakeProcess({ waitForExit: vi.fn(() => exited.promise) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');

    await expect(
      supervisor.observeExit(runtimeId, { ...process.identity, pid: process.identity.pid + 1 }),
    ).resolves.toEqual({ status: 'not_owned', expected: false });
    exited.resolve(true);
    await expect(supervisor.observeExit(runtimeId, process.identity)).resolves.toEqual({
      status: 'exited',
      expected: false,
    });
  });

  it('rejects runtime ID reuse while an old exit observation is retained', async () => {
    const firstProcess = fakeProcess({ waitForExit: vi.fn(() => Promise.resolve(true)) });
    const launch = vi.fn(() => firstProcess);
    const supervisor = createSupervisor({ launch });
    supervisor.launch('opencode');
    await supervisor.observeExit(runtimeId, firstProcess.identity);

    expect(() => supervisor.launch('opencode')).toThrow(/identity generation failed/u);
    expect(launch).toHaveBeenCalledOnce();
  });

  it('marks an exit expected before graceful abort and shares observation with stop', async () => {
    const exited = deferred<boolean>();
    const process = fakeProcess({ waitForExit: vi.fn(() => exited.promise) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const observed = supervisor.observeExit(runtimeId);
    const stopped = supervisor.stop({
      runtimeId,
      expectedIdentity: process.identity,
      mode: 'graceful',
      gracefulAbort: () => {
        exited.resolve(true);
        return Promise.resolve();
      },
      gracefulTimeoutMilliseconds: 50,
      forceTimeoutMilliseconds: 50,
    });

    await expect(observed).resolves.toEqual({ status: 'exited', expected: true });
    await expect(stopped).resolves.toEqual({ status: 'stopped', forced: false });
    expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
  });

  it('atomically blocks new launches and snapshots only retained ownership', () => {
    const process = fakeProcess();
    const supervisor = createSupervisor({ launch: () => process });
    const launched = supervisor.launch('opencode');

    expect(supervisor.lockExecutionAndSnapshot()).toEqual([
      { runtimeId, identity: launched.identity },
    ]);
    expect(supervisor.executionLocked()).toBe(true);
    expect(() => supervisor.launch('opencode')).toThrow(/Emergency execution lock/u);
    expect(() => {
      supervisor.unlockExecution();
    }).toThrow(/ownership is retained/u);
  });

  it('rejects stale or mismatched emergency process identity without termination', async () => {
    const process = fakeProcess();
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const [target] = supervisor.lockExecutionAndSnapshot();
    if (target === undefined) throw new Error('Expected emergency target.');

    await expect(
      supervisor.emergencyStop({
        target: { ...target, identity: { ...target.identity, startTime: '2026-09-21T00:00:01Z' } },
        gracefulTimeoutMilliseconds: 1,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'not_owned', forced: false });
    expect(process.terminate.mock.calls).toHaveLength(0);
  });

  it('deduplicates repeated emergency termination and handles concurrent natural exit', async () => {
    const exit = deferred<boolean>();
    let waits = 0;
    const process = fakeProcess({
      waitForExit: vi.fn(() => {
        waits += 1;
        return waits === 1 ? exit.promise : Promise.resolve(false);
      }),
      terminate: vi.fn(() => {
        exit.resolve(true);
        return Promise.resolve(true);
      }),
    });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const [target] = supervisor.lockExecutionAndSnapshot();
    if (target === undefined) throw new Error('Expected emergency target.');
    const input = {
      target,
      gracefulTimeoutMilliseconds: 0,
      forceTimeoutMilliseconds: 25,
    };

    const [first, repeated] = await Promise.all([
      supervisor.emergencyStop(input),
      supervisor.emergencyStop(input),
    ]);
    expect(first).toEqual({ status: 'stopped', forced: true });
    expect(repeated).toEqual(first);
    expect(process.terminate.mock.calls).toHaveLength(1);
    expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
    supervisor.unlockExecution();
    expect(supervisor.executionLocked()).toBe(false);
  });

  it('shares Job escalation between concurrent normal and emergency stops', async () => {
    const process = fakeProcess({
      waitForExit: vi.fn(() => Promise.resolve(false)),
      terminate: vi.fn(() => Promise.resolve(true)),
    });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const [target] = supervisor.lockExecutionAndSnapshot();
    if (target === undefined) throw new Error('Expected emergency target.');

    const [normal, emergency] = await Promise.all([
      supervisor.stop({
        runtimeId,
        expectedIdentity: process.identity,
        mode: 'force',
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
      supervisor.emergencyStop({
        target,
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
    ]);

    expect(normal).toEqual({ status: 'stopped', forced: true });
    expect(emergency).toEqual({ status: 'stopped', forced: true });
    expect(process.terminate.mock.calls).toHaveLength(1);
    expect(process.releaseAfterExit.mock.calls).toHaveLength(1);
  });

  it('fails closed and retains ownership when emergency termination cannot be verified', async () => {
    const process = fakeProcess({ terminate: vi.fn(() => Promise.resolve(false)) });
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const [target] = supervisor.lockExecutionAndSnapshot();
    if (target === undefined) throw new Error('Expected emergency target.');

    await expect(
      supervisor.emergencyStop({
        target,
        gracefulTimeoutMilliseconds: 0,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'stop_failed', forced: true });
    expect(supervisor.owns(runtimeId, target.identity)).toBe(true);
    expect(() => {
      supervisor.unlockExecution();
    }).toThrow(/ownership is retained/u);
  });

  it('forces the retained Job after a synchronous graceful-abort failure', async () => {
    const process = fakeProcess();
    const supervisor = createSupervisor({ launch: () => process });
    supervisor.launch('opencode');
    const [target] = supervisor.lockExecutionAndSnapshot();
    if (target === undefined) throw new Error('Expected emergency target.');

    await expect(
      supervisor.emergencyStop({
        target,
        gracefulAbort: () => {
          throw new Error('synchronous abort failure');
        },
        gracefulTimeoutMilliseconds: 1,
        forceTimeoutMilliseconds: 25,
      }),
    ).resolves.toEqual({ status: 'stopped', forced: true });
    expect(process.terminate.mock.calls).toHaveLength(1);
  });
});

function createSupervisor(factory: ProcessFactory): ProcessSupervisor {
  return new ProcessSupervisor(new Map([['opencode', definition]]), factory, () => runtimeId, {
    initiallyLocked: false,
  });
}

function fakeProcess(overrides: Partial<ManagedProcess> = {}): ManagedProcess & {
  waitForExit: ReturnType<typeof vi.fn<ManagedProcess['waitForExit']>>;
  terminate: ReturnType<typeof vi.fn<ManagedProcess['terminate']>>;
  releaseAfterExit: ReturnType<typeof vi.fn<ManagedProcess['releaseAfterExit']>>;
} {
  const identity: ProcessIdentity = {
    pid: 1234,
    startTime: '2026-09-21T00:00:00.000Z',
    executablePath: definition.executablePath,
    runtimeNonce: runtimeId,
  };
  return {
    identity,
    waitForExit: vi.fn(overrides.waitForExit ?? (() => Promise.resolve(false))),
    terminate: vi.fn(overrides.terminate ?? (() => Promise.resolve(true))),
    releaseAfterExit: vi.fn(overrides.releaseAfterExit ?? (() => undefined)),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}
