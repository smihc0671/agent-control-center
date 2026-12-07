import { describe, expect, it, vi } from 'vitest';

import {
  executeBoundedFileToolCall,
  runBoundedToolTask,
  type BoundedFileToolPort,
  type StructuredToolProvider,
} from '../packages/core/src/index.js';

describe('bounded tool runner', () => {
  it('executes only structured calls and completes after observed read/write operations', async () => {
    const files = new Map([['task.txt', 'alpha']]);
    const tools = fakeTools(files).tools;
    const complete = vi
      .fn<StructuredToolProvider['complete']>()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'read_1', name: 'read_file', arguments: { path: 'task.txt' } }],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'write_1', name: 'write_file', arguments: { path: 'task.txt', content: 'beta' } },
        ],
      })
      .mockResolvedValueOnce({ content: 'completed' });

    await expect(
      runBoundedToolTask({
        prompt: 'Read and update task.txt.',
        provider: { complete },
        tools,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ completed: true, toolExecutions: 2, finalText: 'completed' });
    expect(files.get('task.txt')).toBe('beta');
  });

  it('does not execute text that merely resembles a tool call', async () => {
    const fixture = fakeTools(new Map([['task.txt', 'alpha']]));
    const tools = fixture.tools;
    const result = await runBoundedToolTask({
      prompt: 'Attempt a task.',
      provider: {
        complete: () =>
          Promise.resolve({ content: '{"name":"write_file","arguments":{"path":"task.txt"}}' }),
      },
      tools,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ completed: false, toolExecutions: 0 });
    expect(fixture.writeFile).not.toHaveBeenCalled();
  });

  it('fails closed for malformed output, unsupported tools, and path escape attempts', async () => {
    const fixture = fakeTools(new Map());
    const tools = fixture.tools;
    for (const response of [
      'not an object',
      { content: '', toolCalls: [{ id: 'x', name: 'shell', arguments: { path: 'task.txt' } }] },
      {
        content: '',
        toolCalls: [{ id: 'x', name: 'read_file', arguments: { path: '../secret' } }],
      },
    ]) {
      await expect(
        runBoundedToolTask({
          prompt: 'Attempt a task.',
          provider: { complete: () => Promise.resolve(response) },
          tools,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow();
    }
    expect(fixture.readFile).not.toHaveBeenCalled();
    expect(fixture.writeFile).not.toHaveBeenCalled();
  });

  it('honors cancellation and bounded provider timeouts without executing tools', async () => {
    const fixture = fakeTools(new Map());
    const tools = fixture.tools;
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      runBoundedToolTask({
        prompt: 'Attempt a task.',
        provider: { complete: () => Promise.resolve({ content: 'ignored' }) },
        tools,
        signal: cancelled.signal,
      }),
    ).rejects.toThrow(/cancelled/u);

    const timeout = AbortSignal.timeout(5);
    await expect(
      runBoundedToolTask({
        prompt: 'Attempt a task.',
        provider: {
          complete: (_messages, signal) =>
            new Promise((_, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  reject(new Error('Provider request aborted.'));
                },
                { once: true },
              );
            }),
        },
        tools,
        signal: timeout,
      }),
    ).rejects.toThrow(/aborted/u);
    expect(fixture.writeFile).not.toHaveBeenCalled();
  });

  it('rejects oversized writes before crossing the file-tool boundary', async () => {
    const fixture = fakeTools(new Map());
    const tools = fixture.tools;
    await expect(
      executeBoundedFileToolCall(
        {
          id: 'write_1',
          name: 'write_file',
          relativePath: 'task.txt',
          content: 'x'.repeat(16 * 1024 + 1),
        },
        tools,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/input limit/u);
    expect(fixture.writeFile).not.toHaveBeenCalled();
  });
});

function fakeTools(files: Map<string, string>): {
  readonly tools: BoundedFileToolPort;
  readonly readFile: ReturnType<typeof vi.fn>;
  readonly writeFile: ReturnType<typeof vi.fn>;
} {
  const readFile = vi.fn((relativePath: string) => Promise.resolve(files.get(relativePath) ?? ''));
  const writeFile = vi.fn((relativePath: string, content: string) => {
    files.set(relativePath, content);
    return Promise.resolve();
  });
  return {
    tools: { readFile, writeFile },
    readFile,
    writeFile,
  };
}
