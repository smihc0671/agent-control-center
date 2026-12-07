import { useEffect, useState, type FormEvent } from 'react';
import { api } from './control-api.js';
import type { ManagedUser, Project } from './types.js';
import { message, Notice, PageTitle, Status } from './ui.js';

export function Users({ projects }: { readonly projects: Project[] }) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => {
    void api.users().then(
      (result) => {
        setUsers(result.users);
      },
      (cause: unknown) => {
        setError(message(cause));
      },
    );
  }, []);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const user = await api.createUser(username, password, projectIds);
      setUsers((current) => [...current, user]);
      setUsername('');
      setPassword('');
      setProjectIds([]);
      setError(undefined);
    } catch (cause) {
      setError(message(cause));
    }
  };
  const replace = (user: ManagedUser) => {
    setUsers((current) => current.map((item) => (item.id === user.id ? user : item)));
  };
  return (
    <div className="content-stack">
      <PageTitle
        title="Users"
        description="Manage the two trusted collaborator accounts and project access."
      />
      <section className="panel">
        <h2>Add user</h2>
        <form onSubmit={(event) => void create(event)}>
          <label htmlFor="new-username">Username</label>
          <input
            id="new-username"
            value={username}
            required
            onChange={(event) => {
              setUsername(event.target.value);
            }}
          />
          <label htmlFor="new-password">Initial password</label>
          <input
            id="new-password"
            type="password"
            minLength={16}
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
          <ProjectChecks projects={projects} selected={projectIds} onChange={setProjectIds} />
          <button className="primary-button">Add collaborator</button>
        </form>
        {error === undefined ? null : <Notice tone="danger">{error}</Notice>}
      </section>
      {users.map((user) => (
        <UserCard key={user.id} user={user} projects={projects} onChange={replace} />
      ))}
    </div>
  );
}

function UserCard(props: {
  readonly user: ManagedUser;
  readonly projects: Project[];
  readonly onChange: (user: ManagedUser) => void;
}) {
  const [selected, setSelected] = useState([...props.user.allowedProjectIds]);
  const [password, setPassword] = useState('');
  if (props.user.role === 'OWNER') {
    return (
      <section className="panel">
        <h2>{props.user.username}</h2>
        <Status tone="neutral">Owner</Status>
        <p>Owner has access to every project.</p>
      </section>
    );
  }
  return (
    <section className="panel">
      <div className="section-heading">
        <h2>{props.user.username}</h2>
        <Status tone={props.user.enabled ? 'good' : 'neutral'}>
          {props.user.enabled ? 'Enabled' : 'Disabled'}
        </Status>
      </div>
      <ProjectChecks projects={props.projects} selected={selected} onChange={setSelected} />
      <div className="confirm-row">
        <button
          className="secondary-button"
          onClick={() =>
            void api.updateUser(props.user.id, props.user.enabled, selected).then(props.onChange)
          }
        >
          Save access
        </button>
        <button
          className="danger-button"
          onClick={() =>
            void api.updateUser(props.user.id, !props.user.enabled, selected).then(props.onChange)
          }
        >
          {props.user.enabled ? 'Disable user' : 'Enable user'}
        </button>
      </div>
      <label htmlFor={`password-${props.user.id}`}>New password</label>
      <input
        id={`password-${props.user.id}`}
        type="password"
        minLength={16}
        value={password}
        onChange={(event) => {
          setPassword(event.target.value);
        }}
      />
      <button
        className="secondary-button"
        disabled={password.length < 16}
        onClick={() =>
          void api.changeUserPassword(props.user.id, password).then((user) => {
            props.onChange(user);
            setPassword('');
          })
        }
      >
        Change password
      </button>
    </section>
  );
}

function ProjectChecks(props: {
  readonly projects: Project[];
  readonly selected: readonly string[];
  readonly onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset>
      <legend>Allowed projects</legend>
      {props.projects.map((project) => (
        <label key={project.id}>
          <input
            type="checkbox"
            checked={props.selected.includes(project.id)}
            onChange={(event) => {
              props.onChange(
                event.target.checked
                  ? [...props.selected, project.id]
                  : props.selected.filter((id) => id !== project.id),
              );
            }}
          />{' '}
          {project.displayName}
        </label>
      ))}
    </fieldset>
  );
}
