import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';

import {
  abortOpenCodeSession,
  createOpenCodeSession,
  listOpenCodePendingPermissions,
  parseOpenCodeEventStream,
  replyToOpenCodePermission,
  supportedOpenCodeVersion,
  waitForOpenCodeHealth,
  type OpenCodeMappedEvent,
} from '@agent-control-center/adapter-opencode';
import { WindowsJobProcess } from '@agent-control-center/platform-windows';
import { describe, expect, it } from 'vitest';

const enabled = process.env['ACC_OPENCODE_COMPATIBILITY'] === '1';
const executablePath = process.env['ACC_OPENCODE_EXECUTABLE'];
const expectedVersion = process.env['ACC_OPENCODE_EXPECTED_VERSION'] ?? supportedOpenCodeVersion;
const localDescribe = enabled ? describe : describe.skip;
const operationTimeoutMilliseconds = 30_000;

localDescribe('local OpenCode compatibility', () => {
  it('validates the installed runtime against production HTTP, event, permission, abort, and cleanup requirements', async () => {
    if (process.platform !== 'win32')
      throw new Error('Local OpenCode compatibility requires Windows.');
    if (executablePath === undefined) {
      throw new Error('ACC_OPENCODE_EXECUTABLE is required when compatibility is enabled.');
    }

    const fixtureRoot = await mkdtemp(path.resolve('.tmp', 'opencode-runtime-compat-'));
    const taskPath = path.join(fixtureRoot, 'task.txt');
    await writeFile(taskPath, 'compatibility fixture\n', { encoding: 'utf8', flag: 'wx' });
    const fakeProvider = await startFakeProvider();
    const port = await reservePort();
    const endpoint = {
      port,
      username: `acc-${randomBytes(12).toString('hex')}`,
      password: randomBytes(32).toString('base64url'),
    };
    const model = { providerId: 'accfake', modelId: 'compat-model' };
    const lifecycle = new AbortController();
    const events: OpenCodeMappedEvent[] = [];
    let eventTask: Promise<void> | undefined;
    let nativeSessionId: string | undefined;
    let processHandle: WindowsJobProcess | undefined;
    let cleanupVerified = false;

    try {
      expect(await exactVersion(executablePath)).toBe(expectedVersion);
      expect(['1.18.33', '1.18.34', '1.18.35']).toContain(expectedVersion);
      expect(supportedOpenCodeVersion).toBe('1.18.31');

      processHandle = WindowsJobProcess.launch({
        executablePath,
        arguments: ['serve', '--pure', '--hostname', '127.0.0.1', '--port', String(port)],
        workingDirectory: fixtureRoot,
        environment: {
          PATH: requiredEnvironment('PATH'),
          SystemRoot: requiredEnvironment('SystemRoot'),
          TEMP: requiredEnvironment('TEMP'),
          TMP: requiredEnvironment('TMP'),
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            share: 'disabled',
            plugin: [],
            provider: {
              accfake: {
                npm: '@ai-sdk/openai-compatible',
                name: 'ACC disposable fake provider',
                options: { baseURL: `http://127.0.0.1:${String(fakeProvider.port)}/v1` },
                models: { 'compat-model': { name: 'ACC compatibility model' } },
              },
            },
          }),
          OPENCODE_SERVER_USERNAME: endpoint.username,
          OPENCODE_SERVER_PASSWORD: endpoint.password,
        },
        runtimeNonce: randomBytes(24).toString('hex'),
      });
      expect(path.win32.normalize(processHandle.identity.executablePath).toLowerCase()).toBe(
        path.win32.normalize(executablePath).toLowerCase(),
      );

      await waitForOpenCodeHealth(endpoint, 15_000, lifecycle.signal);
      await expect(healthStatus(port)).resolves.toBe(401);
      await expect(healthStatus(port, 'Basic invalid')).resolves.toBe(401);
      await expect(healthStatus(port, authorization(endpoint))).resolves.toBe(200);

      const session = await createOpenCodeSession({
        endpoint,
        directory: fixtureRoot,
        title: `ACC OpenCode ${expectedVersion} compatibility`,
        model,
        permissionRules: [
          { permission: 'read', pattern: '*', action: 'ask' },
          { permission: 'bash', pattern: '*', action: 'deny' },
          { permission: 'edit', pattern: '*', action: 'deny' },
          { permission: 'external_directory', pattern: '*', action: 'deny' },
        ],
        signal: lifecycle.signal,
      });
      nativeSessionId = session.id;
      expect(path.win32.normalize(session.directory).toLowerCase()).toBe(
        path.win32.normalize(fixtureRoot).toLowerCase(),
      );
      expect(session.model).toEqual(model);

      const eventResponse = await fetch(
        `http://127.0.0.1:${String(port)}/event?directory=${encodeURIComponent(fixtureRoot)}`,
        {
          headers: { authorization: authorization(endpoint), accept: 'text/event-stream' },
          redirect: 'error',
          signal: lifecycle.signal,
        },
      );
      expect(eventResponse.status).toBe(200);
      if (eventResponse.body === null) throw new Error('OpenCode event stream body is missing.');
      eventTask = collectEvents(eventResponse.body, lifecycle.signal, events);

      await submitPrompt(endpoint, fixtureRoot, session.id, model, 'ACC_APPROVE_ONCE');
      const approve = await waitForPermission(endpoint, fixtureRoot, session.id, lifecycle.signal);
      expect(approve.action).toBe('read');
      expect(approve.resources).toHaveLength(1);
      await replyToOpenCodePermission({
        endpoint,
        directory: fixtureRoot,
        nativeSessionId: session.id,
        nativePermissionId: approve.nativeId,
        reply: 'once',
        signal: lifecycle.signal,
      });
      await waitForIdle(endpoint, fixtureRoot, session.id, lifecycle.signal);
      await waitFor(
        () =>
          events.some(
            (event) => event.type === 'message.updated' && event.payload['role'] === 'user',
          ) &&
          events.some(
            (event) => event.type === 'message.updated' && event.payload['role'] === 'assistant',
          ) &&
          events.some(
            (event) => event.type === 'session.status' && event.payload['status'] === 'busy',
          ) &&
          events.some(
            (event) => event.type === 'session.status' && event.payload['status'] === 'idle',
          ),
        'native user, assistant, busy, and idle events',
        lifecycle.signal,
      );
      const completedMessages = await listMessages(endpoint, fixtureRoot, session.id);
      expect(
        completedMessages.some(
          (message) => message.role === 'assistant' && message.text === 'COMPAT_DONE',
        ),
      ).toBe(true);
      expect(
        completedMessages.some(
          (message) => message.role === 'assistant' && sameModel(message.model, model),
        ),
      ).toBe(true);
      expect(completedMessages.every((message) => sameModel(message.model, model))).toBe(true);

      await submitPrompt(endpoint, fixtureRoot, session.id, model, 'ACC_REJECT');
      const rejected = await waitForPermission(endpoint, fixtureRoot, session.id, lifecycle.signal);
      expect(rejected.action).toBe('read');
      await replyToOpenCodePermission({
        endpoint,
        directory: fixtureRoot,
        nativeSessionId: session.id,
        nativePermissionId: rejected.nativeId,
        reply: 'reject',
        signal: lifecycle.signal,
      });
      await waitForIdle(endpoint, fixtureRoot, session.id, lifecycle.signal);

      await submitPrompt(endpoint, fixtureRoot, session.id, model, 'ACC_ABORT');
      await waitFor(
        () => fakeProvider.abortStarted(),
        'fake-provider abort stream',
        lifecycle.signal,
      );
      await expect(
        abortOpenCodeSession({
          endpoint,
          directory: fixtureRoot,
          nativeSessionId: session.id,
          signal: lifecycle.signal,
        }),
      ).resolves.toBeUndefined();
      await waitForIdle(endpoint, fixtureRoot, session.id, lifecycle.signal);

      await submitPrompt(endpoint, fixtureRoot, session.id, model, 'ACC_FAILURE');
      await waitFor(
        () => events.some((event) => event.nativeType === 'session.error'),
        'native session error event',
        lifecycle.signal,
      );
      await waitForIdle(endpoint, fixtureRoot, session.id, lifecycle.signal);
      const failedMessages = await listMessages(endpoint, fixtureRoot, session.id);
      expect(failedMessages.some((message) => message.role === 'assistant')).toBe(true);

      await waitFor(
        () =>
          events.some((event) => event.nativeType === 'permission.asked') &&
          events.some((event) => event.nativeType === 'permission.replied') &&
          events.some((event) => event.nativeType === 'message.part.updated'),
        'required structured OpenCode events',
        lifecycle.signal,
      );
      expect(await readFile(taskPath, 'utf8')).toBe('compatibility fixture\n');
      expect(fakeProvider.requestCount()).toBeGreaterThanOrEqual(4);
      await expect(deleteSession(endpoint, fixtureRoot, session.id)).resolves.toBe(true);
      nativeSessionId = undefined;
    } finally {
      if (nativeSessionId !== undefined) {
        await deleteSession(endpoint, fixtureRoot, nativeSessionId).catch(() => undefined);
      }
      lifecycle.abort();
      await eventTask?.catch(() => undefined);
      await fakeProvider.close();
      if (processHandle !== undefined) {
        cleanupVerified = await processHandle.terminate(10_000);
        if (cleanupVerified) processHandle.releaseAfterExit();
      }
      await rm(fixtureRoot, { recursive: true, force: true });
    }

    expect(cleanupVerified).toBe(true);
    await expect(readFile(taskPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);
});

async function exactVersion(executable: string): Promise<string> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ['--version'],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true, maxBuffer: 16 * 1024 },
      (error, stdout) => {
        if (error === null) resolve(stdout.trim());
        else reject(error instanceof Error ? error : new Error('OpenCode version probe failed.'));
      },
    );
  });
}

