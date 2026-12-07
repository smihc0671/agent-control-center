import type { AgentAdapter, AgentCapabilities, AgentDetection } from './agent-adapter.js';

export interface AdapterStatus {
  readonly detection: AgentDetection;
  readonly capabilities: AgentCapabilities;
}

export class AdapterRegistry {
  readonly #adapters = new Map<string, AgentAdapter>();
  readonly #status = new Map<string, AdapterStatus>();

  register(adapter: AgentAdapter): void {
    if (this.#adapters.has(adapter.type))
      throw new Error(`Adapter type is already registered: ${adapter.type}`);
    this.#adapters.set(adapter.type, adapter);
  }

  get(type: string): AgentAdapter | undefined {
    return this.#adapters.get(type);
  }

  async detect(type: string, signal: AbortSignal): Promise<AdapterStatus | undefined> {
    const cached = this.#status.get(type);
    if (cached !== undefined) return cached;
    const adapter = this.#adapters.get(type);
    if (adapter === undefined) return undefined;
    const status = {
      detection: await adapter.detect(signal),
      capabilities: await adapter.getCapabilities(),
    };
    this.#status.set(type, status);
    return status;
  }

  invalidate(type?: string): void {
    if (type === undefined) this.#status.clear();
    else this.#status.delete(type);
  }
}
