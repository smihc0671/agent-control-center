import path from 'node:path';

import type { OpenCodeEndpoint } from './health.js';

export interface OpenCodeModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
}

export interface OpenCodeNativeSession {
  readonly id: string;
  readonly directory: string;
  readonly model: OpenCodeModelIdentity;
}

export interface OpenCodePermissionRule {
  readonly permission: string;
  readonly pattern: string;
  readonly action: 'allow' | 'ask' | 'deny';
}

export class OpenCodeSessionCreateError extends Error {
  readonly outcome: 'failed' | 'unknown';

  constructor(message: string, outcome: 'failed' | 'unknown', options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenCodeSessionCreateError';
    this.outcome = outcome;
  }
}

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const maximumResponseBytes = 64 * 1024;
const requestTimeoutMilliseconds = 10_000;

export async function createOpenCodeSession(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly title: string;
    readonly model: OpenCodeModelIdentity;
    readonly permissionRules?: readonly OpenCodePermissionRule[];
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<OpenCodeNativeSession> {
  validateInput(input);
  if (input.signal.aborted) {
    throw new OpenCodeSessionCreateError('OpenCode session creation was cancelled.', 'failed');
  }

  const authorization = `Basic ${Buffer.from(`${input.endpoint.username}:${input.endpoint.password}`).toString('base64')}`;
  let response: Response;
  try {
    const requestSignal = AbortSignal.any([
      input.signal,
      AbortSignal.timeout(requestTimeoutMilliseconds),
    ]);
    response = await request(
      `http://127.0.0.1:${String(input.endpoint.port)}/session?directory=${encodeURIComponent(input.directory)}`,
      {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: input.title,
          model: { providerID: input.model.providerId, id: input.model.modelId },
          permission: input.permissionRules ?? [{ permission: '*', pattern: '*', action: 'deny' }],
        }),
        redirect: 'error',
        signal: requestSignal,
      },
    );
  } catch (error) {
    throw new OpenCodeSessionCreateError(
      'OpenCode session creation has an unknown delivery outcome.',
      'unknown',
      { cause: error },
    );
  }

  if (!response.ok) {
    throw new OpenCodeSessionCreateError(
      'OpenCode rejected session creation.',
      response.status >= 500 ? 'unknown' : 'failed',
    );
  }

  let bodyText: string;
  try {
    bodyText = await readBoundedText(response);
  } catch (error) {
    throw new OpenCodeSessionCreateError(
      'OpenCode session creation response is ambiguous.',
      'unknown',
      { cause: error },
    );
  }
  const session = parseSession(bodyText);
  if (
    session === undefined ||
    normalizeWindowsPath(session.directory) !== normalizeWindowsPath(input.directory) ||
    session.model.providerId !== input.model.providerId ||
    session.model.modelId !== input.model.modelId
  ) {
    throw new OpenCodeSessionCreateError(
      'OpenCode session identity could not be verified.',
      'unknown',
    );
  }
  return session;
}

async function readBoundedText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let result = await reader.read();
  while (!result.done) {
    const chunk = result.value as Uint8Array;
    total += chunk.byteLength;
    if (total > maximumResponseBytes) {
      await reader.cancel();
      throw new Error('Response exceeds the OpenCode response limit.');
    }
    chunks.push(chunk);
    result = await reader.read();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function validateInput(input: {
  readonly endpoint: OpenCodeEndpoint;
  readonly directory: string;
  readonly title: string;
  readonly model: OpenCodeModelIdentity;
  readonly permissionRules?: readonly OpenCodePermissionRule[];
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
    throw new OpenCodeSessionCreateError('OpenCode endpoint is invalid.', 'failed');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new OpenCodeSessionCreateError('OpenCode project directory is invalid.', 'failed');
  }
  if (input.title.length < 1 || input.title.length > 200 || input.title.includes('\0')) {
    throw new OpenCodeSessionCreateError('OpenCode session title is invalid.', 'failed');
  }
  if (!validIdentityPart(input.model.providerId) || !validIdentityPart(input.model.modelId)) {
    throw new OpenCodeSessionCreateError('OpenCode model identity is invalid.', 'failed');
  }
  if (input.permissionRules !== undefined) validatePermissionRules(input.permissionRules);
}

function validatePermissionRules(rules: readonly OpenCodePermissionRule[]): void {
  if (rules.length < 1 || rules.length > 1_000) {
    throw new OpenCodeSessionCreateError('OpenCode permission rules are invalid.', 'failed');
  }
  for (const rule of rules) {
    if (
      rule.permission.length < 1 ||
      rule.permission.length > 128 ||
      rule.permission.includes('\0') ||
      rule.pattern.length < 1 ||
      rule.pattern.length > 512 ||
      rule.pattern.includes('\0')
    ) {
      throw new OpenCodeSessionCreateError('OpenCode permission rules are invalid.', 'failed');
    }
  }
}

function parseSession(bodyText: string): OpenCodeNativeSession | undefined {
  let body: unknown;
  try {
    body = JSON.parse(bodyText) as unknown;
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null) return undefined;
  const candidate = body as {
    readonly id?: unknown;
    readonly directory?: unknown;
    readonly model?: { readonly providerID?: unknown; readonly id?: unknown };
  };
  if (
    typeof candidate.id !== 'string' ||
    !validNativeId(candidate.id) ||
    typeof candidate.directory !== 'string' ||
    candidate.directory.length > 32_767 ||
    typeof candidate.model !== 'object' ||
    typeof candidate.model.providerID !== 'string' ||
    typeof candidate.model.id !== 'string' ||
    !validIdentityPart(candidate.model.providerID) ||
    !validIdentityPart(candidate.model.id)
  ) {
    return undefined;
  }
  return {
    id: candidate.id,
    directory: candidate.directory,
    model: { providerId: candidate.model.providerID, modelId: candidate.model.id },
  };
}

function validNativeId(value: string): boolean {
  return value.length >= 1 && value.length <= 256 && !value.includes('\0');
}

function validIdentityPart(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^[a-zA-Z0-9._:/-]+$/u.test(value);
}

function normalizeWindowsPath(value: string): string {
  return path.win32.normalize(value).toLocaleLowerCase('en-US');
}