function authorization(endpoint: { readonly username: string; readonly password: string }): string {
  return `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password}`, 'utf8').toString('base64')}`;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0 || value.includes('\0')) {
    throw new Error(`Required runtime environment ${name} is unavailable.`);
  }
  return value;
}

async function healthStatus(port: number, auth?: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${String(port)}/global/health`, {
    headers: auth === undefined ? {} : { authorization: auth },
    redirect: 'error',
    signal: AbortSignal.timeout(3_000),
  });
  return response.status;
}

async function submitPrompt(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  model: { readonly providerId: string; readonly modelId: string },
  text: string,
): Promise<void> {
  const response = await fetch(
    `http://127.0.0.1:${String(endpoint.port)}/session/${encodeURIComponent(sessionId)}/prompt_async?directory=${encodeURIComponent(directory)}`,
    {
      method: 'POST',
      headers: { authorization: authorization(endpoint), 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { providerID: model.providerId, modelID: model.modelId },
        parts: [{ type: 'text', text }],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status !== 204) throw new Error('OpenCode rejected the compatibility prompt.');
}

async function waitForPermission(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const permissions = await listOpenCodePendingPermissions({
        endpoint,
        directory,
        nativeSessionId: sessionId,
        signal,
      });
      return permissions[0];
    },
    'native permission request',
    signal,
  );
}

