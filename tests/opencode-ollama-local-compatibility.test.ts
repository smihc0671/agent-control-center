import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';

import {
  abortOpenCodeSession,
  createOpenCodeSession,
  waitForOpenCodeHealth,
} from '@agent-control-center/adapter-opencode';
import { WindowsJobProcess } from '@agent-control-center/platform-windows';
import { describe, expect, it } from 'vitest';

const enabled = process.env['ACC_OPENCODE_OLLAMA_COMPATIBILITY'] === '1';
const executablePath = process.env['ACC_OPENCODE_EXECUTABLE'];
const expectedModel = process.env['ACC_OLLAMA_MODEL'];
const expectedDigest = process.env['ACC_OLLAMA_DIGEST'];
const localDescribe = enabled ? describe : describe.skip;
const ollamaEndpoint = 'http://127.0.0.1:11434';
const operationTimeoutMilliseconds = 120_000;

localDescribe('OpenCode Ollama local compatibility', () => {
  it('performs one isolated read-edit-verify task using genuine structured OpenCode tools', async () => {
    if (process.platform !== 'win32')
      throw new Error('OpenCode/Ollama compatibility requires Windows.');
    if (
      executablePath === undefined ||
      expectedModel === undefined ||
      expectedDigest === undefined
    ) {
      throw new Error(
        'ACC_OPENCODE_EXECUTABLE, ACC_OLLAMA_MODEL, and ACC_OLLAMA_DIGEST are required.',
      );
    }

    const fixtureRoot = await mkdtemp(path.resolve('.tmp', 'opencode-ollama-compat-'));
    const taskPath = path.join(fixtureRoot, 'task.txt');
    await writeFile(taskPath, 'alpha\n', { encoding: 'utf8', flag: 'wx' });
    const endpoint = {
      port: await reservePort(),
      username: `acc-${randomBytes(12).toString('hex')}`,
      password: randomBytes(32).toString('base64url'),
    };
    const model = { providerId: 'ollama', modelId: expectedModel };
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(operationTimeoutMilliseconds);
    const signal = AbortSignal.any([controller.signal, deadline]);
    let nativeSessionId: string | undefined;
    let processHandle: WindowsJobProcess | undefined;
    let cleanupVerified = false;

    try {
      await expect(
        discoverInstalledModel(expectedModel, expectedDigest, signal),
      ).resolves.toBeUndefined();
      processHandle = WindowsJobProcess.launch({
        executablePath,
        arguments: ['serve', '--pure', '--hostname', '127.0.0.1', '--port', String(endpoint.port)],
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
              ollama: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Ollama compatibility',
                options: { baseURL: `${ollamaEndpoint}/v1` },
                models: {
                  [expectedModel]: {
                    name: expectedModel,
                    limit: { context: 32_768, output: 4_096 },
                  },
                },
              },
            },
          }),
          OPENCODE_SERVER_USERNAME: endpoint.username,
          OPENCODE_SERVER_PASSWORD: endpoint.password,
        },
        runtimeNonce: randomBytes(24).toString('hex'),
      });
      await waitForOpenCodeHealth(endpoint, 15_000, signal);
      const session = await createOpenCodeSession({
        endpoint,
        directory: fixtureRoot,
        title: 'ACC bounded OpenCode Ollama test',
        model,
        permissionRules: [
          { permission: '*', pattern: '*', action: 'deny' },
          { permission: 'read', pattern: '*task.txt', action: 'allow' },
          { permission: 'edit', pattern: '*task.txt', action: 'allow' },
          { permission: 'write', pattern: '*task.txt', action: 'allow' },
          { permission: 'external_directory', pattern: '*', action: 'deny' },
        ],
        signal,
      });
      nativeSessionId = session.id;

      await submitPrompt(
        endpoint,
        fixtureRoot,
        session.id,
        model,
        'Use native OpenCode tools, not tool-like text. Read task.txt, replace its entire content with exactly beta followed by a newline, read task.txt again to verify the edit, then respond with exactly PASS. Do not access any other path or use shell commands.',
        signal,
      );
      await waitForIdle(endpoint, fixtureRoot, session.id, signal);
      const toolParts = await listToolParts(endpoint, fixtureRoot, session.id, signal);

      expect(toolParts.length).toBeGreaterThanOrEqual(3);
      expect(
        toolParts.filter((part) => part.tool === 'read' && part.status === 'completed'),
      ).toHaveLength(2);
      expect(
        toolParts.some(
          (part) => (part.tool === 'edit' || part.tool === 'write') && part.status === 'completed',
        ),
      ).toBe(true);
      expect(toolParts.every((part) => part.status === 'completed')).toBe(true);
      expect(await readFile(taskPath, 'utf8')).toBe('beta\n');
    } finally {
      controller.abort();
      if (nativeSessionId !== undefined) {
        await abortOpenCodeSession({
          endpoint,
          directory: fixtureRoot,
          nativeSessionId,
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
        await deleteSession(endpoint, fixtureRoot, nativeSessionId).catch(() => undefined);
      }
      try {
        await unloadModel(expectedModel);
      } finally {
        if (processHandle !== undefined) {
          cleanupVerified = await processHandle.terminate(10_000);
          if (cleanupVerified) processHandle.releaseAfterExit();
        }
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    }

    expect(cleanupVerified).toBe(true);
    await expect(waitForUnloaded(expectedModel)).resolves.toBeUndefined();
    await expect(readFile(taskPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }, 150_000);
});

interface ToolPartSummary {
  readonly tool: string;
  readonly status: string;
}

async function discoverInstalledModel(
  model: string,
  digest: string,
  signal: AbortSignal,
): Promise<void> {
  const tags = record(await ollamaJson('/api/tags', { method: 'GET', signal }, 512 * 1024));
  const models = tags?.['models'];
  if (!Array.isArray(models) || models.length > 100)
    throw new Error('Ollama model list is invalid.');
  let exact: unknown;
  for (const value of models) {
    if (record(value)?.['name'] === model) {
      exact = value;
      break;
    }
  }
  if (
    exact === undefined ||
    record(exact)?.['model'] !== model ||
    record(exact)?.['digest'] !== digest ||
    !/^[a-f0-9]{64}$/u.test(digest)
  ) {
    throw new Error('Configured Ollama model identity is unavailable.');
  }
}

async function submitPrompt(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  model: { readonly providerId: string; readonly modelId: string },
  text: string,
  signal: AbortSignal,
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
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    },
  );
  if (response.status !== 204) throw new Error('OpenCode rejected the local compatibility prompt.');
}

