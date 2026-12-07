import { useEffect, useRef, useState } from 'react';

import type { ActivityEvent, Session } from './types.js';

export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface AssistantTextPart {
  readonly sessionId: string;
  readonly messageId: string;
  readonly partId: string;
  readonly text: string;
  readonly firstSequence: number;
  readonly globalSequence: number;
}

export interface StreamSnapshot {
  readonly highWater: number;
  readonly sessions: Session[];
}

export interface ReconciliationSignal {
  readonly version: number;
  readonly sessionId?: string;
}

export function useEventStream(authenticated: boolean) {
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [assistantTextParts, setAssistantTextParts] = useState<AssistantTextPart[]>([]);
  const [snapshot, setSnapshot] = useState<StreamSnapshot>();
  const [reconciliation, setReconciliation] = useState<ReconciliationSignal>({ version: 0 });
  const lastSequence = useRef(0);

  useEffect(() => {
    if (!authenticated) {
      setStatus('connecting');
      setEvents([]);
      setAssistantTextParts([]);
      setSnapshot(undefined);
      lastSequence.current = 0;
      return undefined;
    }
    let opened = false;
    const stream = new EventSource('/api/events');
    const online = () => {
      setStatus(opened ? 'reconnecting' : 'connecting');
    };
    const offline = () => {
      setStatus('offline');
    };
    stream.onopen = () => {
      const reconnected = opened;
      opened = true;
      setStatus('live');
      if (reconnected) {
        setReconciliation((current) => ({ version: current.version + 1 }));
      }
    };
    stream.onerror = () => {
      setStatus(navigator.onLine ? 'reconnecting' : 'offline');
    };
    stream.onmessage = (event: MessageEvent<string>) => {
      appendEvent(event, lastSequence, setEvents, setAssistantTextParts, setReconciliation);
    };
    for (const type of [
      'session.status',
      'approval.pending',
      'approval.resolved',
      'message.updated',
      'message.text.updated',
      'tool.started',
      'tool.completed',
      'test_build.status',
      'opencode.unknown',
      'sidecar.stdout',
      'sidecar.stderr',
      'activity.gap',
    ]) {
      stream.addEventListener(type, (event) => {
        appendEvent(
          event as MessageEvent<string>,
          lastSequence,
          setEvents,
          setAssistantTextParts,
          setReconciliation,
        );
      });
    }
    stream.addEventListener('snapshot', (event) => {
      const parsed = parseSnapshot(event as MessageEvent<string>);
      if (parsed === undefined) return;
      lastSequence.current = parsed.highWater;
      setSnapshot(parsed);
      setEvents([]);
      setAssistantTextParts([]);
      setReconciliation((current) => ({ version: current.version + 1 }));
    });
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    return () => {
      stream.close();
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  }, [authenticated]);

  return { status, events, assistantTextParts, snapshot, reconciliation };
}

function appendEvent(
  event: MessageEvent<string>,
  lastSequence: React.RefObject<number>,
  setEvents: React.Dispatch<React.SetStateAction<ActivityEvent[]>>,
  setAssistantTextParts: React.Dispatch<React.SetStateAction<AssistantTextPart[]>>,
  setReconciliation: React.Dispatch<React.SetStateAction<ReconciliationSignal>>,
): void {
  try {
    const value = JSON.parse(event.data) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    const parsed = value as Partial<ActivityEvent>;
    if (
      !Number.isSafeInteger(parsed.globalSequence) ||
      (parsed.globalSequence ?? 0) < 1 ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.type !== 'string' ||
      typeof parsed.level !== 'string' ||
      typeof parsed.ingestedAt !== 'string' ||
      !isRecord(parsed.payload)
    ) {
      return;
    }
    const activity = parsed as ActivityEvent;
    if (activity.globalSequence <= lastSequence.current) return;
    lastSequence.current = activity.globalSequence;
    setEvents((current) => [...current, activity].slice(-100));
    if (isReconciliationEvent(activity.type)) {
      setReconciliation((current) => ({
        version: current.version + 1,
        sessionId: activity.sessionId,
      }));
    }
    const textPart = assistantTextPart(activity);
    if (textPart !== undefined) {
      setAssistantTextParts((current) => {
        const existing = current.find(
          (item) =>
            item.sessionId === textPart.sessionId &&
            item.messageId === textPart.messageId &&
            item.partId === textPart.partId,
        );
        if (existing !== undefined && existing.globalSequence >= textPart.globalSequence) {
          return current;
        }
        return [
          ...current.filter(
            (item) =>
              item.sessionId !== textPart.sessionId ||
              item.messageId !== textPart.messageId ||
              item.partId !== textPart.partId,
          ),
          { ...textPart, firstSequence: existing?.firstSequence ?? textPart.globalSequence },
        ]
          .sort((left, right) => left.globalSequence - right.globalSequence)
          .slice(-100);
      });
    }
  } catch {
    // Malformed untrusted stream data cannot affect the control state.
  }
}

function parseSnapshot(event: MessageEvent<string>): StreamSnapshot | undefined {
  try {
    if (!/^\d{1,16}$/u.test(event.lastEventId)) return undefined;
    const highWater = Number(event.lastEventId);
    const value = JSON.parse(event.data) as unknown;
    if (!Number.isSafeInteger(highWater) || highWater < 0 || !isRecord(value)) return undefined;
    const sessions = value['sessions'];
    if (!Array.isArray(sessions) || !sessions.every(isSession)) return undefined;
    return { highWater, sessions };
  } catch {
    return undefined;
  }
}

function isReconciliationEvent(type: string): boolean {
  return ['session.status', 'approval.pending', 'approval.resolved', 'message.updated'].includes(
    type,
  );
}

function isSession(value: unknown): value is Session {
  if (!isRecord(value)) return false;
  return (
    safeIdentity(value['id']) &&
    safeIdentity(value['projectId']) &&
    typeof value['adapterType'] === 'string' &&
    typeof value['state'] === 'string' &&
    typeof value['controlStatus'] === 'string' &&
    Number.isSafeInteger(value['retryCount']) &&
    typeof value['createdAt'] === 'string' &&
    typeof value['updatedAt'] === 'string' &&
    Number.isSafeInteger(value['version'])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assistantTextPart(event: ActivityEvent): AssistantTextPart | undefined {
  if (event.type !== 'message.text.updated') return undefined;
  const messageId = event.payload['messageId'];
  const partId = event.payload['partId'];
  const role = event.payload['role'];
  const text = event.payload['text'];
  if (
    !safeIdentity(event.sessionId) ||
    !safeIdentity(messageId) ||
    !safeIdentity(partId) ||
    role !== 'assistant' ||
    typeof text !== 'string' ||
    text.length < 1 ||
    text.includes('\0') ||
    new TextEncoder().encode(text).byteLength > 64 * 1024
  ) {
    return undefined;
  }
  return {
    sessionId: event.sessionId,
    messageId,
    partId,
    text,
    firstSequence: event.globalSequence,
    globalSequence: event.globalSequence,
  };
}

function safeIdentity(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= 512 && !value.includes('\0')
  );
}
