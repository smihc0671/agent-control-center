import {
  executeBoundedFileToolCall,
  type BoundedFileToolCall,
  type BoundedFileToolPort,
} from './bounded-file-tools.js';

export interface StructuredToolMessage {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: readonly BoundedFileToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: BoundedFileToolCall['name'];
}

export interface StructuredToolProvider {
  complete(messages: readonly StructuredToolMessage[], signal: AbortSignal): Promise<unknown>;
}

export interface BoundedToolRunResult {
  readonly completed: boolean;
  readonly toolExecutions: number;
  readonly finalText: string;
}

export async function runBoundedToolTask(options: {
  readonly prompt: string;
  readonly provider: StructuredToolProvider;
  readonly tools: BoundedFileToolPort;
  readonly signal: AbortSignal;
  readonly maximumSteps?: number;
}): Promise<BoundedToolRunResult> {
  if (options.prompt.length < 1 || options.prompt.length > 4_000 || options.prompt.includes('\0')) {
    throw new Error('Bounded tool task prompt is invalid.');
  }
  const maximumSteps = options.maximumSteps ?? 6;
  if (!Number.isSafeInteger(maximumSteps) || maximumSteps < 1 || maximumSteps > 8) {
    throw new Error('Bounded tool task step limit is invalid.');
  }
  const messages: StructuredToolMessage[] = [{ role: 'user', content: options.prompt }];
  let toolExecutions = 0;
  for (let step = 0; step < maximumSteps; step += 1) {
    if (options.signal.aborted) throw new Error('Bounded tool task was cancelled.');
    const response = parseResponse(await options.provider.complete(messages, options.signal));
    messages.push(response);
    if (response.toolCalls === undefined || response.toolCalls.length === 0) {
      return { completed: toolExecutions > 0, toolExecutions, finalText: response.content };
    }
    for (const call of response.toolCalls) {
      if (toolExecutions >= 4) throw new Error('Bounded tool task exceeded its tool-call limit.');
      const result = await executeBoundedFileToolCall(call, options.tools, options.signal);
      toolExecutions += 1;
      messages.push({
        role: 'tool',
        content: result.result,
        toolCallId: result.toolCallId,
        toolName: result.name,
      });
    }
  }
  throw new Error('Bounded tool task exceeded its step limit.');
}

function parseResponse(value: unknown): StructuredToolMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Structured tool provider response is invalid.');
  }
  const record = value as Readonly<Record<string, unknown>>;
  const content = record['content'];
  const toolCalls = record['toolCalls'];
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 16 * 1024) {
    throw new Error('Structured tool provider content is invalid.');
  }
  if (toolCalls === undefined) return { role: 'assistant', content };
  if (!Array.isArray(toolCalls) || toolCalls.length > 4) {
    throw new Error('Structured tool provider calls are invalid.');
  }
  return {
    role: 'assistant',
    content,
    toolCalls: toolCalls.map(parseToolCall),
  };
}

function parseToolCall(value: unknown): BoundedFileToolCall {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Structured tool call is invalid.');
  }
  const record = value as Readonly<Record<string, unknown>>;
  const id = record['id'];
  const name = record['name'];
  const argumentsValue = record['arguments'];
  if (
    typeof id !== 'string' ||
    (name !== 'read_file' && name !== 'write_file') ||
    typeof argumentsValue !== 'object' ||
    argumentsValue === null ||
    Array.isArray(argumentsValue)
  ) {
    throw new Error('Structured tool call schema is invalid.');
  }
  const argumentsRecord = argumentsValue as Readonly<Record<string, unknown>>;
  const relativePath = argumentsRecord['path'];
  const content = argumentsRecord['content'];
  if (typeof relativePath !== 'string' || (content !== undefined && typeof content !== 'string')) {
    throw new Error('Structured tool call arguments are invalid.');
  }
  return {
    id,
    name,
    relativePath,
    ...(typeof content === 'string' ? { content } : {}),
  };
}