async function waitForIdle(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  let observedBusy = false;
  const deadline = Date.now() + operationTimeoutMilliseconds;
  while (!signal.aborted && Date.now() < deadline) {
    const statuses = record(await openCodeJson(endpoint, `/session/status`, directory, signal));
    const status = record(statuses?.[sessionId])?.['type'];
    if (status === 'busy' || status === 'retry') observedBusy = true;
    if (observedBusy && (status === undefined || status === 'idle')) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Timed out waiting for the bounded OpenCode/Ollama task.');
}

async function listToolParts(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<ToolPartSummary[]> {
  const value = await openCodeJson(
    endpoint,
    `/session/${encodeURIComponent(sessionId)}/message`,
    directory,
    signal,
  );
  if (!Array.isArray(value) || value.length > 100)
    throw new Error('OpenCode message history is invalid.');
  return value.flatMap((message) => {
    const parts = record(message)?.['parts'];
    if (!Array.isArray(parts) || parts.length > 100) return [];
    return parts.flatMap((part): ToolPartSummary[] => {
      const candidate = record(part);
      const state = record(candidate?.['state']);
      const tool = candidate?.['tool'];
      const status = state?.['status'];
      return candidate?.['type'] === 'tool' &&
        typeof tool === 'string' &&
        typeof status === 'string'
        ? [{ tool, status }]
        : [];
    });
  });
}

async function openCodeJson(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  requestPath: string,
  directory: string,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(
    `http://127.0.0.1:${String(endpoint.port)}${requestPath}?directory=${encodeURIComponent(directory)}`,
    {
      headers: { authorization: authorization(endpoint), accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    },
  );
  if (!response.ok) throw new Error('OpenCode compatibility query failed.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 512 * 1024) throw new Error('OpenCode response exceeded its limit.');
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)) as unknown;
}

async function deleteSession(
  endpoint: { readonly port: number; readonly username: string; readonly password: string },
  directory: string,
  sessionId: string,
): Promise<void> {
  await fetch(
    `http://127.0.0.1:${String(endpoint.port)}/session/${encodeURIComponent(sessionId)}?directory=${encodeURIComponent(directory)}`,
    {
      method: 'DELETE',
      headers: { authorization: authorization(endpoint) },
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    },
  );
}

async function unloadModel(model: string): Promise<void> {
  await ollamaJson(
    '/api/generate',
    {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ model, keep_alive: 0 }),
    },
    64 * 1024,
  );
}

async function waitForUnloaded(model: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const value = record(
      await ollamaJson('/api/ps', { method: 'GET', signal: AbortSignal.timeout(5_000) }, 64 * 1024),
    );
    const models = value?.['models'];
    if (!Array.isArray(models)) throw new Error('Ollama running-model response is invalid.');
    if (!models.some((candidate) => record(candidate)?.['name'] === model)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Ollama model remained loaded after cleanup.');
}

async function ollamaJson(
  requestPath: string,
  init: { readonly method: 'GET' | 'POST'; readonly signal: AbortSignal; readonly body?: string },
  maximumBytes: number,
): Promise<unknown> {
  const response = await fetch(`${ollamaEndpoint}${requestPath}`, {
    method: init.method,
    redirect: 'error',
    signal: init.signal,
    headers: {
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('Ollama returned an invalid HTTP response.');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximumBytes) throw new Error('Ollama response exceeded its limit.');
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)) as unknown;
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

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

async function reservePort(): Promise<number> {
  const server = createServer();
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
