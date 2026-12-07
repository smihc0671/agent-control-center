import { describe, expect, it, vi } from 'vitest';

import { reconcileOpenCodeSession } from '@agent-control-center/adapter-opencode';

const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const input = {
  endpoint,
  directory,
  nativeSessionId: 'native_session_1',
  model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6' },
  signal: new AbortController().signal,
} as const;

describe('reconcileOpenCodeSession', () => {
  it('queries fixed authenticated endpoints and returns bounded metadata', async () => {
    const request = fixtureRequest({
      status: { native_session_1: { type: 'busy' } },
      messages: [
        {
          info: {
            id: 'message_1',
            sessionID: 'native_session_1',
            role: 'assistant',
            providerID: 'omniroute',
            modelID: 'cx/gpt-5.6',
            time: { created: 1_758_427_200_000 },
            content: 'must not be retained',
          },
          parts: [{ type: 'text', text: 'Visible assistant response' }],
        },
      ],
      permissions: [],
    });
    const snapshot = await reconcileOpenCodeSession(input, request);
    expect(snapshot).toEqual({
      state: 'running',
      nativeStatus: 'busy',
      observedModel: input.model,
      messages: [
        {
          id: 'message_1',
          role: 'assistant',
          text: 'Visible assistant response',
          sourceAt: '2025-09-21T04:00:00.000Z',
        },
      ],
      approvals: [],
    });
    expect(JSON.stringify(snapshot)).not.toContain('must not be retained');
    expect(request).toHaveBeenCalledTimes(3);
    for (const [url, options] of request.mock.calls) {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:41234\/(?:session|permission)/u);
      expect(options.redirect).toBe('error');
      expect((options.headers as Record<string, string>)['authorization']).toMatch(/^Basic /u);
    }
  });

  it('maps pending permission to waiting and ignores other session permissions', async () => {
    const snapshot = await reconcileOpenCodeSession(
      input,
      fixtureRequest({
        status: {},
        messages: [],
        permissions: [
          {
            id: 'permission_other',
            sessionID: 'native_session_other',
            permission: 'bash',
            patterns: ['*'],
          },
          {
            id: 'permission_1',
            sessionID: 'native_session_1',
            permission: 'read',
            patterns: ['file-a', 'file-b'],
            metadata: { secret: 'not retained' },
          },
        ],
      }),
    );
    expect(snapshot).toMatchObject({
      state: 'waiting_for_approval',
      nativeStatus: 'idle',
      approvals: [
        {
          id: 'permission_1',
          action: 'read',
          resources: ['file-a', 'file-b'],
          metadataPresent: true,
        },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain('not retained');
  });

  it('maps native message errors to one generic code without retaining raw details', async () => {
    const snapshot = await reconcileOpenCodeSession(
      input,
      fixtureRequest({
        status: {},
        messages: [
          {
            info: {
              id: 'message_1',
              sessionID: 'native_session_1',
              role: 'assistant',
              error: {
                name: 'ProviderAuthenticationError',
                message: 'Bearer seeded-reconciliation-token',
                credentials: 'seeded-reconciliation-credential',
              },
            },
          },
        ],
        permissions: [],
      }),
    );

    expect(snapshot.messages).toEqual([
      {
        id: 'message_1',
        role: 'assistant',
        errorType: 'native_session_error',
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(
      /ProviderAuthenticationError|seeded-reconciliation-token|seeded-reconciliation-credential/u,
    );
  });

  it.each([
    {
      name: 'provider drift',
      fixture: {
        status: {},
        messages: [
          {
            info: {
              id: 'message_1',
              sessionID: 'native_session_1',
              role: 'assistant',
              providerID: 'ollama',
              modelID: 'local',
            },
          },
        ],
        permissions: [],
      },
    },
    {
      name: 'cross-session message',
      fixture: {
        status: {},
        messages: [
          { info: { id: 'message_1', sessionID: 'native_session_other', role: 'assistant' } },
        ],
        permissions: [],
      },
    },
    {
      name: 'unknown status',
      fixture: {
        status: { native_session_1: { type: 'future' } },
        messages: [],
        permissions: [],
      },
    },
  ])('fails closed for $name', async ({ fixture }) => {
    await expect(reconcileOpenCodeSession(input, fixtureRequest(fixture))).rejects.toThrow(
      /drifted|Ambiguous/u,
    );
  });

  it('rejects malformed, oversized, failed, or unauthenticated reconciliation responses', async () => {
    await expect(
      reconcileOpenCodeSession(input, () => Promise.resolve(new Response('not-json'))),
    ).rejects.toThrow(/invalid JSON/u);
    await expect(
      reconcileOpenCodeSession(input, () => Promise.resolve(new Response('', { status: 401 }))),
    ).rejects.toThrow(/request failed/u);
    await expect(
      reconcileOpenCodeSession(input, () =>
        Promise.resolve(new Response('x', { headers: { 'content-length': '300000' } })),
      ),
    ).rejects.toThrow(/bounded size/u);
  });
});

function fixtureRequest(fixture: {
  readonly status: unknown;
  readonly messages: unknown;
  readonly permissions: unknown;
}) {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>((url) => {
    if (url.includes('/session/status?')) return Promise.resolve(Response.json(fixture.status));
    if (url.includes('/message?')) return Promise.resolve(Response.json(fixture.messages));
    if (url.includes('/permission?')) return Promise.resolve(Response.json(fixture.permissions));
    return Promise.resolve(new Response('', { status: 404 }));
  });
}
