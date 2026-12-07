import type { OpenCodeMappedEvent } from '@agent-control-center/adapter-opencode';

import { sanitizeLogFields } from '../logging/redaction.js';
import type { PromptOutcomeRepository } from '../sessions/prompt-outcome-repository.js';
import type { EventRepository, StoredEvent } from './event-repository.js';

export class OpenCodeEventService {
  readonly #events: EventRepository;
  readonly #now: () => Date;
  readonly #promptOutcomes: PromptOutcomeRepository | undefined;
  readonly #messageRoles = new Map<string, string>();
  readonly #textParts = new Map<string, string>();
  readonly #pendingText = new Map<string, OpenCodeMappedEvent[]>();

  constructor(
    events: EventRepository,
    now: () => Date = () => new Date(),
    promptOutcomes?: PromptOutcomeRepository,
  ) {
    this.#events = events;
    this.#now = now;
    this.#promptOutcomes = promptOutcomes;
  }

  ingest(
    controlSessionId: string,
    nativeSessionId: string,
    event: OpenCodeMappedEvent,
  ): StoredEvent | undefined {
    if (event.sessionId !== nativeSessionId) return undefined;
    const promptId =
      event.type === 'message.updated'
        ? undefined
        : this.#recordPromptOutcome(controlSessionId, event);
    if (promptId !== undefined) {
      event = { ...event, payload: { ...event.payload, promptId } };
    }
    if (event.type === 'message.updated') {
      const messageId = event.payload['messageId'];
      const role = event.payload['role'];
      if (typeof messageId !== 'string' || typeof role !== 'string') return undefined;
      const key = `${controlSessionId}\0${messageId}`;
      const previousRole = this.#messageRoles.get(key);
      if (previousRole !== undefined) {
        if (previousRole !== role) this.#pendingText.delete(key);
        return undefined;
      }
      this.#messageRoles.set(key, role);
      this.#recordPromptOutcome(controlSessionId, event);
      const stored = this.#append(controlSessionId, event);
      const pending = this.#pendingText.get(key) ?? [];
      this.#pendingText.delete(key);
      if (role === 'assistant') {
        pending.forEach((textEvent) => {
          const normalized = this.#normalizeTextEvent(controlSessionId, textEvent);
          if (normalized !== undefined) this.#append(controlSessionId, normalized);
        });
      }
      return stored;
    }
    if (event.type === 'message.text.updated') {
      const messageId = event.payload['messageId'];
      if (typeof messageId !== 'string') return undefined;
      const key = `${controlSessionId}\0${messageId}`;
      const role = this.#messageRoles.get(key);
      if (role === undefined) {
        const pending = this.#pendingText.get(key) ?? [];
        if (pending.length < 100) this.#pendingText.set(key, [...pending, event]);
        return undefined;
      }
      if (role !== 'assistant') return undefined;
    }
    const normalized = this.#normalizeTextEvent(controlSessionId, event);
    if (normalized === undefined) return undefined;
    return this.#append(controlSessionId, normalized);
  }

  #recordPromptOutcome(controlSessionId: string, event: OpenCodeMappedEvent): string | undefined {
    if (this.#promptOutcomes === undefined) return undefined;
    const occurredAt = this.#now().toISOString();
    if (event.nativeType === 'session.error') {
      return this.#promptOutcomes.recordNativeFailure(controlSessionId, occurredAt)?.id;
    }
    if (event.type === 'message.updated') {
      const role = event.payload['role'];
      const messageId = event.payload['messageId'];
      if (role === 'user' && typeof messageId === 'string') {
        this.#promptOutcomes.recordActivity(controlSessionId, occurredAt, {
          id: messageId,
          role,
        });
      } else if (role === 'assistant' && typeof messageId === 'string') {
        this.#promptOutcomes.recordActivity(controlSessionId, occurredAt, {
          id: messageId,
          role,
        });
      }
      return undefined;
    }
    if (event.type !== 'session.status') return undefined;
    const status = event.payload['status'];
    if (status === 'busy' || status === 'retry') {
      this.#promptOutcomes.recordActivity(controlSessionId, occurredAt);
    } else if (status === 'idle') {
      this.#promptOutcomes.recordIdle(controlSessionId, occurredAt);
    }
    return undefined;
  }

  #append(controlSessionId: string, event: OpenCodeMappedEvent): StoredEvent {
    const stored = this.#events.append({
      sessionId: controlSessionId,
      type: event.type,
      level: event.level,
      sensitivity: event.sensitivity,
      retentionClass: event.retentionClass,
      ingestedAt: this.#now().toISOString(),
      sourceTimeProvenance: event.sourceAt === undefined ? 'absent' : 'untrusted',
      payload: {
        ...event.payload,
        ...(event.state === undefined ? {} : { state: event.state }),
      },
      ...(event.sourceAt === undefined ? {} : { sourceAt: event.sourceAt }),
    });
    this.#appendTestBuildStatus(controlSessionId, event);
    return stored;
  }

  #normalizeTextEvent(
    controlSessionId: string,
    event: OpenCodeMappedEvent,
  ): OpenCodeMappedEvent | undefined {
    if (event.type !== 'message.text.updated') return event;
    const messageId = event.payload['messageId'];
    const partId = event.payload['partId'];
    const text = event.payload['text'];
    if (typeof messageId !== 'string' || typeof partId !== 'string' || typeof text !== 'string') {
      return undefined;
    }
    const key = `${controlSessionId}\0${messageId}\0${partId}`;
    const previous = this.#textParts.get(key) ?? '';
    if (text === previous || Buffer.byteLength(text, 'utf8') > 64 * 1024) return undefined;
    this.#textParts.set(key, text);
    return {
      ...event,
      payload: { messageId, partId, role: 'assistant', text: safeVisibleText(text) },
    };
  }

  #appendTestBuildStatus(controlSessionId: string, event: OpenCodeMappedEvent): void {
    if (event.type !== 'tool.started' && event.type !== 'tool.completed') return;
    const operation = event.payload['toolName'];
    const nativeStatus = event.payload['status'];
    if (operation !== 'test' && operation !== 'build') return;
    const status =
      nativeStatus === 'running'
        ? 'running'
        : nativeStatus === 'completed'
          ? 'passed'
          : nativeStatus === 'failed'
            ? 'failed'
            : undefined;
    if (status === undefined) return;
    this.#events.append({
      sessionId: controlSessionId,
      type: 'test_build.status',
      level: status === 'failed' ? 'error' : 'info',
      sensitivity: 'operational',
      retentionClass: 'lifecycle',
      ingestedAt: this.#now().toISOString(),
      sourceTimeProvenance: event.sourceAt === undefined ? 'absent' : 'untrusted',
      payload: {
        operation,
        status,
        source: 'opencode_structured_tool',
        confidence: 'structured',
        ...(typeof event.payload['durationMs'] === 'number'
          ? { durationMs: event.payload['durationMs'] }
          : {}),
      },
      ...(event.sourceAt === undefined ? {} : { sourceAt: event.sourceAt }),
    });
  }
}

function safeVisibleText(value: string): string {
  const text = sanitizeLogFields(
    { value },
    { maxDepth: 1, maxFields: 1, maxFieldBytes: 64 * 1024 },
  )['value'];
  return typeof text === 'string' ? text : '[REDACTED]';
}
