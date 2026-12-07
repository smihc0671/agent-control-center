import { rm } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnattendedSupervisorHost } from '../apps/server/src/supervisor/unattended-supervisor-host.js';
import type { UnattendedSupervisorTick } from '../apps/server/src/supervisor/unattended-supervisor.js';
import type { UnattendedTaskRecord } from '../apps/server/src/supervisor/unattended-task-repository.js';
import { runUnattendedSupervisor } from '../apps/server/src/supervisor/run-unattended-supervisor.js';

const hostDataPath = path.resolve('.tmp', 'unattended-host-data');

afterEach(async () => {
  await rm(hostDataPath, { force: true, recursive: true });
});

describe('independent unattended supervisor host lifecycle', () => {
  it('rejects production activation before opening data or launching a worker', async () => {
    await expect(
      runUnattendedSupervisor({
        NODE_ENV: 'test',
        ACC_DATA_DIR: String.raw`F:\AgentControlCenterTestData`,
        ACC_OPENCODE_EXECUTABLE: String.raw`C:\Tools\opencode.exe`,
        ACC_OPENCODE_MODEL: 'cx/gpt-5.6',
        ACC_UNATTENDED_AUTOMATIC_START: 'true',
      }),
    ).rejects.toThrow(/thread-object isolation/u);
  });

  it('keeps automatic starts blocked even when the bounded live-test flag is present', async () => {
    await expect(
      runUnattendedSupervisor({
        NODE_ENV: 'test',
        ACC_DATA_DIR: String.raw`F:\AgentControlCenterTestData`,
        ACC_OPENCODE_EXECUTABLE: String.raw`C:\Tools\opencode.exe`,
        ACC_OPENCODE_MODEL: 'cx/gpt-5.6-sol-high',
        ACC_UNATTENDED_AUTOMATIC_START: 'true',
        ACC_UNATTENDED_LIVE_TEST: 'true',
        ACC_UNATTENDED_PROTOCOL_TOKEN: 'protocol_token_1234567890123456789012',
      }),
    ).rejects.toThrow(/thread-object isolation/u);
  });

  it('rejects the bounded live-test gate without complete OS isolation configuration', async () => {
    await expect(
      runUnattendedSupervisor({
        NODE_ENV: 'test',
        ACC_DATA_DIR: String.raw`F:\AgentControlCenterTestData`,
        ACC_OPENCODE_EXECUTABLE: String.raw`C:\Tools\opencode.exe`,
        ACC_OPENCODE_MODEL: 'cx/gpt-5.6-sol-high',
        ACC_UNATTENDED_AUTOMATIC_START: 'true',
        ACC_UNATTENDED_LIVE_TEST: 'true',
        ACC_UNATTENDED_PROTOCOL_TOKEN: 'protocol_token_1234567890123456789012',
      }),
    ).rejects.toThrow(/thread-object isolation/u);
  });

  it('runs the production composition and cleanly recovers the same durable data after restart', async () => {
    const environment = {
      NODE_ENV: 'test',
      ACC_DATA_DIR: hostDataPath,
      ACC_OPENCODE_EXECUTABLE: process.execPath,
      ACC_OPENCODE_MODEL: 'cx/gpt-5.6',
    };

    for (const runtimeId of ['host_runtime_first_1234', 'host_runtime_second_123']) {
      const controller = new AbortController();
      const ready = Promise.withResolvers<undefined>();
      const running = runUnattendedSupervisor(environment, {
        processSignals: false,
        runtimeId: () => runtimeId,
        signal: controller.signal,
        started: () => {
          ready.resolve(undefined);
        },
      });

      await ready.promise;
      controller.abort();
      await expect(running).resolves.toBeUndefined();
    }
  });

  it('binds authenticated structured ingress to ephemeral loopback and closes it with the host', async () => {
    const controller = new AbortController();
    const ingressReady = Promise.withResolvers<number>();
    const running = runUnattendedSupervisor(
      {
        NODE_ENV: 'test',
        ACC_DATA_DIR: hostDataPath,
        ACC_OPENCODE_EXECUTABLE: process.execPath,
        ACC_OPENCODE_MODEL: 'cx/gpt-5.6-sol-high',
        ACC_UNATTENDED_PROTOCOL_TOKEN: 'protocol_token_1234567890123456789012',
      },
      {
        processSignals: false,
        runtimeId: () => 'host_runtime_ingress_1234',
        signal: controller.signal,
        protocolIngressStarted: (port) => {
          ingressReady.resolve(port);
        },
      },
    );
    const port = await ingressReady.promise;

    await expect(
      fetch(`http://127.0.0.1:${String(port)}/v1/worker-protocol`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    ).resolves.toMatchObject({ status: 401 });
    await expect(
      fetch(`http://127.0.0.1:${String(port)}/v1/worker-protocol`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer protocol_token_1234567890123456789012',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          workerSessionId: 'worker_session_missing',
          nativeSessionId: 'native_session_missing',
          sequence: 1,
          message: { protocol: 1, type: 'completed' },
        }),
      }),
    ).resolves.toMatchObject({ status: 400 });

    controller.abort();
    await expect(running).resolves.toBeUndefined();
    await expect(
      fetch(`http://127.0.0.1:${String(port)}/v1/worker-protocol`, {
        signal: AbortSignal.timeout(500),
      }),
    ).rejects.toBeDefined();
  });

  it('recovers before loading the queue and keeps one lifecycle loop', async () => {
    const order: string[] = [];
    const supervisor = fakeSupervisor({
      recover: () => {
        order.push('recover');
        return Promise.resolve([]);
      },
      ticks: [{ status: 'disabled' }],
    });
    const sleeper = controlledSleep();
    const host = new UnattendedSupervisorHost(supervisor, { sleep: sleeper.sleep });

    const first = host.start();
    const second = host.start();
    expect(first).toBe(second);
    await until(() => supervisor.tick.mock.calls.length === 1);
    order.push('tick');
    await host.shutdown();

    expect(order).toEqual(['recover', 'tick']);
    expect(supervisor.recover).toHaveBeenCalledOnce();
    expect(supervisor.shutdown).toHaveBeenCalledOnce();
  });

  it('sleeps until the bounded durable quota due time without aggressive polling', async () => {
    const now = new Date('2026-09-23T12:00:00.000Z');
    const supervisor = fakeSupervisor({
      ticks: [{ status: 'waiting' }],
      nextRetryAt: '2026-09-23T12:10:00.000Z',
    });
    const sleeper = controlledSleep();
    const host = new UnattendedSupervisorHost(supervisor, {
      now: () => now,
      sleep: sleeper.sleep,
      maximumSleepMilliseconds: 300_000,
    });

    void host.start();
    await until(() => sleeper.delays.length === 1);
    expect(sleeper.delays).toEqual([300_000]);
    expect(supervisor.tick).toHaveBeenCalledOnce();
    await host.shutdown();
  });

  it('aborts shutdown during startup and reconciles the active worker exactly once', async () => {
    let finishRecovery: (() => void) | undefined;
    const supervisor = fakeSupervisor({
      recover: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve([]);
            },
            { once: true },
          );
          finishRecovery = () => {
            resolve([]);
          };
        }),
    });
    const host = new UnattendedSupervisorHost(supervisor);

    void host.start();
    await until(() => supervisor.recover.mock.calls.length === 1);
    const first = host.shutdown();
    const second = host.shutdown();
    expect(first).toBe(second);
    finishRecovery?.();
    await first;

    expect(supervisor.tick).not.toHaveBeenCalled();
    expect(supervisor.shutdown).toHaveBeenCalledOnce();
    expect(supervisor.shutdown.mock.calls[0]?.[0]?.aborted).toBe(false);
  });

  it('bounds a stalled shutdown with an independent cancellation signal', async () => {
    const sleeper = controlledSleep();
    const supervisor = fakeSupervisor({
      shutdown: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve({ status: 'attention_required' });
            },
            { once: true },
          );
        }),
    });
    const host = new UnattendedSupervisorHost(supervisor, {
      sleep: sleeper.sleep,
      shutdownTimeoutMilliseconds: 5,
    });

    void host.start();
    await until(() => sleeper.delays.length === 1);
    await host.shutdown();

    expect(supervisor.shutdown).toHaveBeenCalledOnce();
    expect(supervisor.shutdown.mock.calls[0]?.[0]?.aborted).toBe(true);
  });

  it('closes admission before forwarding an emergency stop', async () => {
    const sleeper = controlledSleep();
    const supervisor = fakeSupervisor({ ticks: [{ status: 'paused' }] });
    const host = new UnattendedSupervisorHost(supervisor, { sleep: sleeper.sleep });

    void host.start();
    await until(() => sleeper.delays.length === 1);
    await expect(host.emergencyStop(new AbortController().signal)).resolves.toEqual({
      status: 'advanced',
    });

    expect(supervisor.emergencyStop).toHaveBeenCalledOnce();
    expect(supervisor.tick).toHaveBeenCalledOnce();
  });

  it('observes the shared durable emergency latch and stops the host-owned worker', async () => {
    const sleeper = controlledSleep();
    const supervisor = fakeSupervisor();
    const host = new UnattendedSupervisorHost(supervisor, {
      sleep: sleeper.sleep,
      emergencyLocked: () => true,
    });

    void host.start();
    await until(() => sleeper.delays.length === 1);
    expect(supervisor.emergencyStop).toHaveBeenCalledOnce();
    expect(supervisor.tick).not.toHaveBeenCalled();
    await host.shutdown();
  });

  it('contains tick failures and reports them before a bounded retry', async () => {
    const onError = vi.fn();
    const supervisor = fakeSupervisor({ tickError: new Error('simulated tick failure') });
    const sleeper = controlledSleep();
    const host = new UnattendedSupervisorHost(supervisor, {
      sleep: sleeper.sleep,
      onError,
      idlePollMilliseconds: 20_000,
    });

    void host.start();
    await until(() => sleeper.delays.length === 1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'simulated tick failure' }),
    );
    expect(sleeper.delays).toEqual([20_000]);
    await host.shutdown();
  });
});

