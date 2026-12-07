import path from 'node:path';

import type { OpenCodeMappedState } from './events.js';
import type { OpenCodeEndpoint } from './health.js';
import { translateOpenCodePermission } from './permissions.js';
import type { OpenCodeModelIdentity } from './session.js';

export interface OpenCodeReconciledMessage {
  readonly id: string;
  readonly role: string;
  readonly text?: string;
  readonly sourceAt?: string;
  readonly errorType?: string;
}

export interface OpenCodeReconciledApproval {
  readonly id: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly metadataPresent: boolean;
}

export interface OpenCodeReconciliationSnapshot {
  readonly state: OpenCodeMappedState;
  readonly nativeStatus: string;
  readonly messages: readonly OpenCodeReconciledMessage[];
  readonly approvals: readonly OpenCodeReconciledApproval[];
  readonly observedModel?: OpenCodeModelIdentity;
}

type OpenCodeRequest = (input: string, init: RequestInit) => Promise<Response>;

const requestTimeoutMilliseconds = 10_000;
const maximumResponseBytes = 256 * 1024;
const maximumItems = 1_000;
const maximumMessageTextBytes = 64 * 1024;

export async function reconcileOpenCodeSession(
  input: {
    readonly endpoint: OpenCodeEndpoint;
    readonly directory: string;
    readonly nativeSessionId: string;
    readonly model: OpenCodeModelIdentity;
    readonly signal: AbortSignal;
  },
  request: OpenCodeRequest = fetch,
): Promise<OpenCodeReconciliationSnapshot> {
  validateInput(input);
  const query = `directory=${encodeURIComponent(input.directory)}`;
  const base = `http://127.0.0.1:${String(input.endpoint.port)}`;
  const [statuses, messages, permissions] = await Promise.all([
    requestJson(`${base}/session/status?${query}`, input, request),
    requestJson(
      `${base}/session/${encodeURIComponent(input.nativeSessionId)}/message?${query}`,
      input,
      request,
    ),
    requestJson(`${base}/permission?${query}`, input, request),
  ]);

  if (input.signal.aborted) throw new Error('OpenCode reconciliation was cancelled.');

  const statusMap = record(statuses);
  if (statusMap === undefined)
    throw new Error('Malformed OpenCode status reconciliation response.');
  const status = statusMap[input.nativeSessionId];
  let nativeStatus = 'idle';
  let state: OpenCodeMappedState = 'waiting';
  if (status !== undefined) {
    const statusRecord = record(status);
    const type = text(statusRecord?.['type']);
    if (type !== 'busy' && type !== 'retry' && type !== 'idle') {
      throw new Error('Ambiguous OpenCode reconciliation status.');
    }
    nativeStatus = type;
    state = type === 'idle' ? 'waiting' : 'running';
  }

  if (!Array.isArray(messages) || messages.length > maximumItems) {
    throw new Error('Malformed OpenCode message reconciliation response.');
  }
  let observedModel: OpenCodeModelIdentity | undefined;
  const reconciledMessages: OpenCodeReconciledMessage[] = [];
  for (const value of messages) {
    const message = record(value);
    const info = record(message?.['info']);
    const id = text(info?.['id']);
    const sessionId = text(info?.['sessionID']);
    const role = text(info?.['role']);
    if (id === undefined || sessionId !== input.nativeSessionId || role === undefined) {
      throw new Error('Ambiguous OpenCode reconciled message identity.');
    }
    const providerId = text(info?.['providerID']);
    const modelId = text(info?.['modelID']);
    if ((providerId === undefined) !== (modelId === undefined)) {
      throw new Error('Ambiguous OpenCode reconciled model identity.');
    }
    if (providerId !== undefined && modelId !== undefined) {
      if (providerId !== input.model.providerId || modelId !== input.model.modelId) {
        throw new Error('OpenCode provider or model identity drifted during reconciliation.');
      }
      observedModel = { providerId, modelId };
    }
    const errorType = record(info?.['error']) === undefined ? undefined : 'native_session_error';
    const sourceAt = sourceTime(info ?? {});
    const messageText = boundedMessageText(message?.['parts']);
    reconciledMessages.push({
      id,
      role,
      ...sourceAt,
      ...(messageText === undefined ? {} : { text: messageText }),
      ...(errorType === undefined ? {} : { errorType }),
    });
  }

  if (!Array.isArray(permissions) || permissions.length > maximumItems) {
    throw new Error('Malformed OpenCode permission reconciliation response.');
  }
  const approvals: OpenCodeReconciledApproval[] = [];
  for (const value of permissions) {
    const permission = record(value);
    const sessionId = text(permission?.['sessionID']);
    if (sessionId !== input.nativeSessionId) continue;
    const translated = translateOpenCodePermission(value, input.nativeSessionId);
    approvals.push({
      id: translated.nativeId,
      action: translated.action,
      resources: translated.resources,
      metadataPresent: translated.metadataPresent,
    });
  }
  if (approvals.length > 0) state = 'waiting_for_approval';

  return {
    state,
    nativeStatus,
    messages: reconciledMessages,
    approvals,
    ...(observedModel === undefined ? {} : { observedModel }),
  };
}

