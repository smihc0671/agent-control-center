import path from 'node:path';

import { parseOpenCodeEventStream, type OpenCodeMappedEvent } from './events.js';
import type { OpenCodeEndpoint } from './health.js';

export interface OpenCodeEventConnection {
  readonly events: AsyncIterable<OpenCodeMappedEvent>;
  close(): void;
}

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const connectionTimeoutMilliseconds = 10_000;

export async function connectOpenCodeEventStream(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<OpenCodeEventConnection> {
  validateInput(input);
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  input.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, connectionTimeoutMilliseconds);
  timer.unref();
  try {
    const authorization = `Basic ${Buffer.from(`${input.endpoint.username}:${input.endpoint.password}`).toString('base64')}`;
    const response = await request(
      `http://127.0.0.1:${String(input.endpoint.port)}/event?directory=${encodeURIComponent(input.directory)}`,
      {
        headers: { authorization, accept: 'text/event-stream' },
        redirect: 'error',
        signal: controller.signal,
      },
    );
    clearTimeout(timer);
    if (!response.ok || response.body === null) {
      throw new Error('OpenCode event stream connection failed.');
    }
    const contentType = response.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== 'text/event-stream') {
      throw new Error('OpenCode event stream returned an incompatible content type.');
    }
    let closed = false;
    return {
      events: parseOpenCodeEventStream(response.body, controller.signal),
      close: () => {
        if (closed) return;
        closed = true;
        input.signal.removeEventListener('abort', abort);
        controller.abort();
      },
    };
  } catch (error) {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
    controller.abort();
    if (input.signal.aborted) {
      throw new Error('OpenCode event stream connection was cancelled.', { cause: error });
    }
    throw new Error('OpenCode event stream connection failed.', { cause: error });
  }
}

function validateInput(input: {
  readonly endpoint: OpenCodeEndpoint;
  readonly directory: string;
}): void {
  if (
    !Number.isSafeInteger(input.endpoint.port) ||
    input.endpoint.port < 1 ||
    input.endpoint.port > 65_535 ||
    input.endpoint.username.length < 16 ||
    input.endpoint.username.length > 256 ||
    input.endpoint.password.length < 16 ||
    input.endpoint.password.length > 256 ||
    input.endpoint.username.includes('\0') ||
    input.endpoint.password.includes('\0')
  ) {
    throw new Error('OpenCode event endpoint is invalid.');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new Error('OpenCode event directory is invalid.');
  }
}
