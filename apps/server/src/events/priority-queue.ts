export type EventPriority = 'critical' | 'normal' | 'verbose';

export interface QueuedEvent<T> {
  readonly priority: EventPriority;
  readonly value: T;
  readonly bytes: number;
}

export class BoundedPriorityQueue<T> {
  readonly #maximumCount: number;
  readonly #maximumBytes: number;
  readonly #events: QueuedEvent<T>[] = [];
  #bytes = 0;
  #droppedVerbose = 0;

  constructor(maximumCount: number, maximumBytes: number) {
    this.#maximumCount = maximumCount;
    this.#maximumBytes = maximumBytes;
  }

  push(event: QueuedEvent<T>): boolean {
    let overLimit =
      this.#events.length >= this.#maximumCount || this.#bytes + event.bytes > this.#maximumBytes;
    while (overLimit && this.#dropLowestPriority(event.priority)) {
      overLimit =
        this.#events.length >= this.#maximumCount || this.#bytes + event.bytes > this.#maximumBytes;
    }
    if (
      this.#events.length >= this.#maximumCount ||
      this.#bytes + event.bytes > this.#maximumBytes
    ) {
      if (event.priority === 'verbose') this.#droppedVerbose += 1;
      return false;
    }
    this.#events.push(event);
    this.#bytes += event.bytes;
    return true;
  }

  shift(): QueuedEvent<T> | undefined {
    const event = this.#events.shift();
    if (event !== undefined) this.#bytes -= event.bytes;
    return event;
  }

  takeDroppedVerboseCount(): number {
    const dropped = this.#droppedVerbose;
    this.#droppedVerbose = 0;
    return dropped;
  }

  #dropLowestPriority(incoming: EventPriority): boolean {
    const candidates = incoming === 'critical' ? ['verbose', 'normal'] : ['verbose'];
    const index = this.#events.findIndex((event) => candidates.includes(event.priority));
    if (index < 0) return false;
    const [removed] = this.#events.splice(index, 1);
    if (removed === undefined) return false;
    this.#bytes -= removed.bytes;
    if (removed.priority === 'verbose') this.#droppedVerbose += 1;
    return true;
  }
}
