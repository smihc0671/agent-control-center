import { describe, expect, it, vi } from 'vitest';

import { OmniRouteClient } from '@agent-control-center/integration-omniroute';

describe('OmniRouteClient', () => {
  it('maps allowlisted aggregate telemetry without retaining raw request fields', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ status: 'ok', timestamp: '2026-09-22T00:00:00.000Z' }))
      .mockResolvedValueOnce(
        json({
          summary: {
            totalRequests: 4,
            promptTokens: 100,
            completionTokens: 50,
            totalCost: 0.02,
            avgLatencyMs: 500,
            lastRequest: '2026-09-22T00:00:01.000Z',
          },
          byModel: [{ provider: 'provider-a', model: 'model-a' }],
          errorBreakdown: [{ count: 2, errorType: 'seeded-secret-error-detail' }],
        }),
      )
      .mockResolvedValueOnce(
        json([
          {
            provider: 'provider-a',
            providerLabel: 'Provider A',
            model: 'model-a',
            modelLabel: 'Model A',
            kind: 'cloud',
            duration: 450,
            status: 'success',
            error: 'seeded-secret-error-detail',
            timestamp: '2026-09-22T00:00:01.000Z',
            tokens: { cachedTokens: 10 },
            requestSummary: 'sensitive prompt',
            sessionTag: 'untrusted-session',
          },
        ]),
      );
    const client = new OmniRouteClient({
      managementToken: 'read_token_value_12345',
      configuredModel: 'cx/configured-model',
      fetch,
      now: () => new Date('2026-09-22T00:00:02.000Z'),
    });
    const result = await client.summary();
    expect(result).toEqual({
      availability: 'available',
      healthy: true,
      scope: 'host_day_aggregate',
      configuredRoute: { provider: 'omniroute', model: 'cx/configured-model' },
      sampledAt: '2026-09-22T00:00:02.000Z',
      sourceAt: '2026-09-22T00:00:01.000Z',
      observedProvider: 'provider-a',
      observedModel: 'model-a',
      requestCount: 4,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 10,
      latencyMs: 500,
      status: 'success',
      errorCount: 2,
      estimatedCost: 0.02,
      costLabel: 'upstream_estimate',
      activeRuntime: {
        scope: 'most_recent_host_request',
        status: 'available',
        provider: 'provider-a',
        providerLabel: 'Provider A',
        model: 'model-a',
        modelLabel: 'Model A',
        kind: 'cloud',
        updatedAt: '2026-09-22T00:00:01.000Z',
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /sensitive prompt|untrusted-session|read_token|seeded-secret-error-detail/u,
    );
    expect(fetch.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'http://127.0.0.1:20128/api/health',
      'http://127.0.0.1:20128/api/usage/analytics?period=day',
      'http://127.0.0.1:20128/api/usage/call-logs?limit=1&offset=0',
    ]);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it('degrades independently to stale then opens the circuit', async () => {
    let now = new Date('2026-09-22T00:00:00.000Z');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json({ summary: { totalRequests: 1 }, byModel: [] }))
      .mockResolvedValueOnce(json([]))
      .mockRejectedValue(new Error('offline'));
    const client = new OmniRouteClient({
      managementToken: 'read_token_value_12345',
      configuredModel: 'cx/configured-model',
      fetch,
      now: () => now,
      failureThreshold: 1,
      cooldownMs: 30_000,
    });
    expect((await client.summary()).availability).toBe('available');
    now = new Date('2026-09-22T00:00:05.000Z');
    expect(await client.summary()).toMatchObject({
      availability: 'stale',
      sampledAt: '2026-09-22T00:00:05.000Z',
    });
    expect((await client.summary()).availability).toBe('stale');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('reports unavailable without a telemetry credential or healthy endpoint', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ status: 'ok' }));
    const result = await new OmniRouteClient({
      configuredModel: 'cx/configured-model',
      fetch,
    }).summary();
    expect(result).toMatchObject({
      availability: 'unavailable',
      healthy: true,
      unavailableReason: 'management_credential_unavailable',
      configuredRoute: { provider: 'omniroute', model: 'cx/configured-model' },
      activeRuntime: {
        scope: 'most_recent_host_request',
        status: 'unavailable',
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid configured route without exposing a credential', () => {
    expect(
      () =>
        new OmniRouteClient({
          configuredModel: 'bad model',
          managementToken: 'seeded_management_token',
        }),
    ).toThrow('Configured OmniRoute model is invalid.');
  });

  it.each([
    ['openai', 'GPT', 'gpt-5.6', 'GPT-5.6', 'cloud'],
    ['google', 'Google', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 'cloud'],
    ['xai', 'xAI', 'grok-4', 'Grok 4', 'cloud'],
    ['ollama', 'Ollama', 'qwen3', 'Qwen3', 'local'],
  ] as const)(
    'passes through authoritative %s runtime identity without deriving it',
    async (provider, providerLabel, model, modelLabel, kind) => {
      const client = new OmniRouteClient({
        managementToken: 'read_token_value_12345',
        configuredModel: 'cx/configured-model',
        fetch: vi
          .fn()
          .mockResolvedValueOnce(json({ status: 'ok' }))
          .mockResolvedValueOnce(json({ summary: {}, errorBreakdown: [] }))
          .mockResolvedValueOnce(
            json([
              {
                provider,
                providerLabel,
                model,
                modelLabel,
                kind,
                status: 'success',
                timestamp: '2026-09-22T00:00:01.000Z',
              },
            ]),
          ),
      });

      expect((await client.summary()).activeRuntime).toEqual({
        scope: 'most_recent_host_request',
        status: 'available',
        provider,
        providerLabel,
        model,
        modelLabel,
        kind,
        updatedAt: '2026-09-22T00:00:01.000Z',
      });
    },
  );

  it('follows the latest fallback result and reports incomplete identity as unknown', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json({ summary: {}, errorBreakdown: [] }))
      .mockResolvedValueOnce(
        json([
          {
            provider: 'google',
            model: 'gemini-2.5-pro',
            status: 'error',
            timestamp: '2026-09-22T00:00:01.000Z',
          },
        ]),
      )
      .mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json({ summary: {}, errorBreakdown: [] }))
      .mockResolvedValueOnce(
        json([
          {
            provider: 'openai',
            model: 'gpt-5.6',
            status: 'success',
            timestamp: '2026-09-22T00:00:02.000Z',
          },
        ]),
      )
      .mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json({ summary: {}, errorBreakdown: [] }))
      .mockResolvedValueOnce(json([{ provider: 'openai', timestamp: '2026-09-22T00:00:03.000Z' }]));
    const client = new OmniRouteClient({
      managementToken: 'read_token_value_12345',
      configuredModel: 'cx/configured-model',
      fetch,
    });

    expect((await client.summary()).activeRuntime).toMatchObject({
      provider: 'google',
      model: 'gemini-2.5-pro',
    });
    expect((await client.summary()).activeRuntime).toMatchObject({
      status: 'available',
      provider: 'openai',
      model: 'gpt-5.6',
    });
    expect((await client.summary()).activeRuntime).toMatchObject({ status: 'unknown' });
  });

  it('retains the last known runtime as stale during a telemetry outage', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json({ summary: {}, errorBreakdown: [] }))
      .mockResolvedValueOnce(
        json([
          {
            provider: 'xai',
            model: 'grok-4',
            status: 'success',
            timestamp: '2026-09-22T00:00:01.000Z',
          },
        ]),
      )
      .mockRejectedValueOnce(new Error('offline'));
    const client = new OmniRouteClient({
      managementToken: 'read_token_value_12345',
      configuredModel: 'cx/configured-model',
      fetch,
    });

    await client.summary();
    expect((await client.summary()).activeRuntime).toMatchObject({
      status: 'stale',
      provider: 'xai',
      model: 'grok-4',
      updatedAt: '2026-09-22T00:00:01.000Z',
    });
  });
});

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
}
