import path from 'node:path';

export const boundedFileToolNames = ['read_file', 'write_file'] as const;
export type BoundedFileToolName = (typeof boundedFileToolNames)[number];

export interface BoundedFileToolCall {
  readonly id: string;
  readonly name: BoundedFileToolName;
  readonly relativePath: string;
  readonly content?: string;
}

export interface BoundedFileToolPort {
  readFile(relativePath: string, signal: AbortSignal): Promise<string>;
  writeFile(relativePath: string, content: string, signal: AbortSignal): Promise<void>;
}

export interface BoundedFileToolResult {
  readonly toolCallId: string;
  readonly name: BoundedFileToolName;
  readonly result: string;
}

export async function executeBoundedFileToolCall(
  call: BoundedFileToolCall,
  tools: BoundedFileToolPort,
  signal: AbortSignal,
): Promise<BoundedFileToolResult> {
  validateCall(call);
  if (signal.aborted) throw new Error('Bounded file tool call was cancelled.');
  if (call.name === 'read_file') {
    const value = await tools.readFile(call.relativePath, signal);
    if (Buffer.byteLength(value, 'utf8') > 16 * 1024) {
      throw new Error('Bounded file read exceeded the output limit.');
    }
    return { toolCallId: call.id, name: call.name, result: value };
  }
  if (call.content === undefined) throw new Error('Bounded file write content is missing.');
  await tools.writeFile(call.relativePath, call.content, signal);
  return { toolCallId: call.id, name: call.name, result: 'written' };
}

function validateCall(call: BoundedFileToolCall): void {
  if (call.id.length < 1 || call.id.length > 128 || !/^[A-Za-z0-9_-]+$/u.test(call.id)) {
    throw new Error('Bounded file tool call identity is invalid.');
  }
  if (!(boundedFileToolNames as readonly string[]).includes(call.name)) {
    throw new Error('Bounded file tool name is unsupported.');
  }
  if (!validRelativePath(call.relativePath)) {
    throw new Error('Bounded file tool path is invalid.');
  }
  if (call.content !== undefined && Buffer.byteLength(call.content, 'utf8') > 16 * 1024) {
    throw new Error('Bounded file write exceeded the input limit.');
  }
}

function validRelativePath(value: string): boolean {
  if (
    value.length < 1 ||
    value.length > 240 ||
    value.includes('\0') ||
    path.win32.isAbsolute(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    return false;
  }
  const normalized = value.replaceAll('\\', '/');
  const segments = normalized.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}
