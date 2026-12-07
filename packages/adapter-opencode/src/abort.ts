import path from 'node:path';

import type { OpenCodeEndpoint } from './health.js';

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const maximumResponseBytes = 1024;

export async function abortOpenCodeSession(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly nativeSessionId: string;
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<void> {
  validateInput(input);
  const authorization = `Basic ${Buffer.from(`${input.endpoint.username}:${input.endpoint.password}`).toString('base64')}`;
  const response = await request(
    `http://127.0.0.1:${String(input.endpoint.port)}/session/${encodeURIComponent(input.nativeSessionId)}/abort?directory=${encodeURIComponent(input.directory)}`,
    {
      method: 'POST',
      headers: { authorization, accept: 'application/json' },
      redirect: 'error',
      signal: input.signal,
    },
  );
  if (!response.ok) throw new Error('OpenCode rejected the native abort request.');
  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > maximumResponseBytes || body.trim() !== 'true') {
    throw new Error('OpenCode returned an ambiguous native abort acknowledgement.');
  }
}

function validateInput(input: {
  readonly endpoint: OpenCodeEndpoint;
  readonly directory: string;
  readonly nativeSessionId: string;
}): void {
  if (
    !Number.isSafeInteger(input.endpoint.port) ||
    input.endpoint.port < 1 ||
    input.endpoint.port > 65_535 ||
    input.endpoint.username.length < 16 ||
    input.endpoint.password.length < 16 ||
    input.endpoint.username.includes('\0') ||
    input.endpoint.password.includes('\0')
  ) {
    throw new Error('OpenCode abort endpoint is invalid.');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new Error('OpenCode abort directory is invalid.');
  }
  if (
    input.nativeSessionId.length < 1 ||
    input.nativeSessionId.length > 256 ||
    input.nativeSessionId.includes('\0')
  ) {
    throw new Error('OpenCode abort session identity is invalid.');
  }
}
