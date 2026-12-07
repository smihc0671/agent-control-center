import path from 'node:path';

import type { OpenCodeEndpoint } from './health.js';
import type { OpenCodeModelIdentity } from './session.js';

export interface OpenCodePromptReceipt {
  readonly sentAt: string;
  readonly acceptedAt: string;
}

export class OpenCodePromptError extends Error {
  readonly outcome: 'failed' | 'unknown';

  constructor(message: string, outcome: 'failed' | 'unknown', options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenCodePromptError';
    this.outcome = outcome;
  }
}

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const requestTimeoutMilliseconds = 10_000;
const maximumPromptBytes = 64 * 1024;

export async function sendOpenCodePrompt(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly nativeSessionId: string;
    readonly text: string;
    readonly model: OpenCodeModelIdentity;
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
  now: () => Date = () => new Date(),
): Promise<OpenCodePromptReceipt> {
  validateInput(input);
  if (input.signal.aborted) {
    throw new OpenCodePromptError('OpenCode prompt submission was cancelled.', 'failed');
  }

  const authorization = `Basic ${Buffer.from(`${input.endpoint.username}:${input.endpoint.password}`).toString('base64')}`;
  const sentAt = now().toISOString();
  let response: Response;
  try {
    response = await request(
      `http://127.0.0.1:${String(input.endpoint.port)}/session/${encodeURIComponent(input.nativeSessionId)}/prompt_async?directory=${encodeURIComponent(input.directory)}`,
      {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: { providerID: input.model.providerId, modelID: input.model.modelId },
          parts: [{ type: 'text', text: input.text }],
        }),
        redirect: 'error',
        signal: AbortSignal.any([input.signal, AbortSignal.timeout(requestTimeoutMilliseconds)]),
      },
    );
  } catch (error) {
    throw new OpenCodePromptError('OpenCode prompt delivery outcome is unknown.', 'unknown', {
      cause: error,
    });
  }

  if (response.status !== 204) {
    throw new OpenCodePromptError(
      'OpenCode rejected or ambiguously acknowledged the prompt.',
      response.status >= 400 && response.status < 500 ? 'failed' : 'unknown',
    );
  }
  return { sentAt, acceptedAt: now().toISOString() };
}

function validateInput(input: {
  readonly endpoint: OpenCodeEndpoint;
  readonly directory: string;
  readonly nativeSessionId: string;
  readonly text: string;
  readonly model: OpenCodeModelIdentity;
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
    throw new OpenCodePromptError('OpenCode endpoint is invalid.', 'failed');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new OpenCodePromptError('OpenCode project directory is invalid.', 'failed');
  }
  if (
    input.nativeSessionId.length < 1 ||
    input.nativeSessionId.length > 256 ||
    input.nativeSessionId.includes('\0')
  ) {
    throw new OpenCodePromptError('OpenCode native session identity is invalid.', 'failed');
  }
  if (
    input.text.trim().length < 1 ||
    Buffer.byteLength(input.text, 'utf8') > maximumPromptBytes ||
    input.text.includes('\0')
  ) {
    throw new OpenCodePromptError('OpenCode prompt text is invalid.', 'failed');
  }
  if (input.model.providerId !== 'omniroute' || !validIdentityPart(input.model.modelId)) {
    throw new OpenCodePromptError('OpenCode cloud model identity is invalid.', 'failed');
  }
}

function validIdentityPart(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^[a-zA-Z0-9._:/-]+$/u.test(value);
}
