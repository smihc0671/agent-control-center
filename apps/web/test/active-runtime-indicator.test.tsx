// @vitest-environment jsdom

import './setup.js';

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ActiveRuntimeIndicator } from '../src/active-runtime-indicator.js';
import type { OmniRouteSummary } from '../src/types.js';

describe('ActiveRuntimeIndicator', () => {
  it('shows runtime-provided labels without displaying the configured route', () => {
    render(
      <ActiveRuntimeIndicator
        summary={summary({
          status: 'available',
          provider: 'provider-id',
          providerLabel: 'Provider Label',
          model: 'model-id',
          modelLabel: 'Model Label',
        })}
      />,
    );

    expect(
      screen.getByLabelText('Most recently used AI runtime: Provider Label · Model Label'),
    ).toBeTruthy();
    expect(screen.queryByText(/configured-route/u)).toBeNull();
  });

  it('labels an authoritative local runtime without exposing an endpoint', () => {
    render(
      <ActiveRuntimeIndicator
        summary={summary({
          status: 'available',
          provider: 'local-runtime',
          model: 'qwen3',
          kind: 'local',
        })}
      />,
    );

    expect(screen.getByText('Local · qwen3')).toBeTruthy();
  });

  it.each([
    ['waiting', 'AI provider: Waiting'],
    ['unknown', 'AI provider: Unknown'],
    ['unavailable', 'AI provider: Unavailable'],
  ] as const)('shows %s without guessing an identity', (status, label) => {
    render(<ActiveRuntimeIndicator summary={summary({ status })} />);

    expect(screen.getByText(label)).toBeTruthy();
  });
});

function summary(
  activeRuntime: Omit<OmniRouteSummary['activeRuntime'], 'scope' | 'updatedAt'>,
): OmniRouteSummary {
  return {
    availability: 'available',
    healthy: true,
    scope: 'host_day_aggregate',
    configuredRoute: { provider: 'omniroute', model: 'configured-route' },
    sampledAt: '2026-10-01T00:00:00.000Z',
    activeRuntime: {
      scope: 'most_recent_host_request',
      updatedAt: '2026-10-01T00:00:00.000Z',
      ...activeRuntime,
    },
  };
}