async function requestJson(
  url: string,
  input: { readonly endpoint: OpenCodeEndpoint; readonly signal: AbortSignal },
  request: OpenCodeRequest,
): Promise<unknown> {
  const authorization = `Basic ${Buffer.from(`${input.endpoint.username}:${input.endpoint.password}`).toString('base64')}`;
  let response: Response;
  try {
    response = await request(url, {
      headers: { authorization, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(requestTimeoutMilliseconds)]),
    });
  } catch (error) {
    throw new Error('OpenCode reconciliation transport failed.', { cause: error });
  }
  if (!response.ok) throw new Error('OpenCode reconciliation request failed.');
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maximumResponseBytes) {
    throw new Error('OpenCode reconciliation response exceeds the bounded size.');
  }
  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > maximumResponseBytes) {
    throw new Error('OpenCode reconciliation response exceeds the bounded size.');
  }
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    throw new Error('OpenCode reconciliation response contains invalid JSON.', { cause: error });
  }
}

function validateInput(input: {
  readonly endpoint: OpenCodeEndpoint;
  readonly directory: string;
  readonly nativeSessionId: string;
  readonly model: OpenCodeModelIdentity;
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
    throw new Error('OpenCode reconciliation endpoint is invalid.');
  }
  if (
    input.directory.includes('\0') ||
    !path.win32.isAbsolute(input.directory) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(input.directory)
  ) {
    throw new Error('OpenCode reconciliation directory is invalid.');
  }
  if (text(input.nativeSessionId) === undefined) {
    throw new Error('OpenCode reconciliation session identity is invalid.');
  }
  if (input.model.providerId !== 'omniroute' || text(input.model.modelId) === undefined) {
    throw new Error('OpenCode reconciliation model identity is invalid.');
  }
}

function sourceTime(info: Readonly<Record<string, unknown>>): { readonly sourceAt?: string } {
  const time = record(info['time']);
  const created = time?.['created'];
  return typeof created === 'number' && Number.isFinite(created) && created >= 0
    ? { sourceAt: new Date(created).toISOString() }
    : {};
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !value.includes('\0')
    ? value
    : undefined;
}

function boundedMessageText(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > maximumItems) return undefined;
  const parts: string[] = [];
  let bytes = 0;
  for (const candidate of value) {
    const part = record(candidate);
    if (part?.['type'] !== 'text' || typeof part['text'] !== 'string') continue;
    const partText = part['text'];
    if (partText.includes('\0')) throw new Error('Malformed OpenCode message text.');
    bytes += Buffer.byteLength(partText, 'utf8');
    if (bytes > maximumMessageTextBytes) {
      throw new Error('OpenCode message text exceeds the bounded size.');
    }
    parts.push(partText);
  }
  return parts.length === 0 ? undefined : parts.join('');
}
