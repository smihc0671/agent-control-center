import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import {
  abortOpenCodeSession,
  createOpenCodeSession,
  parseOpenCodeEventStream,
  reconcileOpenCodeSession,
  sendOpenCodePrompt,
} from '@agent-control-center/adapter-opencode';
import { describe, expect, it } from 'vitest';

const directory = String.raw`F:\Projects\Fixture`;
const username = 'user_1234567890123456';
const password = 'password_1234567890123456';
const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
const model = { providerId: 'omniroute', modelId: 'cx/gpt-5.6' };

describe('OpenCode adapter contract fixture', () => {
  it('composes create, prompt, SSE, reconciliation, and abort over authenticated loopback', async () => {
    const fixture = await startFixture();
    const endpoint = { port: fixture.port, username, password };
    const signal = new AbortController().signal;
    try {
      const session = await createOpenCodeSession({
        endpoint,
        directory,
        title: 'Contract fixture',
        model,
        signal,
      });
      const receipt = await sendOpenCodePrompt({
        endpoint,
        directory,
        nativeSessionId: session.id,
        text: 'Fixture prompt',
        model,
        signal,
      });
      expect(Number.isFinite(Date.parse(receipt.sentAt))).toBe(true);
      expect(Number.isFinite(Date.parse(receipt.acceptedAt))).toBe(true);

      const eventResponse = await fetch(
        `http://127.0.0.1:${String(fixture.port)}/event?directory=${encodeURIComponent(directory)}`,
        { headers: { authorization } },
      );
      if (eventResponse.body === null) throw new Error('Fixture SSE body is missing.');
      const events = [];
      for await (const event of parseOpenCodeEventStream(eventResponse.body, signal)) {
        events.push(event);
      }
      expect(events).toMatchObject([
        { type: 'session.status', state: 'waiting', known: true },
        { nativeType: 'fixture.future', known: false },
      ]);

      await expect(
        reconcileOpenCodeSession(
          { endpoint, directory, nativeSessionId: session.id, model, signal },
          fetch,
        ),
      ).resolves.toMatchObject({
        state: 'waiting_for_approval',
        observedModel: model,
        approvals: [
          {
            id: 'permission_1',
            action: 'read',
            resources: ['fixture.txt'],
            metadataPresent: false,
          },
        ],
      });
      await expect(
        abortOpenCodeSession({ endpoint, directory, nativeSessionId: session.id, signal }),
      ).resolves.toBeUndefined();
      expect(fixture.requests).toEqual([
        'POST /session',
        'POST /session/native_session_1/prompt_async',
        'GET /event',
        'GET /session/status',
        'GET /session/native_session_1/message',
        'GET /permission',
        'POST /session/native_session_1/abort',
      ]);
    } finally {
      await fixture.close();
    }
  });

  it('fails closed on unauthenticated and malformed fixture payloads', async () => {
    const fixture = await startFixture(true);
    const endpoint = { port: fixture.port, username, password };
    try {
      await expect(
        createOpenCodeSession({
          endpoint,
          directory,
          title: 'Malformed fixture',
          model,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ outcome: 'unknown' });
      await expect(
        fetch(`http://127.0.0.1:${String(fixture.port)}/event`, {
          headers: { authorization: 'Basic invalid' },
        }),
      ).resolves.toMatchObject({ status: 401 });
    } finally {
      await fixture.close();
    }
  });
});

async function startFixture(malformedCreate = false): Promise<{
  readonly port: number;
  readonly requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    void handleRequest(request, response, requests, malformedCreate);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Fixture address is invalid.');
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  requests: string[],
  malformedCreate: boolean,
): Promise<void> {
  if (request.headers.authorization !== authorization) {
    response.writeHead(401).end();
    return;
  }
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  requests.push(`${request.method ?? 'GET'} ${url.pathname}`);
  if (request.method === 'POST' && url.pathname === '/session') {
    const body = await readBody(request);
    if (malformedCreate) {
      json(response, { id: 'native_session_1', directory, model: { providerID: 'ollama' } });
      return;
    }
    expect(body).toMatchObject({
      model: { providerID: model.providerId, id: model.modelId },
      permission: [{ permission: '*', pattern: '*', action: 'deny' }],
    });
    json(response, {
      id: 'native_session_1',
      directory,
      model: { providerID: model.providerId, id: model.modelId },
    });
    return;
  }
  if (request.method === 'POST' && url.pathname.endsWith('/prompt_async')) {
    const body = await readBody(request);
    expect(body).toMatchObject({
      model: { providerID: model.providerId, modelID: model.modelId },
      parts: [{ type: 'text', text: 'Fixture prompt' }],
    });
    response.writeHead(204).end();
    return;
  }
  if (url.pathname === '/event') {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'native_session_1' } })}\n\n` +
        `data: ${JSON.stringify({ type: 'fixture.future', properties: {} })}\n\n`,
    );
    return;
  }
  if (url.pathname === '/session/status') {
    json(response, {});
    return;
  }
  if (url.pathname.endsWith('/message')) {
    json(response, [
      {
        info: {
          id: 'message_1',
          sessionID: 'native_session_1',
          role: 'assistant',
          providerID: model.providerId,
          modelID: model.modelId,
        },
      },
    ]);
    return;
  }
  if (url.pathname === '/permission') {
    json(response, [
      {
        id: 'permission_1',
        sessionID: 'native_session_1',
        permission: 'read',
        patterns: ['fixture.txt'],
      },
    ]);
    return;
  }
  if (request.method === 'POST' && url.pathname.endsWith('/abort')) {
    json(response, true);
    return;
  }
  response.writeHead(404).end();
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function json(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
