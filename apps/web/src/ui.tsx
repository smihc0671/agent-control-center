import type { ReactNode } from 'react';

import type { ActivityEvent, Project, Session } from './types.js';
import type { StreamStatus } from './use-event-stream.js';

export function PageTitle(props: { readonly title: string; readonly description: string }) {
  return (
    <header className="page-title">
      <p className="eyebrow">Control workspace</p>
      <h2>{props.title}</h2>
      <p>{props.description}</p>
    </header>
  );
}

export function Status(props: {
  readonly tone: 'good' | 'warning' | 'danger' | 'neutral';
  readonly children: ReactNode;
}) {
  return <span className={`status ${props.tone}`}>{props.children}</span>;
}

export function Notice(props: {
  readonly tone: 'danger' | 'warning';
  readonly children: ReactNode;
}) {
  return (
    <div className={`notice ${props.tone}`} role="alert">
      {props.children}
    </div>
  );
}

export function EmptyState({ children }: { readonly children: ReactNode }) {
  return <p className="empty-state">{children}</p>;
}

export function FieldError({
  id,
  value,
}: {
  readonly id?: string | undefined;
  readonly value?: string | undefined;
}) {
  return value === undefined ? null : (
    <p id={id} className="field-error">
      {value}
    </p>
  );
}

export function LoadingScreen() {
  return (
    <main className="loading-screen">
      <div className="loading-mark" />
      <p>Securing control channel...</p>
    </main>
  );
}

export function stateTone(state: Session['state']): 'good' | 'warning' | 'danger' | 'neutral' {
  if (state === 'running' || state === 'completed') return 'good';
  if (state === 'failed') return 'danger';
  if (state === 'waiting_for_approval') return 'warning';
  return 'neutral';
}

export function projectName(projects: Project[], id: string): string {
  return projects.find((project) => project.id === id)?.displayName ?? 'Unknown project';
}

export function humanize(value: string): string {
  return value.replaceAll(/[._-]+/gu, ' ').replace(/^./u, (character) => character.toUpperCase());
}

export function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Unknown time'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'The request failed safely.';
}

export function ConnectionBanner({
  status,
  compact = false,
}: {
  readonly status: StreamStatus;
  readonly compact?: boolean;
}) {
  if (status === 'live' && !compact) return null;
  const text =
    status === 'live'
      ? 'Live updates connected'
      : status === 'offline'
        ? 'Offline. Control actions are disabled and never queued.'
        : status === 'reconnecting'
          ? 'Live updates interrupted. Reconnecting...'
          : 'Connecting to live updates...';
  return (
    <div className={`connection-banner ${status}`} role="status">
      <span className="connection-dot" />
      {text}
    </div>
  );
}

export function EventRow({ event }: { readonly event: ActivityEvent }) {
  return (
    <article className="event-row">
      <span className={`event-mark ${event.level}`} />
      <div>
        <strong>{humanize(event.type)}</strong>
        <p>{formatTime(event.ingestedAt)}</p>
      </div>
    </article>
  );
}
