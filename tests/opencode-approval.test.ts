import {
  listOpenCodePendingPermissions,
  OpenCodeApprovalReplyError,
  replyToOpenCodePermission,
} from '@agent-control-center/adapter-opencode';
import { describe, expect, it, vi } from 'vitest';

const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const directory = String.raw`F:\Projects\Fixture`;
const signal = new AbortController().signal;

describe('OpenCode approval transport', () => {
  it('lists only structured permissions bound to the expected native session', async () => {
    const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(
        Response.json([
          {
            id: 'permission_1',
            sessionID: 'native_session_1',
            permission: 'read',
            patterns: ['src/file.ts'],
          },
          {
            id: 'permission_other',
            sessionID: 'native_session_other',
            permission: 'read',
            patterns: ['other.ts'],
          },
        ]),
      ),
    );
    await expect(
      listOpenCodePendingPermissions(
        { endpoint, directory, nativeSessionId: 'native_session_1', signal },
        request,
      ),
    ).resolves.toEqual([
      {
        nativeId: 'permission_1',
        nativeSessionId: 'native_session_1',
        action: 'read',
        resources: ['src/file.ts'],
        metadataPresent: false,
      },
    ]);
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(
      `http://127.0.0.1:41234/permission?directory=${encodeURIComponent(directory)}`,
    );
    expect(init).toMatchObject({ redirect: 'error' });
    expect(new Headers(init?.headers).get('authorization')).toMatch(/^Basic /u);
  });

  it.each(['once', 'reject'] as const)('sends only the supported %s reply', async (reply) => {
    const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(Response.json(true)),
    );
    await replyToOpenCodePermission(
      {
        endpoint,
        directory,
        nativeSessionId: 'native_session_1',
        nativePermissionId: 'permission/1',
        reply,
        signal,
      },
      request,
    );
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(
      `http://127.0.0.1:41234/permission/permission%2F1/reply?directory=${encodeURIComponent(directory)}`,
    );
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ reply }) });
    expect(JSON.stringify(init)).not.toContain('always');
  });

  it('classifies definitive rejection separately from ambiguous delivery', async () => {
    const input = {
      endpoint,
      directory,
      nativeSessionId: 'native_session_1',
      nativePermissionId: 'permission_1',
      reply: 'once' as const,
      signal,
    };
    await expect(
      replyToOpenCodePermission(input, () => Promise.resolve(new Response('', { status: 400 }))),
    ).rejects.toMatchObject({ outcome: 'failed' });
    for (const response of [new Response('', { status: 500 }), Response.json(false)]) {
      await expect(
        replyToOpenCodePermission(input, () => Promise.resolve(response)),
      ).rejects.toMatchObject({ outcome: 'unknown' });
    }
    await expect(
      replyToOpenCodePermission(input, () => Promise.reject(new Error('reset'))),
    ).rejects.toBeInstanceOf(OpenCodeApprovalReplyError);
  });

  it('rejects malformed pending data rather than authorizing from it', async () => {
    await expect(
      listOpenCodePendingPermissions(
        { endpoint, directory, nativeSessionId: 'native_session_1', signal },
        () =>
          Promise.resolve(
            Response.json([
              {
                id: 'permission_1',
                sessionID: 'native_session_1',
                permission: 'read',
                patterns: [],
              },
            ]),
          ),
      ),
    ).rejects.toThrow(/Malformed/u);
  });
});
