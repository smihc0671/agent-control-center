import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './control-api.js';
import { SessionDetail } from './session-detail.js';
import type {
  Project,
  Session,
  ActivityEvent,
  ManualModelChoice,
  MetricsSnapshot,
  GitSummary,
  OmniRouteSummary,
} from './types.js';
import type { AssistantTextPart, ReconciliationSignal, StreamStatus } from './use-event-stream.js';
import { EmptyState, Notice, Status, message, projectName, stateTone, humanize } from './ui.js';

export function Sessions(props: {
  readonly executionHeld: boolean;
  readonly recentPassword: boolean;
  readonly projects: Project[];
  readonly sessions: Session[];
  readonly selected?: Session;
  readonly events: ActivityEvent[];
  readonly assistantTextParts: AssistantTextPart[];
  readonly reconciliation: ReconciliationSignal;
  readonly streamStatus: StreamStatus;
  readonly metrics: MetricsSnapshot | undefined;
  readonly git: GitSummary | undefined;
  readonly omniroute: OmniRouteSummary | undefined;
  readonly onSelect: (id: string) => void;
  readonly onSession: (session: Session) => void;
  readonly onDeleted: (sessionId: string) => void;
}) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [modelChoice, setModelChoice] = useState<ManualModelChoice>('auto');
  const [firstPrompt, setFirstPrompt] = useState('');
  const [projectId, setProjectId] = useState(props.projects[0]?.id ?? '');
  const startKey = useRef(`start_${crypto.randomUUID().replaceAll('-', '')}`);
  useEffect(() => {
    if (!props.projects.some((project) => project.id === projectId)) {
      setProjectId(props.projects[0]?.id ?? '');
    }
  }, [projectId, props.projects]);
  const start = async (event: FormEvent) => {
    event.preventDefault();
    const project = props.projects.find((item) => item.id === projectId) ?? props.projects[0];
    if (project === undefined || firstPrompt.trim().length === 0 || props.executionHeld) return;
    setStarting(true);
    setError(undefined);
    try {
      if (!navigator.onLine) throw new Error('Offline. Session starts are not queued.');
      props.onSession(
        (await api.startSession(project.id, modelChoice, firstPrompt, startKey.current)).session,
      );
      setFirstPrompt('');
      startKey.current = `start_${crypto.randomUUID().replaceAll('-', '')}`;
    } catch (cause) {
      setError(message(cause));
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="console-page">
      <header className="console-heading">
        <div>
          <p className="eyebrow">Live agent workspace</p>
          <h2>Execution Console</h2>
          <p>Authenticated control and verified agent activity from the host.</p>
        </div>
        <Status tone={props.streamStatus === 'live' ? 'good' : 'neutral'}>
          {props.streamStatus === 'live' ? 'Live channel' : props.streamStatus}
        </Status>
      </header>
      <aside className="panel session-list console-sessions" aria-label="Managed sessions">
        <div className="section-heading compact-heading">
          <div>
            <p className="panel-kicker">Workspace</p>
            <h2>Managed sessions</h2>
          </div>
          <span className="count-badge">{props.sessions.length}</span>
        </div>
        <form className="start-controls" onSubmit={(event) => void start(event)}>
          <label>
            Project
            <select
              aria-label="Project"
              value={projectId}
              onChange={(event) => {
                setProjectId(event.target.value);
              }}
            >
              {props.projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.displayName}
                </option>
              ))}
            </select>
          </label>
          <label>
            Model route
            <select
              aria-label="Model route"
              value={modelChoice}
              onChange={(event) => {
                setModelChoice(event.target.value as ManualModelChoice);
              }}
            >
              <option value="auto">Auto</option>
              <option value="simple">Simple</option>
              <option value="balanced">Balanced</option>
              <option value="strong">Strong</option>
            </select>
          </label>
          <label>
            First prompt
            <textarea
              aria-label="First prompt"
              maxLength={64 * 1024}
              rows={3}
              value={firstPrompt}
              onChange={(event) => {
                setFirstPrompt(event.target.value);
              }}
              placeholder="Describe the first task"
            />
          </label>
          <button
            className="secondary-button"
            disabled={
              starting ||
              props.executionHeld ||
              props.projects.length === 0 ||
              firstPrompt.trim().length === 0
            }
            type="submit"
          >
            {starting ? 'Starting...' : 'Start session'}
          </button>
        </form>
        {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
        {props.projects.length === 0 ? (
          <EmptyState>Register a project before starting a session.</EmptyState>
        ) : null}
        {props.sessions.length === 0 ? (
          <EmptyState>No session history is available.</EmptyState>
        ) : (
          props.sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              project={projectName(props.projects, session.projectId)}
              selected={props.selected?.id === session.id}
              onSelect={props.onSelect}
              onDeleted={props.onDeleted}
            />
          ))
        )}
      </aside>
      {props.selected === undefined ? (
        <section className="panel console-empty">
          <EmptyState>Select or start a managed session to open the live console.</EmptyState>
        </section>
      ) : (
        <SessionDetail key={props.selected.id} {...props} session={props.selected} />
      )}
    </div>
  );
}

function SessionRow(props: {
  readonly session: Session;
  readonly project: string;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
  readonly onDeleted: (id: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const deletable =
    ['stopped', 'failed', 'completed'].includes(props.session.state) &&
    props.session.controlStatus === 'normal';
  const remove = async () => {
    setDeleting(true);
    setError(undefined);
    try {
      await api.deleteSession(props.session);
      props.onDeleted(props.session.id);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDeleting(false);
    }
  };
  return (
    <article className={`session-row ${props.selected ? 'selected' : ''}`}>
      <button
        className="session-select"
        aria-label={`${props.project} ${props.session.modelId ?? props.session.adapterType} ${humanize(props.session.state)}`}
        onClick={() => {
          props.onSelect(props.session.id);
        }}
      >
        <span className="session-copy">
          <strong>{props.project}</strong>
          <small>{props.session.modelId ?? props.session.adapterType}</small>
        </span>
        <Status tone={stateTone(props.session.state)}>{humanize(props.session.state)}</Status>
      </button>
      {deletable ? (
        <button
          className="session-delete"
          aria-label={`Delete ${props.project} session ${shortSessionId(props.session.id)}`}
          title="Delete session"
          onClick={() => {
            setConfirming(true);
            setError(undefined);
          }}
        >
          Delete
        </button>
      ) : null}
      {confirming ? (
        <div
          className="session-delete-confirm"
          role="group"
          aria-label="Delete session confirmation"
        >
          <p>
            Delete session {shortSessionId(props.session.id)} from {props.project}? This removes it
            from Agent Control Center. Project files will not be deleted.
          </p>
          {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
          <div className="confirm-row">
            <button
              className="quiet-button"
              disabled={deleting}
              onClick={() => {
                setConfirming(false);
              }}
            >
              Cancel
            </button>
            <button className="danger-button" disabled={deleting} onClick={() => void remove()}>
              {deleting ? 'Deleting...' : 'Delete session'}
            </button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

function shortSessionId(id: string): string {
  return id.length <= 12 ? id : id.slice(-8);
}