async function waitForStatus(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  expected: 'busy' | 'idle',
  signal: AbortSignal,
): Promise<void> {
  await waitFor(
    async () => {
      const response = await fetch(
        `http://127.0.0.1:${String(endpoint.port)}/session/status?directory=${encodeURIComponent(directory)}`,
        {
          headers: { authorization: authorization(endpoint), accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        },
      );
      if (!response.ok) return false;
      const statuses = (await response.json()) as Record<string, { readonly type?: string }>;
      const status = statuses[sessionId]?.type ?? 'idle';
      return status === expected;
    },
    `session status ${expected}`,
    signal,
  );
}

async function waitForIdle(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  await waitForStatus(endpoint, directory, sessionId, 'idle', signal);
}

async function deleteSession(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
): Promise<boolean> {
  const response = await fetch(
    `http://127.0.0.1:${String(endpoint.port)}/session/${encodeURIComponent(sessionId)}?directory=${encodeURIComponent(directory)}`,
    {
      method: 'DELETE',
      headers: { authorization: authorization(endpoint) },
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    },
  );
  if (!response.ok) throw new Error('OpenCode rejected compatibility session deletion.');
  return (await response.json()) === true;
}

interface CompatibilityMessage {
  readonly role: string;
  readonly text?: string;
  readonly model?: { readonly providerId: string; readonly modelId: string };
}

async function listMessages(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
): Promise<readonly CompatibilityMessage[]> {
  const response = await fetch(
    `http://127.0.0.1:${String(endpoint.port)}/session/${encodeURIComponent(sessionId)}/message?directory=${encodeURIComponent(directory)}`,
    {
      headers: { authorization: authorization(endpoint), accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!response.ok) throw new Error('OpenCode compatibility message query failed.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 512 * 1024)
    throw new Error('OpenCode message response exceeded its limit.');
  const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)) as unknown;
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('OpenCode compatibility message history is invalid.');
  }
  return value.map((message) => {
    const candidate = record(message);
    const info = record(candidate?.['info']);
    const role = info?.['role'];
    if (typeof role !== 'string') throw new Error('OpenCode message role is invalid.');
    if (info === undefined) throw new Error('OpenCode message metadata is invalid.');
    const providerId = info['providerID'];
    const modelId = info['modelID'];
    const parts = candidate?.['parts'];
    const text = Array.isArray(parts)
      ? parts
          .map((part) => {
            const value = record(part);
            return value?.['type'] === 'text' && typeof value['text'] === 'string'
              ? value['text']
              : '';
          })
          .join('')
      : '';
    return {
      role,
      ...(text.length === 0 ? {} : { text }),
      ...(typeof providerId === 'string' && typeof modelId === 'string'
        ? { model: { providerId, modelId } }
        : {}),
    };
  });
}

function sameModel(
  actual: { readonly providerId: string; readonly modelId: string } | undefined,
  expected: { readonly providerId: string; readonly modelId: string },
): boolean {
  return (
    actual === undefined ||
    (actual.providerId === expected.providerId && actual.modelId === expected.modelId)
  );
}

async function collectEvents(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  events: OpenCodeMappedEvent[],
): Promise<void> {
  for await (const event of parseOpenCodeEventStream(stream, signal)) {
    if (events.length < 500) events.push(event);
  }
}

async function waitFor<T>(
  check: () => T | false | undefined | Promise<T | false | undefined>,
  description: string,
  signal: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + operationTimeoutMilliseconds;
  while (!signal.aborted && Date.now() < deadline) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function reservePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Could not reserve a port.');
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  return address.port;
}

async function startFakeProvider(): Promise<{
  readonly port: number;
  requestCount(): number;
  abortStarted(): boolean;
  close(): Promise<void>;
}> {
  let requests = 0;
  let abortStarted = false;
  const openResponses = new Set<ServerResponse>();
  const server = createHttpServer((request, response) => {
    openResponses.add(response);
    response.once('close', () => {
      openResponses.delete(response);
    });
    void handleFakeProviderRequest(
      request,
      response,
      () => {
        requests += 1;
      },
      () => {
        abortStarted = true;
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Fake provider address failed.');
  return {
    port: address.port,
    requestCount: () => requests,
    abortStarted: () => abortStarted,
    close: async () => {
      for (const response of openResponses) response.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    },
  };
}

async function handleFakeProviderRequest(
  request: IncomingMessage,
  response: ServerResponse,
  count: () => void,
  markAbortStarted: () => void,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (request.method === 'GET' && url.pathname === '/v1/models') {
    json(response, { object: 'list', data: [{ id: 'compat-model', object: 'model' }] });
    return;
  }
  if (request.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  count();
  const body = await readRequestJson(request);
  const messages: unknown[] = Array.isArray(body['messages']) ? body['messages'] : [];
  let latestUserPrompt: unknown;
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (record(message)?.['role'] === 'user') {
      latestUserPrompt = message;
      latestUserIndex = index;
      break;
    }
  }
  const requestedOperation = operationMarker(messageText(latestUserPrompt));
  if (requestedOperation === 'ACC_FAILURE') {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          message: 'ACC compatibility fixture failure',
          type: 'authentication_error',
          code: 'invalid_api_key',
        },
      }),
    );
    return;
  }
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  if (requestedOperation === 'ACC_ABORT') {
    markAbortStarted();
    response.write(openAiChunk({ role: 'assistant', content: '' }, null));
    return;
  }
  if (hasToolResult(messages.slice(latestUserIndex + 1))) {
    response.write(openAiChunk({ role: 'assistant', content: 'COMPAT_DONE' }, null));
    response.write(openAiChunk({}, 'stop'));
    response.end('data: [DONE]\n\n');
    return;
  }
  response.write(
    openAiChunk(
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${randomBytes(8).toString('hex')}`,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ filePath: 'task.txt' }) },
          },
        ],
      },
      null,
    ),
  );
  response.write(openAiChunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

function operationMarker(
  value: string,
): 'ACC_APPROVE_ONCE' | 'ACC_REJECT' | 'ACC_ABORT' | 'ACC_FAILURE' | undefined {
  if (value.includes('ACC_FAILURE')) return 'ACC_FAILURE';
  if (value.includes('ACC_ABORT')) return 'ACC_ABORT';
  if (value.includes('ACC_REJECT')) return 'ACC_REJECT';
  if (value.includes('ACC_APPROVE_ONCE')) return 'ACC_APPROVE_ONCE';
  return undefined;
}

function hasToolResult(messages: readonly unknown[]): boolean {
  for (const message of messages) {
    const candidate = record(message);
    if (candidate?.['role'] === 'tool') return true;
    const content = candidate?.['content'];
    if (
      Array.isArray(content) &&
      content.some((part) => {
        const type = record(part)?.['type'];
        return type === 'tool-result' || type === 'tool_result';
      })
    ) {
      return true;
    }
  }
  return false;
}

function messageText(value: unknown): string {
  const content = record(value)?.['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const candidate = record(part);
      return candidate?.['type'] === 'text' && typeof candidate['text'] === 'string'
        ? candidate['text']
        : '';
    })
    .join('\n');
}

function openAiChunk(
  delta: Readonly<Record<string, unknown>>,
  finishReason: string | null,
): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-acc-compat',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'compat-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk as Uint8Array);
    bytes += value.byteLength;
    if (bytes > 512 * 1024) throw new Error('Fake provider request exceeded its limit.');
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function json(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
