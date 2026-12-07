import { describe, expect, it, vi } from 'vitest';

import { connectOpenCodeEventStream } from '@agent-control-center/adapter-opencode';

const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};
const directory = String.raw`F:\Projects\Fixture`;

describe('connectOpenCodeEventStream', () => {
  it('uses the fixed authenticated loopback event route and exposes parsed events', async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new Response(
          'data: {"type":"message.part.updated","properties":{"part":{"type":"tool","sessionID":"native_1","tool":"read","state":{"status":"running"}}}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        ),
      ),
    );
    const connection = await connectOpenCodeEventStream(
      { endpoint, directory, signal: new AbortController().signal },
      request,
    );
    const events: unknown[] = [];
    for await (const event of connection.events) events.push(event);

    expect(request).toHaveBeenCalledWith(
      `http://127.0.0.1:${String(endpoint.port)}/event?directory=${encodeURIComponent(directory)}`,
      expect.objectContaining({
        headers: {
          authorization: `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password}`).toString('base64')}`,
          accept: 'text/event-stream',
        },
        redirect: 'error',
        signal: expect.any(AbortSignal) as unknown,
      }),
    );
    expect(events).toMatchObject([
      { type: 'tool.started', sessionId: 'native_1', payload: { toolName: 'read' } },
    ]);
    connection.close();
  });

  it('rejects non-SSE responses without exposing response content', async () => {
    await expect(
      connectOpenCodeEventStream(
        { endpoint, directory, signal: new AbortController().signal },
        () =>
          Promise.resolve(
            new Response('sensitive upstream body', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          ),
      ),
    ).rejects.toThrow('OpenCode event stream connection failed.');
  });
});
