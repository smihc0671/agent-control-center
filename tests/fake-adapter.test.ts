import { describe, expect, it, vi } from 'vitest';

import { AdapterRegistry, FakeAgentAdapter } from '../packages/core/src/index.js';

const operation = { operationId: 'operation_1234', idempotencyKey: 'idempotency_1234' };

describe('FakeAgentAdapter', () => {
  it('runs a deterministic lifecycle and emits prompt events', async () => {
    const adapter = new FakeAgentAdapter();
    const signal = new AbortController().signal;
    const runtime = await adapter.startRuntime({}, operation, signal);
    const session = await adapter.createSession(runtime, {}, operation, signal);
    await adapter.sendPrompt(session, 'fixture prompt', signal);

    const events = [];
    for await (const event of adapter.subscribeEvents(session, undefined, signal))
      events.push(event);
    expect(events).toMatchObject([{ type: 'prompt.accepted', sessionId: session.sessionId }]);
    await expect(adapter.stopSession(session, 'graceful', signal)).resolves.toMatchObject({
      exited: true,
    });
  });

  it('provides controlled failures, approvals, and crashes', async () => {
    const signal = new AbortController().signal;
    const failing = new FakeAgentAdapter({ failure: 'start' });
    await expect(failing.startRuntime({}, operation, signal)).rejects.toThrow(/Controlled/u);

    const crashing = new FakeAgentAdapter({ failure: 'crash', approvals: [{ id: 'approval_1' }] });
    const runtime = await crashing.startRuntime({}, operation, signal);
    const session = await crashing.createSession(runtime, {}, operation, signal);
    await expect(crashing.listApprovals(session, signal)).resolves.toEqual([{ id: 'approval_1' }]);
    const events = [];
    for await (const event of crashing.subscribeEvents(session, undefined, signal))
      events.push(event);
    expect(events).toContainEqual({ type: 'runtime.crashed', sessionId: session.sessionId });
  });
});

describe('AdapterRegistry', () => {
  it('registers adapters and caches detection/capabilities', async () => {
    const adapter = new FakeAgentAdapter();
    const detect = vi.spyOn(adapter, 'detect');
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const signal = new AbortController().signal;

    await registry.detect('fake', signal);
    await registry.detect('fake', signal);
    expect(detect).toHaveBeenCalledOnce();
    registry.invalidate('fake');
    await registry.detect('fake', signal);
    expect(detect).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate registration and unknown adapters', async () => {
    const registry = new AdapterRegistry();
    registry.register(new FakeAgentAdapter());
    expect(() => {
      registry.register(new FakeAgentAdapter());
    }).toThrow(/already registered/u);
    await expect(registry.detect('unknown', new AbortController().signal)).resolves.toBeUndefined();
  });
});