function fakeSupervisor(
  options: {
    readonly recover?: (signal: AbortSignal) => Promise<readonly UnattendedTaskRecord[]>;
    readonly ticks?: UnattendedSupervisorTick[];
    readonly tickError?: Error;
    readonly nextRetryAt?: string;
    readonly shutdown?: (signal: AbortSignal) => Promise<UnattendedSupervisorTick>;
  } = {},
) {
  const ticks = [...(options.ticks ?? [{ status: 'idle' as const }])];
  return {
    recover: vi.fn(options.recover ?? (() => Promise.resolve([]))),
    tick: vi.fn(() => {
      if (options.tickError !== undefined) return Promise.reject(options.tickError);
      return Promise.resolve(ticks.shift() ?? { status: 'idle' as const });
    }),
    nextRetryAt: vi.fn(() => options.nextRetryAt),
    shutdown: vi.fn(options.shutdown ?? (() => Promise.resolve({ status: 'idle' as const }))),
    emergencyStop: vi.fn(() => Promise.resolve({ status: 'advanced' as const })),
  };
}

function controlledSleep() {
  const delays: number[] = [];
  return {
    delays,
    sleep: (milliseconds: number, signal: AbortSignal) => {
      delays.push(milliseconds);
      return new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
      });
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('Timed out waiting for deterministic host state.');
}
