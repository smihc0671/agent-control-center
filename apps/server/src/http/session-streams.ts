export interface SessionStreamHandle {
  close(): void;
}

export class SessionStreamRegistry {
  readonly #streams = new Map<string, Set<SessionStreamHandle>>();
  readonly #maximumPerSession: number;

  constructor(maximumPerSession = 3) {
    if (!Number.isSafeInteger(maximumPerSession) || maximumPerSession < 1) {
      throw new Error('Session stream limit must be a positive integer.');
    }
    this.#maximumPerSession = maximumPerSession;
  }

  register(sessionId: string, stream: SessionStreamHandle): () => void {
    const streams = this.#streams.get(sessionId) ?? new Set<SessionStreamHandle>();
    if (streams.size >= this.#maximumPerSession) {
      throw new Error('Session SSE connection limit reached.');
    }
    streams.add(stream);
    this.#streams.set(sessionId, streams);

    return () => {
      streams.delete(stream);
      if (streams.size === 0) this.#streams.delete(sessionId);
    };
  }

  closeSession(sessionId: string): void {
    const streams = this.#streams.get(sessionId);
    if (streams === undefined) return;
    this.#streams.delete(sessionId);
    for (const stream of streams) stream.close();
  }

  closeAll(): void {
    for (const sessionId of [...this.#streams.keys()]) this.closeSession(sessionId);
  }

  count(sessionId: string): number {
    return this.#streams.get(sessionId)?.size ?? 0;
  }
}

export function requireRecentPassword(recentPassword: boolean): void {
  if (!recentPassword) throw new Error('Recent password authentication is required.');
}
