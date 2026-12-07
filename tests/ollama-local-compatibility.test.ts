import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  runBoundedToolTask,
  type BoundedFileToolPort,
  type StructuredToolMessage,
  type StructuredToolProvider,
} from '@agent-control-center/core';
import { describe, expect, it } from 'vitest';

const enabled = process.env['ACC_OLLAMA_COMPATIBILITY'] === '1';
const expectedModel = process.env['ACC_OLLAMA_MODEL'];
const expectedDigest = process.env['ACC_OLLAMA_DIGEST'];
const localDescribe = enabled ? describe : describe.skip;
const endpoint = 'http://127.0.0.1:11434';
const contextLimit = 4_096;

localDescribe('local Ollama compatibility', () => {
  it('rejects text-like tool output and unloads after the mandatory task gate fails', async () => {
    if (process.platform !== 'win32')
      throw new Error('Local Ollama compatibility requires Windows.');
    if (expectedModel === undefined || expectedDigest === undefined) {
      throw new Error(
        'ACC_OLLAMA_MODEL and ACC_OLLAMA_DIGEST are required when compatibility is enabled.',
      );
    }
    const fixtureRoot = await mkdtemp(path.resolve('.tmp', 'ollama-compat-'));
    const taskPath = path.join(fixtureRoot, 'task.txt');
    await writeFile(taskPath, 'alpha\n', { encoding: 'utf8', flag: 'wx' });
    const tools = isolatedTools(fixtureRoot);
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(120_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    try {
      const discovery: OllamaDiscovery = await discoverModel(expectedModel, expectedDigest, signal);
      expect(discovery).toMatchObject({
        model: expectedModel,
        digest: expectedDigest,
        contextLength: 32_768,
      });
      expect(discovery.capabilities).toEqual(expect.arrayContaining(['completion', 'tools']));

      const result = await runBoundedToolTask({
        prompt:
          'Use native tools, not JSON text. Read task.txt, replace its entire content with exactly beta followed by a newline, read it again to verify the edit, then respond with exactly PASS.',
        provider: ollamaProvider(expectedModel, [readToolDefinition, writeToolDefinition]),
        tools,
        signal,
        maximumSteps: 6,
      });
      expect(result).toMatchObject({ completed: false, toolExecutions: 0 });
      expect(result.finalText).toMatch(/"name"\s*:\s*"(?:read_file|write_file)"/u);
      expect(await readFile(taskPath, 'utf8')).toBe('alpha\n');
    } finally {
      controller.abort();
      try {
        await unloadModel(expectedModel);
      } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    }

    await expect(waitForUnloaded(expectedModel)).resolves.toBeUndefined();
  }, 150_000);
});

interface OllamaDiscovery {
  readonly model: string;
  readonly digest: string;
  readonly contextLength: number;
  readonly capabilities: readonly string[];
}

async function discoverModel(
  model: string,
  digest: string,
  signal: AbortSignal,
): Promise<OllamaDiscovery> {
  const tags = await requestJson('/api/tags', { method: 'GET', signal }, 512 * 1024);
  const tagRecord = asRecord(tags);
  const models = tagRecord?.['models'];
  if (!Array.isArray(models) || models.length > 100)
    throw new Error('Ollama model list is invalid.');
  const modelValues: unknown[] = models;
  const exact: unknown = modelValues.find((item: unknown) => asRecord(item)?.['name'] === model);
  if (
    exact === undefined ||
    asRecord(exact)?.['model'] !== model ||
    asRecord(exact)?.['digest'] !== digest ||
    !/^[a-f0-9]{64}$/u.test(digest)
  ) {
    throw new Error('Configured Ollama model identity is unavailable.');
  }
  const shown = asRecord(
    await requestJson(
      '/api/show',
      { method: 'POST', signal, body: JSON.stringify({ model }) },
      128 * 1024,
    ),
  );
  const capabilities = shown?.['capabilities'];
  const modelInfo = asRecord(shown?.['model_info']);
  const contextLength: unknown = modelInfo?.['qwen2.context_length'];
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((capability) => typeof capability !== 'string') ||
    typeof contextLength !== 'number' ||
    !Number.isSafeInteger(contextLength) ||
    contextLength < contextLimit
  ) {
    throw new Error('Ollama model capabilities are incomplete.');
  }
  return { model, digest, contextLength, capabilities: capabilities as string[] };
}

