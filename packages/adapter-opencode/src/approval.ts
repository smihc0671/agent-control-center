import path from 'node:path';

import type { OpenCodeEndpoint } from './health.js';
import { translateOpenCodePermission, type OpenCodePendingPermission } from './permissions.js';

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const requestTimeoutMilliseconds = 10_000;
const maximumResponseBytes = 256 * 1024;
const maximumPermissions = 1_000;

export class OpenCodeApprovalReplyError extends Error {
  readonly outcome: 'failed' | 'unknown';

  constructor(message: string, outcome: 'failed' | 'unknown', options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenCodeApprovalReplyError';
    this.outcome = outcome;
  }
}

export async function listOpenCodePendingPermissions(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly nativeSessionId: string;
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<readonly OpenCodePendingPermission[]> {
  validateInput(input);
  const response = await requestNative(
    `http://127.0.0.1:${String(input.endpoint.port)}/permission?directory=${encodeURIComponent(input.directory)}`,
    input.endpoint,
    { headers: { accept: 'application/json' }, signal: input.signal },
    request,
    'list',
  );
  if (!response.ok) throw new Error('OpenCode pending-permission listing failed.');
  const body = await readBoundedJson(response);
  if (!Array.isArray(body) || body.length > maximumPermissions) {
    throw new Error('Malformed OpenCode pending-permission response.');
  }
  const permissions: OpenCodePendingPermission[] = [];
  for (const value of body) {
    const candidate = record(value);
    if (candidate?.['sessionID'] !== input.nativeSessionId) continue;
    permissions.push(translateOpenCodePermission(value, input.nativeSessionId));
  }
  return permissions;
}

export async function replyToOpenCodePermission(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly nativeSessionId: string;
    readonly nativePermissionId: string;
    readonly reply: 'once' | 'reject';
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<void> {
  validateInput(input);
  if (!validText(input.nativePermissionId, 256)) {
    throw new OpenCodeApprovalReplyError('OpenCode permission identity is invalid.', 'failed');
  }
  let response: Response;
  try {
    response = await requestNative(
      `http://127.0.0.1:${String(input.endpoint.port)}/permission/${encodeURIComponent(input.nativePermissionId)}/reply?directory=${encodeURIComponent(input.directory)}`,
      input.endpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reply: input.reply }),
        signal: input.signal,
      },
      request,
      'reply',
    );
  } catch (error) {
    if (error instanceof OpenCodeApprovalReplyError) throw error;
    throw new OpenCodeApprovalReplyError(
      'OpenCode permission reply has an unknown delivery outcome.',
      'unknown',
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new OpenCodeApprovalReplyError(
      'OpenCode rejected the permission reply.',
      response.status >= 500 ? 'unknown' : 'failed',
    );
  }
  let acknowledgement: unknown;
  try {
    acknowledgement = await readBoundedJson(response);
  } catch (error) {
    throw new OpenCodeApprovalReplyError(
      'OpenCode permission reply acknowledgement is ambiguous.',
      'unknown',
      { cause: error },
    );
  }
  if (acknowledgement !== true) {
    throw new OpenCodeApprovalReplyError(
      'OpenCode permission reply acknowledgement is ambiguous.',
      'unknown',
    );
  }
}

async function requestNative(
  url: string,
  endpoint: OpenCodeEndpoint,
  init: RequestInit & { readonly signal: AbortSignal },
  request: OpenCodeRequest,
  operation: 'list' | 'reply',
): Promise<Response> {
  if (init.signal.aborted) {
    if (operation === 'reply') {
      throw new OpenCodeApprovalReplyError('OpenCode permission reply was cancelled.', 'failed');
    }
    throw new Error('OpenCode pending-permission listing was cancelled.');
  }
  const authorization = `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password}`).toString('base64')}`;
  const headers = new Headers(init.headers);
  headers.set('authorization', authorization);
  try {
    return await request(url, {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.any([init.signal, AbortSignal.timeout(requestTimeoutMilliseconds)]),
    });
  } catch (error) {
    if (operation === 'reply') throw error;
    throw new Error('OpenCode pending-permission transport failed.', { cause: error });
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maximumResponseBytes) {
    throw new Error('OpenCode permission response exceeds the bounded size.');
  }
  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > maximumResponseBytes) {
    throw new Error('OpenCode permission response exceeds the bounded size.');
  }
  return JSON.parse(body) as unknown;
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
    !validText(input.endpoint.username, 256) ||
    input.endpoint.username.length < 16 ||
    !validText(input.endpoint.password, 256) ||
    input.endpoint.password.length < 16
  ) {
    throw new Error('OpenCode approval endpoint is invalid.');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new Error('OpenCode approval directory is invalid.');
  }
  if (!validText(input.nativeSessionId, 256)) {
    throw new Error('OpenCode approval session identity is invalid.');
  }
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function validText(value: string, maximum: number): boolean {
  return value.length >= 1 && value.length <= maximum && !value.includes('\0');
}
