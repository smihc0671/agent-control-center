import { translateOpenCodePermission } from './permissions.js';

export type OpenCodeMappedState = 'running' | 'waiting' | 'waiting_for_approval' | 'failed';

export interface OpenCodeMappedEvent {
  readonly nativeType: string;
  readonly type: string;
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly sensitivity: 'operational' | 'sensitive';
  readonly retentionClass: 'lifecycle' | 'activity';
  readonly sessionId?: string;
  readonly state?: OpenCodeMappedState;
  readonly sourceAt?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly known: boolean;
}

export type OpenCodeTestBuildOperation = 'test' | 'build';
export type OpenCodeTestBuildState = 'running' | 'passed' | 'failed';
export type OpenCodeToolStatus = 'running' | 'completed' | 'failed';

const maximumFrameBytes = 64 * 1024;
const maximumBufferedBytes = maximumFrameBytes * 2;
const maximumVisibleTextBytes = 64 * 1024;

export async function* parseOpenCodeEventStream(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<OpenCodeMappedEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  try {
    while (!signal.aborted) {
      const result = await reader.read();
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      if (Buffer.byteLength(buffer, 'utf8') > maximumBufferedBytes) {
        throw new Error('OpenCode SSE buffer exceeds the bounded size.');
      }
      let boundary = findBoundary(buffer);
      while (boundary !== undefined) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        if (Buffer.byteLength(frame, 'utf8') > maximumFrameBytes) {
          throw new Error('OpenCode SSE frame exceeds the bounded size.');
        }
        const data = extractData(frame);
        if (data !== undefined) yield mapOpenCodeEvent(parseEvent(data));
        boundary = findBoundary(buffer);
      }
    }
    if (!signal.aborted) {
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        throw new Error('OpenCode SSE stream ended with an incomplete frame.');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function mapOpenCodeEvent(value: unknown): OpenCodeMappedEvent {
  const envelope = parseEnvelope(value);
  const properties = envelope.properties;
  switch (envelope.type) {
    case 'session.status': {
      const sessionId = requiredSessionId(properties);
      const status = record(properties['status']);
      const nativeStatus = string(status?.['type']);
      if (nativeStatus === undefined) throw new Error('Malformed OpenCode session status event.');
      const state = mapStatus(nativeStatus);
      return mapped(envelope.type, 'session.status', sessionId, state, {
        status: nativeStatus,
      });
    }
    case 'session.idle':
      return mapped(envelope.type, 'session.status', requiredSessionId(properties), 'waiting', {
        status: 'idle',
      });
    case 'session.error':
      return {
        ...mapped(envelope.type, 'session.status', requiredSessionId(properties), 'failed', {
          reason: 'native_session_error',
        }),
        level: 'error',
      };
    case 'permission.asked': {
      const sessionId = requiredSessionId(properties);
      const permission = translateOpenCodePermission(properties, sessionId);
      return {
        ...mapped(envelope.type, 'approval.pending', sessionId, 'waiting_for_approval', {
          nativeId: permission.nativeId,
          action: permission.action,
          resources: permission.resources,
          metadataPresent: permission.metadataPresent,
        }),
        sensitivity: 'sensitive',
      };
    }
    case 'permission.replied':
      return mapped(
        envelope.type,
        'approval.resolved',
        requiredSessionId(properties),
        'running',
        {},
      );
    case 'message.updated': {
      const info = record(properties['info']);
      const sessionId = string(info?.['sessionID']);
      const messageId = string(info?.['id']);
      const role = string(info?.['role']);
      if (sessionId === undefined || messageId === undefined || role === undefined) {
        throw new Error('Malformed OpenCode message event.');
      }
      return {
        nativeType: envelope.type,
        type: 'message.updated',
        level: 'info',
        sensitivity: 'sensitive',
        retentionClass: 'activity',
        sessionId,
        payload: { messageId, role },
        known: true,
        ...sourceTime(info ?? {}),
      };
    }
    case 'message.part.updated':
      return mapPartUpdatedEvent(envelope.type, properties);
    default:
      return unknown(envelope.type);
  }
}

function mapPartUpdatedEvent(
  nativeType: string,
  properties: Readonly<Record<string, unknown>>,
): OpenCodeMappedEvent {
  const part = record(properties['part']);
  if (part?.['type'] === 'text') return mapTextPartUpdatedEvent(nativeType, part);
  if (part?.['type'] !== 'tool') return unknown(nativeType);
  const sessionId = string(part['sessionID']);
  const toolName = safeToolName(part['tool']);
  const state = record(part['state']);
  const status = toolStatus(state?.['status']);
  if (
    sessionId === undefined ||
    toolName === undefined ||
    state === undefined ||
    status === undefined
  ) {
    return unknown(nativeType);
  }
  const times = toolTimes(state);
  const completed = status === 'completed' || status === 'failed';
  return {
    nativeType,
    type: completed ? 'tool.completed' : 'tool.started',
    level: status === 'failed' ? 'error' : 'info',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    sessionId,
    payload: {
      toolName,
      status,
      source: 'opencode_structured_tool',
      confidence: 'structured',
      ...times,
    },
    known: true,
    ...sourceTimeFromMilliseconds(completed ? times.completedAt : times.startedAt),
  };
}

function mapTextPartUpdatedEvent(
  nativeType: string,
  part: Readonly<Record<string, unknown>>,
): OpenCodeMappedEvent {
  const identity = textPartIdentity(part);
  const text = visibleText(part['text']);
  if (identity === undefined || text === undefined) return unknown(nativeType);
  return textEvent(nativeType, identity, text);
}

function textEvent(
  nativeType: string,
  identity: { readonly sessionId: string; readonly messageId: string; readonly partId: string },
  text: string,
): OpenCodeMappedEvent {
  return {
    nativeType,
    type: 'message.text.updated',
    level: 'info',
    sensitivity: 'sensitive',
    retentionClass: 'activity',
    sessionId: identity.sessionId,
    payload: {
      messageId: identity.messageId,
      partId: identity.partId,
      text,
    },
    known: true,
  };
}

function textPartIdentity(
  value: Readonly<Record<string, unknown>>,
): { readonly sessionId: string; readonly messageId: string; readonly partId: string } | undefined {
  const sessionId = string(value['sessionID']);
  const messageId = string(value['messageID']);
  const partId = nativeId(value['id']) ?? nativeId(value['partID']);
  return sessionId === undefined || messageId === undefined || partId === undefined
    ? undefined
    : { sessionId, messageId, partId };
}

function visibleText(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    Buffer.byteLength(value, 'utf8') > maximumVisibleTextBytes
  ) {
    return undefined;
  }
  return value;
}

function unknown(nativeType: string): OpenCodeMappedEvent {
  return {
    nativeType,
    type: 'opencode.unknown',
    level: 'debug',
    sensitivity: 'operational',
    retentionClass: 'activity',
    payload: { nativeType },
    known: false,
  };
}

function safeToolName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u.test(value)
    ? value
    : undefined;
}

