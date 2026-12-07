import {
  connectOpenCodeEventStream,
  type OpenCodeEndpoint,
  type OpenCodeEventConnection,
} from '@agent-control-center/adapter-opencode';

import type { ProcessExitResult } from '../sessions/process-supervisor.js';
import type { OpenCodeEventService } from './opencode-event-service.js';

type NativeConnector = typeof connectOpenCodeEventStream;

interface ActiveSubscription {
  readonly controller: AbortController;
  readonly task: Promise<void>;
}

export class ManualOpenCodeEventMonitor {
  readonly #events: OpenCodeEventService;
  readonly #connect: NativeConnector;
  readonly #reconnectDelayMilliseconds: number;
  readonly #active = new Map<string, ActiveSubscription>();

  constructor(
    dependencies: {
      readonly events: OpenCodeEventService;
      readonly connect?: NativeConnector;
    },
    options: { readonly reconnectDelayMilliseconds?: number } = {},
  ) {
    this.#events = dependencies.events;
    this.#connect = dependencies.connect ?? connectOpenCodeEventStream;
    this.#reconnectDelayMilliseconds = options.reconnectDelayMilliseconds ?? 500;
  }

  start(input: {
    readonly controlSessionId: string;
    readonly nativeSessionId: string;
    readonly directory: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly runtimeExit: Promise<ProcessExitResult>;
  }): void {
    if (this.#active.has(input.controlSessionId)) {
      throw new Error('OpenCode event subscription already exists for the ACC session.');
    }
    const controller = new AbortController();
    const task = this.#consume(input, controller).finally(() => {
      const current = this.#active.get(input.controlSessionId);
      if (current?.controller === controller) this.#active.delete(input.controlSessionId);
    });
    this.#active.set(input.controlSessionId, { controller, task });
    const stop = (): void => {
      this.stop(input.controlSessionId);
    };
    void input.runtimeExit.then(stop, stop);
  }

  stop(controlSessionId: string): void {
    this.#active.get(controlSessionId)?.controller.abort();
  }

  async stopAndWait(controlSessionId: string): Promise<void> {
    const subscription = this.#active.get(controlSessionId);
    if (subscription === undefined) return;
    subscription.controller.abort();
    await subscription.task;
  }

  async closeAll(): Promise<void> {
    const subscriptions = [...this.#active.values()];
    subscriptions.forEach((subscription) => {
      subscription.controller.abort();
    });
    await Promise.all(subscriptions.map((subscription) => subscription.task));
  }

  async #consume(
    input: {
      readonly controlSessionId: string;
      readonly nativeSessionId: string;
      readonly directory: string;
      readonly endpoint: OpenCodeEndpoint;
    },
    controller: AbortController,
  ): Promise<void> {
    while (!controller.signal.aborted) {
      let connection: OpenCodeEventConnection | undefined;
      try {
        connection = await this.#connect({
          endpoint: input.endpoint,
          directory: input.directory,
          signal: controller.signal,
        });
        for await (const event of connection.events) {
          this.#events.ingest(input.controlSessionId, input.nativeSessionId, event);
        }
      } catch {
        // A bounded reconnect restores the native stream; HTTP reconciliation remains authoritative.
      } finally {
        connection?.close();
      }
      await delay(this.#reconnectDelayMilliseconds, controller.signal);
    }
  }
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