function ollamaProvider(
  model: string,
  tools: readonly Readonly<Record<string, unknown>>[],
): StructuredToolProvider {
  return {
    complete: async (messages, signal) => {
      const value = asRecord(
        await requestJson(
          '/api/chat',
          {
            method: 'POST',
            signal,
            body: JSON.stringify({
              model,
              stream: false,
              keep_alive: '2m',
              options: { num_ctx: contextLimit, temperature: 0 },
              messages: messages.map(toOllamaMessage),
              tools,
            }),
          },
          256 * 1024,
        ),
      );
      if (value?.['model'] !== model) throw new Error('Ollama response model identity mismatch.');
      const message = asRecord(value['message']);
      if (message?.['role'] !== 'assistant' || typeof message['content'] !== 'string') {
        throw new Error('Ollama assistant response is invalid.');
      }
      const nativeCalls = message['tool_calls'];
      if (nativeCalls === undefined) return { content: message['content'] };
      if (!Array.isArray(nativeCalls) || nativeCalls.length > 4) {
        throw new Error('Ollama structured tool calls are invalid.');
      }
      return {
        content: message['content'],
        toolCalls: nativeCalls.map((call, index) => mapToolCall(call, index)),
      };
    },
  };
}

function toOllamaMessage(message: StructuredToolMessage): Readonly<Record<string, unknown>> {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, tool_name: message.toolName };
  }
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCalls === undefined
      ? {}
      : {
          tool_calls: message.toolCalls.map((call) => ({
            function: {
              name: call.name,
              arguments: {
                path: call.relativePath,
                ...(call.content === undefined ? {} : { content: call.content }),
              },
            },
          })),
        }),
  };
}

function mapToolCall(value: unknown, index: number): Readonly<Record<string, unknown>> {
  const call = asRecord(value);
  const functionValue = asRecord(call?.['function']);
  if (functionValue === undefined) throw new Error('Ollama tool call function is invalid.');
  return {
    id: `ollama_${String(index)}`,
    name: functionValue['name'],
    arguments: functionValue['arguments'],
  };
}

function isolatedTools(root: string): BoundedFileToolPort {
  return {
    readFile: async (relativePath, signal) => {
      if (signal.aborted) throw new Error('Fixture read was cancelled.');
      return readFile(containedPath(root, relativePath), 'utf8');
    },
    writeFile: async (relativePath, content, signal) => {
      if (signal.aborted) throw new Error('Fixture write was cancelled.');
      await writeFile(containedPath(root, relativePath), content, { encoding: 'utf8', flag: 'r+' });
    },
  };
}

function containedPath(root: string, relativePath: string): string {
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Fixture path escaped the disposable root.');
  }
  return resolved;
}

async function unloadModel(model: string): Promise<void> {
  await requestJson(
    '/api/generate',
    {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ model, keep_alive: 0 }),
    },
    64 * 1024,
  );
}

async function runningModels(): Promise<string[]> {
  const value = asRecord(
    await requestJson('/api/ps', { method: 'GET', signal: AbortSignal.timeout(5_000) }, 64 * 1024),
  );
  const models = value?.['models'];
  if (!Array.isArray(models)) throw new Error('Ollama running-model response is invalid.');
  return models.flatMap((model) => {
    const name = asRecord(model)?.['name'];
    return typeof name === 'string' ? [name] : [];
  });
}

async function waitForUnloaded(model: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!(await runningModels()).includes(model)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Ollama model remained loaded after the bounded unload request.');
}

async function requestJson(
  requestPath: string,
  init: { readonly method: 'GET' | 'POST'; readonly signal: AbortSignal; readonly body?: string },
  maximumBytes: number,
): Promise<unknown> {
  const response = await fetch(`${endpoint}${requestPath}`, {
    method: init.method,
    redirect: 'error',
    signal: init.signal,
    headers: {
      Accept: 'application/json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('Ollama returned an invalid HTTP response.');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximumBytes) throw new Error('Ollama response exceeded its size limit.');
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)) as unknown;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

const readToolDefinition: Readonly<Record<string, unknown>> = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read one UTF-8 file in the isolated fixture.',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string', enum: ['task.txt'] } },
    },
  },
};
const writeToolDefinition: Readonly<Record<string, unknown>> = {
  type: 'function',
  function: {
    name: 'write_file',
    description: 'Replace one UTF-8 file in the isolated fixture.',
    parameters: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', enum: ['task.txt'] },
        content: { type: 'string', maxLength: 16_384 },
      },
    },
  },
};
