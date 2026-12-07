import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from './api.js';
import { api } from './control-api.js';
import { ActiveRuntimeIndicator } from './active-runtime-indicator.js';
import { Activity, SafetyPanel } from './secondary-views.js';
import { Sessions } from './sessions-view.js';
import { Users } from './user-management.js';
import type {
  GitSummary,
  MetricsSnapshot,
  OmniRouteSummary,
  Project,
  Session,
  CurrentUser,
} from './types.js';
import {
  ConnectionBanner,
  EmptyState,
  FieldError,
  LoadingScreen,
  message,
  Notice,
  PageTitle,
  Status,
} from './ui.js';
import { useEventStream } from './use-event-stream.js';
import { useEmergencyControl } from './use-emergency-control.js';
import { EmergencyStatus } from './emergency-status.js';

type View = 'projects' | 'sessions' | 'activity' | 'safety' | 'users';

export function App() {
  const [auth, setAuth] = useState<'loading' | 'signed_out' | 'signed_in'>('loading');
  const [recentPassword, setRecentPassword] = useState(false);
  const [currentUser, setCurrentUser] = useState<CurrentUser>();
  const [view, setView] = useState<View>('sessions');
  const [projects, setProjects] = useState<Project[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();
  const [metrics, setMetrics] = useState<MetricsSnapshot>();
  const [git, setGit] = useState<GitSummary>();
  const [omniroute, setOmniroute] = useState<OmniRouteSummary>();
  const gitProjectId = useRef<string | undefined>(undefined);
  const sessionBaselineGeneration = useRef(0);
  const stream = useEventStream(auth === 'signed_in');
  const emergency = useEmergencyControl(auth === 'signed_in');
  const selectView = (next: View) => {
    setView(next);
    if (next === 'safety') void emergency.refresh();
  };
  const loadGit = (projectId: string) => {
    gitProjectId.current = projectId;
    setGit(undefined);
    void api.git(projectId).then(
      (summary) => {
        if (gitProjectId.current === projectId) setGit(summary);
      },
      () => {
        if (gitProjectId.current === projectId) setGit(undefined);
      },
    );
  };
  const onSession = (session: Session) => {
    setSessions((current) => mergeSession(current, session));
    setSelectedId(session.id);
    if (gitProjectId.current !== session.projectId) loadGit(session.projectId);
  };
  const onDeletedSession = (sessionId: string) => {
    const remaining = sessions.filter((item) => item.id !== sessionId);
    setSessions(remaining);
    if (selectedId === sessionId) setSelectedId(remaining[0]?.id);
  };
  useEffect(() => {
    void api.session().then(
      (session) => {
        setRecentPassword(session.recentPassword);
        setCurrentUser(session.user ?? { id: 'owner', username: 'owner', role: 'OWNER' });
        setAuth('signed_in');
      },
      async () => {
        setRecentPassword(false);
        await api.bootstrapLogin().catch(() => undefined);
        setAuth('signed_out');
      },
    );
  }, []);
  useEffect(() => {
    if (auth !== 'signed_in') return;
    const baselineGeneration = sessionBaselineGeneration.current;
    void Promise.all([api.projects(), api.sessions()]).then(
      ([projectResult, sessionResult]) => {
        setProjects(projectResult.projects);
        if (sessionBaselineGeneration.current === baselineGeneration)
          setSessions((current) => reconcileSessionList(current, sessionResult.sessions));
        setSelectedId((current) => current ?? sessionResult.sessions[0]?.id);
        setError(undefined);
        const projectId = sessionResult.sessions[0]?.projectId ?? projectResult.projects[0]?.id;
        if (projectId !== undefined) loadGit(projectId);
      },
      (cause: unknown) => {
        setError(message(cause));
      },
    );
    void api.metrics().then(setMetrics, () => {
      setMetrics(undefined);
    });
    let cancelled = false;
    let timer: number | undefined;
    const refreshRuntime = async () => {
      try {
        const summary = await api.omniroute();
        if (!cancelled) setOmniroute(summary);
      } catch {
        if (!cancelled) setOmniroute(undefined);
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void refreshRuntime(), 3_000);
      }
    };
    void refreshRuntime();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [auth]);
  useEffect(() => {
    const snapshot = stream.snapshot;
    if (snapshot === undefined) return;
    sessionBaselineGeneration.current += 1;
    setSessions((current) => reconcileSessionList(current, snapshot.sessions));
    setSelectedId((current) =>
      current !== undefined && snapshot.sessions.some((session) => session.id === current)
        ? current
        : snapshot.sessions[0]?.id,
    );
  }, [stream.snapshot]);
  useEffect(() => {
    if (auth !== 'signed_in' || stream.reconciliation.version === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const baselineGeneration = sessionBaselineGeneration.current;
      void api.sessions().then(
        (result) => {
          if (
            !cancelled &&
            sessionBaselineGeneration.current === baselineGeneration &&
            Array.isArray(result.sessions)
          )
            setSessions((current) => reconcileSessionList(current, result.sessions));
        },
        () => undefined,
      );
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [auth, stream.reconciliation.version]);
  const hasActiveSession = sessions.some((session) =>
    ['starting', 'running', 'waiting', 'waiting_for_approval'].includes(session.state),
  );
  useEffect(() => {
    if (auth !== 'signed_in') return;
    let cancelled = false;
    const timer = window.setInterval(
      () => {
        const baselineGeneration = sessionBaselineGeneration.current;
        void api.sessions().then(
          (result) => {
            if (
              !cancelled &&
              sessionBaselineGeneration.current === baselineGeneration &&
              Array.isArray(result.sessions)
            )
              setSessions((current) => reconcileSessionList(current, result.sessions));
          },
          () => undefined,
        );
      },
      hasActiveSession ? 15_000 : 60_000,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [auth, hasActiveSession]);
  const selected = sessions.find((session) => session.id === selectedId);
  useEffect(() => {
    if (selected === undefined && sessions.length > 0) setSelectedId(sessions[0]?.id);
  }, [selected, selectedId, sessions]);
  useEffect(() => {
    if (selected !== undefined && gitProjectId.current !== selected.projectId)
      loadGit(selected.projectId);
  }, [selected]);
  if (auth === 'loading') return <LoadingScreen />;
  if (auth === 'signed_out')
    return (
      <Login
        onAuthenticated={(user) => {
          setCurrentUser(user);
          setAuth('signed_in');
          setRecentPassword(true);
        }}
      />
    );
  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">
            AC
          </span>
          <div>
            <p className="eyebrow">Remote operator</p>
            <h1>Agent Control Center</h1>
            <small>{currentUser?.username}</small>
          </div>
        </div>
        <div className="topbar-actions">
          <ActiveRuntimeIndicator summary={omniroute} />
          <Status tone={stream.status === 'live' ? 'good' : 'neutral'}>{stream.status}</Status>
          <button className="quiet-button" onClick={() => void logout(setAuth)}>
            Sign out
          </button>
        </div>
      </header>
      <ConnectionBanner status={stream.status} />
      <EmergencyStatus
        control={emergency}
        owner={currentUser?.role === 'OWNER'}
        onOpen={() => {
          selectView('safety');
        }}
      />
      {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
      <main id="main-content" className="main-content">
        {view === 'projects' ? (
          <Projects
            projects={projects}
            canManage={currentUser?.role === 'OWNER'}
            onCreated={(project) => {
              setProjects((current) => [
                project,
                ...current.filter((item) => item.id !== project.id),
              ]);
            }}
          />
        ) : null}
        {view === 'sessions' ? (
          <Sessions
            executionHeld={emergency.uncertain || emergency.gate?.status !== 'unlocked'}
            recentPassword={recentPassword}
            projects={projects}
            sessions={sessions}
            {...(selected === undefined ? {} : { selected })}
            events={stream.events}
            assistantTextParts={stream.assistantTextParts}
            reconciliation={stream.reconciliation}
            streamStatus={stream.status}
            metrics={metrics}
            git={git}
            omniroute={omniroute}
            onSelect={(id) => {
              setSelectedId(id);
              const session = sessions.find((item) => item.id === id);
              if (session !== undefined && gitProjectId.current !== session.projectId)
                loadGit(session.projectId);
            }}
            onSession={onSession}
            onDeleted={onDeletedSession}
          />
        ) : null}
        {view === 'activity' ? <Activity events={stream.events} status={stream.status} /> : null}
        {view === 'safety' && currentUser?.role === 'OWNER' ? (
          <SafetyPanel api={api} recentPassword={recentPassword} control={emergency} />
        ) : null}
        {view === 'users' && currentUser?.role === 'OWNER' ? <Users projects={projects} /> : null}
      </main>
      <nav className="tabbar" aria-label="Primary navigation">
        <Tab view="sessions" current={view} label="Console" glyph="⌁" onSelect={selectView} />
        <Tab view="projects" current={view} label="Projects" glyph="P" onSelect={selectView} />
        <Tab view="activity" current={view} label="Events" glyph="E" onSelect={selectView} />
        {currentUser?.role === 'OWNER' ? (
          <Tab view="safety" current={view} label="Safety" glyph="!" onSelect={selectView} />
        ) : null}
        {currentUser?.role === 'OWNER' ? (
          <Tab view="users" current={view} label="Users" glyph="U" onSelect={selectView} />
        ) : null}
      </nav>
    </div>
  );
}

function Login({ onAuthenticated }: { readonly onAuthenticated: (user: CurrentUser) => void }) {
  const [username, setUsername] = useState('owner');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      const user = await api.login(username, password);
      onAuthenticated(user);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <main className="login-screen">
      <section className="login-card" aria-labelledby="login-title">
        <p className="eyebrow">Private control plane</p>
        <h1 id="login-title">Return to your agents</h1>
        <p className="muted">Sign in with your local Agent Control Center account.</p>
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="username">Username</label>
          <input
            id="username"
            autoComplete="username"
            required
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
            }}
          />
          <label htmlFor="password">Owner password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
          {error === undefined ? null : (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <button className="primary-button" disabled={pending}>
            {pending ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}

function Projects({
  projects,
  canManage,
  onCreated,
}: {
  readonly projects: Project[];
  readonly canManage: boolean;
  readonly onCreated: (project: Project) => void;
}) {
  const [newName, setNewName] = useState('');
  const [createErrors, setCreateErrors] = useState<Readonly<Record<string, string>>>({});
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setErrors({});
    try {
      const project = await api.registerProject(name, path);
      onCreated(project);
      setName('');
      setPath('');
    } catch (cause) {
      setErrors(
        cause instanceof ApiError && Object.keys(cause.fields).length > 0
          ? cause.fields
          : { form: message(cause) },
      );
    } finally {
      setPending(false);
    }
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    setCreating(true);
    setCreateErrors({});
    try {
      const project = await api.createProject(newName);
      onCreated(project);
      setNewName('');
    } catch (cause) {
      setCreateErrors(
        cause instanceof ApiError && Object.keys(cause.fields).length > 0
          ? cause.fields
          : { form: message(cause) },
      );
    } finally {
      setCreating(false);
    }
  };
  return (
    <div className="content-stack">
      <PageTitle
        title="Projects"
        description="Create a host project by name or register an existing validated workspace."
      />
      {canManage ? (
        <section className="panel">
          <h2>Create new project</h2>
          <form onSubmit={(event) => void create(event)}>
            <label htmlFor="new-project-name">Project name</label>
            <input
              id="new-project-name"
              value={newName}
              maxLength={100}
              onChange={(event) => {
                setNewName(event.target.value);
              }}
              aria-describedby="new-project-name-error new-project-location"
              placeholder="RemoteTestApp"
              required
            />
            <FieldError id="new-project-name-error" value={createErrors['name']} />
            <p id="new-project-location" className="project-location">
              Project location: <code>F:\Projects\{newName.trim() || '<project-name>'}</code>
            </p>
            <FieldError value={createErrors['form']} />
            <button className="primary-button" disabled={creating}>
              {creating ? 'Creating...' : 'Create project'}
            </button>
          </form>
        </section>
      ) : null}
      {canManage ? (
        <section className="panel">
          <h2>Register existing workspace</h2>
          <form onSubmit={(event) => void submit(event)}>
            <label htmlFor="project-name">Display name</label>
            <input
              id="project-name"
              value={name}
              maxLength={100}
              onChange={(event) => {
                setName(event.target.value);
              }}
              aria-describedby="project-name-error"
              required
            />
            <FieldError id="project-name-error" value={errors['displayName']} />
            <label htmlFor="project-path">Local path</label>
            <input
              id="project-path"
              value={path}
              onChange={(event) => {
                setPath(event.target.value);
              }}
              placeholder="F:\Projects\MyApp"
              aria-describedby="project-path-error"
              required
            />
            <FieldError id="project-path-error" value={errors['path']} />
            <FieldError value={errors['form']} />
            <button className="primary-button" disabled={pending}>
              {pending ? 'Validating...' : 'Register existing workspace'}
            </button>
          </form>
        </section>
      ) : null}
      <section className="panel" aria-labelledby="registered-projects">
        <h2 id="registered-projects">Registered</h2>
        {projects.length === 0 ? (
          <EmptyState>No projects are registered yet.</EmptyState>
        ) : (
          projects.map((project) => (
            <article className="list-card" key={project.id}>
              <div>
                <strong>{project.displayName}</strong>
                <p className="path-text">{project.path}</p>
              </div>
              <Status tone="neutral">OpenCode</Status>
            </article>
          ))
        )}
      </section>
    </div>
  );
}

function Tab({
  view,
  current,
  label,
  glyph,
  onSelect,
}: {
  readonly view: View;
  readonly current: View;
  readonly label: string;
  readonly glyph: string;
  readonly onSelect: (view: View) => void;
}) {
  return (
    <button
      aria-current={current === view ? 'page' : undefined}
      onClick={() => {
        onSelect(view);
      }}
    >
      <span className="nav-glyph" aria-hidden="true">
        {glyph}
      </span>
      <span>{label}</span>
    </button>
  );
}
async function logout(setAuth: (value: 'signed_out') => void): Promise<void> {
  try {
    await api.logout();
  } finally {
    await api.bootstrapLogin().catch(() => undefined);
    setAuth('signed_out');
  }
}
function mergeSession(current: Session[], incoming: Session): Session[] {
  const index = current.findIndex((session) => session.id === incoming.id);
  if (index === -1) return [incoming, ...current];
  const existing = current[index];
  if (existing === undefined || existing.version >= incoming.version) return current;
  return current.map((session) => (session.id === incoming.id ? incoming : session));
}
function reconcileSessionList(current: Session[], incoming: readonly Session[]): Session[] {
  const currentById = new Map(current.map((session) => [session.id, session]));
  return incoming.map((session) => {
    const existing = currentById.get(session.id);
    return existing !== undefined && existing.version > session.version ? existing : session;
  });
}