function toolStatus(value: unknown): OpenCodeToolStatus | undefined {
  if (value === 'running' || value === 'completed') return value;
  if (value === 'error') return 'failed';
  return undefined;
}

function toolTimes(state: Readonly<Record<string, unknown>>): {
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
} {
  const time = record(state['time']);
  const start = timestamp(time?.['start']);
  const end = timestamp(time?.['end']);
  return {
    ...(start === undefined ? {} : { startedAt: start.iso }),
    ...(end === undefined ? {} : { completedAt: end.iso }),
    ...(start === undefined || end === undefined || end.milliseconds < start.milliseconds
      ? {}
      : { durationMs: end.milliseconds - start.milliseconds }),
  };
}

function timestamp(
  value: unknown,
): { readonly milliseconds: number; readonly iso: string } | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return { milliseconds: value, iso: date.toISOString() };
}

function sourceTimeFromMilliseconds(value: string | undefined): { readonly sourceAt?: string } {
  return value === undefined ? {} : { sourceAt: value };
}

function parseEvent(data: string): unknown {
  if (Buffer.byteLength(data, 'utf8') > maximumFrameBytes) {
    throw new Error('OpenCode SSE data exceeds the bounded size.');
  }
  try {
    return JSON.parse(data) as unknown;
  } catch (error) {
    throw new Error('OpenCode SSE event contains invalid JSON.', { cause: error });
  }
}

function parseEnvelope(value: unknown): {
  readonly type: string;
  readonly properties: Readonly<Record<string, unknown>>;
} {
  const envelope = record(value);
  const type = string(envelope?.['type']);
  const properties = record(envelope?.['properties']);
  if (type === undefined || type.length > 128 || properties === undefined) {
    throw new Error('Malformed OpenCode event envelope.');
  }
  return { type, properties };
}

function mapped(
  nativeType: string,
  type: string,
  sessionId: string,
  state: OpenCodeMappedState,
  payload: Readonly<Record<string, unknown>>,
): OpenCodeMappedEvent {
  return {
    nativeType,
    type,
    level: 'info',
    sensitivity: 'operational',
    retentionClass: 'lifecycle',
    sessionId,
    state,
    payload,
    known: true,
  };
}

function mapStatus(status: string): OpenCodeMappedState {
  if (status === 'idle') return 'waiting';
  if (status === 'busy' || status === 'retry') return 'running';
  throw new Error('OpenCode returned an unknown lifecycle status.');
}

function requiredSessionId(properties: Readonly<Record<string, unknown>>): string {
  const sessionId = string(properties['sessionID']);
  if (sessionId === undefined) throw new Error('OpenCode event session identity is missing.');
  return sessionId;
}

function sourceTime(info: Readonly<Record<string, unknown>>): { readonly sourceAt?: string } {
  const time = record(info['time']);
  const created = time?.['created'];
  if (typeof created !== 'number' || !Number.isFinite(created) || created < 0) return {};
  const sourceAt = new Date(created).toISOString();
  return { sourceAt };
}

function extractData(frame: string): string | undefined {
  const lines = frame.split(/\r?\n/u);
  const data: string[] = [];
  for (const line of lines) {
    if (line.length === 0 || line.startsWith(':')) continue;
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return data.length === 0 ? undefined : data.join('\n');
}

function findBoundary(
  value: string,
): { readonly index: number; readonly length: number } | undefined {
  const match = /\r?\n\r?\n/u.exec(value);
  return match === null ? undefined : { index: match.index, length: match[0].length };
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !value.includes('\0')
    ? value
    : undefined;
}

function nativeId(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    /^[A-Za-z0-9_-]+$/u.test(value)
    ? value
    : undefined;
}
