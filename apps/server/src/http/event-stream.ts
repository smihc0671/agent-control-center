import type { EventRepository, StoredEvent } from '../events/event-repository.js';
import type { SessionStreamRegistry } from './session-streams.js';

export interface EventStreamSink {
  write(frame: string): boolean;
  close(): void;
}

export interface EventSnapshot {
  readonly highWater: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export class EventStreamGateway {
  readonly #events: EventRepository;
  readonly #streams: SessionStreamRegistry;
  readonly #snapshot: (userId?: string) => EventSnapshot;
  readonly #canAccessSession: (userId: string | undefined, sessionId: string) => boolean;
  readonly #catchUpLimit: number;
  readonly #maximumBlockedWrites: number;
  readonly #heartbeatMilliseconds: number;
  readonly #active = new Set<{
    write: (frame: string, event?: StoredEvent) => void;
    close: () => void;
  }>();

  constructor(options: {
    readonly events: EventRepository;
    readonly streams: SessionStreamRegistry;
    readonly snapshot: (userId?: string) => EventSnapshot;
    readonly canAccessSession?: (userId: string | undefined, sessionId: string) => boolean;
    readonly catchUpLimit?: number;
    readonly maximumBlockedWrites?: number;
    readonly heartbeatMilliseconds?: number;
  }) {
    this.#events = options.events;
    this.#streams = options.streams;
    this.#snapshot = options.snapshot;
    this.#canAccessSession = options.canAccessSession ?? (() => true);
    this.#catchUpLimit = options.catchUpLimit ?? 500;
    this.#maximumBlockedWrites = options.maximumBlockedWrites ?? 2;
    this.#heartbeatMilliseconds = options.heartbeatMilliseconds ?? 25_000;
  }

  connect(input: {
    readonly authSessionId: string;
    readonly userId?: string;
    readonly lastEventId?: string;
    readonly after?: string;
    readonly sink: EventStreamSink;
  }): { heartbeat: () => void; close: () => void } {
    let closed = false;
    let blockedWrites = 0;
    let replaying = true;
    const cursor = parseCursor(input.lastEventId ?? input.after);
    let lastWrittenSequence = cursor;
    const buffered = new Map<number, StoredEvent>();
    let cancelHeartbeat: () => void = () => undefined;
    let unregister: () => void = () => undefined;
    let removeActive: () => void = () => undefined;
    const close = (): void => {
      if (closed) return;
      closed = true;
      cancelHeartbeat();
      removeActive();
      unregister();
      input.sink.close();
    };
    unregister = this.#streams.register(input.authSessionId, { close });
    const write = (frame: string): void => {
      if (closed) return;
      blockedWrites = input.sink.write(frame) ? 0 : blockedWrites + 1;
      if (blockedWrites >= this.#maximumBlockedWrites) close();
    };

    const writeEvent = (event: StoredEvent): void => {
      if (
        event.globalSequence <= lastWrittenSequence ||
        !this.#canAccessSession(input.userId, event.sessionId)
      ) {
        return;
      }
      write(eventFrame(event));
      lastWrittenSequence = event.globalSequence;
    };

    const connection = {
      write: (_encoded: string, event?: StoredEvent) => {
        if (event === undefined) return;
        if (replaying) {
          buffered.set(event.globalSequence, event);
          return;
        }
        writeEvent(event);
      },
      close,
    };
    this.#active.add(connection);
    removeActive = () => {
      this.#active.delete(connection);
    };

    const bounds = this.#events.bounds();
    let effectiveCursor = cursor;
    if (cursor < bounds.highWater && (bounds.oldest === undefined || cursor < bounds.oldest - 1)) {
      const snapshot = this.#snapshot(input.userId);
      write(frame('snapshot', snapshot.highWater, snapshot.value));
      effectiveCursor = snapshot.highWater;
      lastWrittenSequence = snapshot.highWater;
    }
    const catchUp = this.#events.listAfter(effectiveCursor, this.#catchUpLimit + 1);
    if (catchUp.length > this.#catchUpLimit) {
      const snapshot = this.#snapshot(input.userId);
      write(frame('snapshot', snapshot.highWater, snapshot.value));
      lastWrittenSequence = snapshot.highWater;
    } else {
      for (const event of catchUp) {
        if (event.globalSequence > effectiveCursor) writeEvent(event);
      }
    }
    while (buffered.size > 0) {
      const pending = [...buffered.values()].sort(
        (left, right) => left.globalSequence - right.globalSequence,
      );
      buffered.clear();
      for (const event of pending) writeEvent(event);
    }
    replaying = false;
    const heartbeat = setInterval(() => {
      write(': heartbeat\n\n');
    }, this.#heartbeatMilliseconds);
    heartbeat.unref();
    cancelHeartbeat = () => {
      clearInterval(heartbeat);
    };

    return {
      heartbeat: () => {
        write(': heartbeat\n\n');
      },
      close,
    };
  }

  publish(event: StoredEvent): void {
    const encoded = eventFrame(event);
    for (const connection of [...this.#active]) connection.write(encoded, event);
  }
}

export function eventStreamHeaders(): Readonly<Record<string, string>> {
  return {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
  };
}

function parseCursor(value: string | undefined): number {
  if (value === undefined || value === '') return 0;
  if (!/^\d{1,16}$/u.test(value)) throw new Error('Invalid SSE cursor.');
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor)) throw new Error('Invalid SSE cursor.');
  return cursor;
}

function eventFrame(event: StoredEvent): string {
  return frame(event.type, event.globalSequence, event);
}

function frame(type: string, id: number, data: unknown): string {
  return `id: ${String(id)}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
