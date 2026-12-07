import { describe, expect, it, vi } from 'vitest';

import {
  SessionStreamRegistry,
  requireRecentPassword,
} from '../apps/server/src/http/session-streams.js';

describe('SessionStreamRegistry', () => {
  it('closes only streams belonging to the revoked login session', () => {
    const registry = new SessionStreamRegistry();
    const first = { close: vi.fn() };
    const second = { close: vi.fn() };
    registry.register('session-a', first);
    registry.register('session-b', second);

    registry.closeSession('session-a');

    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    expect(registry.count('session-a')).toBe(0);
    expect(registry.count('session-b')).toBe(1);
  });

  it('bounds concurrent streams per login session', () => {
    const registry = new SessionStreamRegistry(1);
    registry.register('session-a', { close: vi.fn() });
    expect(() => registry.register('session-a', { close: vi.fn() })).toThrow(/limit/u);
  });

  it('unregisters a disconnected stream without affecting process lifetime', () => {
    const registry = new SessionStreamRegistry();
    const close = vi.fn();
    const unregister = registry.register('session-a', { close });
    unregister();
    expect(registry.count('session-a')).toBe(0);
    expect(close).not.toHaveBeenCalled();
  });
});

describe('requireRecentPassword', () => {
  it('allows recent password authentication and denies stale authentication', () => {
    expect(() => {
      requireRecentPassword(true);
    }).not.toThrow();
    expect(() => {
      requireRecentPassword(false);
    }).toThrow(/Recent password/u);
  });
});
