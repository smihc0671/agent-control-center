import type {
  ApiErrorBody,
  ExecutionGateState,
  GitSummary,
  MetricsSnapshot,
  OmniRouteSummary,
  Project,
  Session,
  ManualSessionView,
  ManualModelChoice,
  CurrentUser,
  ManagedUser,
} from './types.js';
import { approvalList } from './approval-data.js';
import { executionGate, emergencyResult, unlockResult } from './emergency-data.js';
import type { StorageStatus } from './storage-status.js';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Readonly<Record<string, string>>;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error?.message ?? 'The server could not complete the request.');
    this.name = 'ApiError';
    this.status = status;
    this.code = body.error?.code ?? 'unknown_error';
    this.fields = body.error?.fields ?? {};
  }
}

export class ApiClient {
  #csrfToken: string | undefined;

  setCsrfToken(token: string): void {
    this.#csrfToken = token;
  }

  async bootstrapLogin(): Promise<void> {
    const result = await request<{ csrfToken: string }>('/api/auth/bootstrap');
    this.#csrfToken = result.csrfToken;
  }

  async session(): Promise<{ authenticated: true; recentPassword: boolean; user?: CurrentUser }> {
    const result = await request<{
      authenticated: true;
      csrfToken: string;
      recentPassword: boolean;
      user?: CurrentUser;
    }>('/api/auth/session');
    this.#csrfToken = result.csrfToken;
    return result;
  }

  async login(username: string, password: string): Promise<CurrentUser> {
    const result = await this.mutate<{ csrfToken: string; user: CurrentUser }>('/api/auth/login', {
      username,
      password,
    });
    this.#csrfToken = result.csrfToken;
    return result.user;
  }

  async logout(): Promise<void> {
    await this.mutate('/api/auth/logout', {});
    this.#csrfToken = undefined;
  }

  projects(): Promise<{ projects: Project[] }> {
    return request('/api/projects');
  }

  registerProject(displayName: string, path: string): Promise<Project> {
    return this.mutate('/api/projects', { displayName, path });
  }

  createProject(name: string): Promise<Project> {
    return this.mutate('/api/projects/create', { name });
  }

  users(): Promise<{ users: ManagedUser[] }> {
    return request('/api/users');
  }

  createUser(
    username: string,
    password: string,
    projectIds: readonly string[],
  ): Promise<ManagedUser> {
    return this.mutate('/api/users', { username, password, projectIds });
  }

  updateUser(
    userId: string,
    enabled: boolean,
    projectIds: readonly string[],
  ): Promise<ManagedUser> {
    return this.mutate(
      `/api/users/${encodeURIComponent(userId)}`,
      { enabled, projectIds },
      'PATCH',
    );
  }

  changeUserPassword(userId: string, password: string): Promise<ManagedUser> {
    return this.mutate(`/api/users/${encodeURIComponent(userId)}/password`, { password });
  }

  sessions(): Promise<{ sessions: Session[] }> {
    return request('/api/sessions');
  }

  manualSession(sessionId: string): Promise<ManualSessionView> {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/manual-view`);
  }

  async approvals(sessionId: string) {
    return approvalList(
      await request<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`),
      sessionId,
    );
  }

  metrics(): Promise<MetricsSnapshot> {
    return request('/api/host/metrics');
  }

  git(projectId: string): Promise<GitSummary> {
    return request(`/api/projects/${encodeURIComponent(projectId)}/git`);
  }

  omniroute(): Promise<OmniRouteSummary> {
    return request('/api/integrations/omniroute/summary');
  }

  async executionGate(): Promise<ExecutionGateState> {
    return executionGate(await request<unknown>('/api/execution-gate'));
  }

  async emergencyStop(idempotencyKey: string) {
    return emergencyResult(
      await this.mutate<unknown>('/api/emergency-stop', { idempotencyKey }, 'POST', 503),
    );
  }
  async storage(): Promise<StorageStatus> {
    const value = await request<unknown>('/api/host/storage');
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error('Storage state unavailable.');
    const v = value as Record<string, unknown>;
    if (
      (v['status'] !== 'ready' && v['status'] !== 'blocked') ||
      typeof v['reason'] !== 'string' ||
      v['reason'].length > 64
    )
      throw new Error('Storage state unavailable.');
    for (const key of ['dataBytes', 'freeBytes', 'backupBytes'])
      if (
        v[key] !== undefined &&
        (typeof v[key] !== 'number' || !Number.isSafeInteger(v[key]) || v[key] < 0)
      )
        throw new Error('Storage accounting unavailable.');
    if (v['retentionHeld'] !== undefined && v['retentionHeld'] !== true)
      throw new Error('Storage hold state unavailable.');
    return {
      status: v['status'],
      reason: v['reason'],
      ...(v['retentionHeld'] === true ? { retentionHeld: true as const } : {}),
      ...(v['dataBytes'] === undefined ? {} : { dataBytes: v['dataBytes'] as number }),
      ...(v['freeBytes'] === undefined ? {} : { freeBytes: v['freeBytes'] as number }),
      ...(v['backupBytes'] === undefined ? {} : { backupBytes: v['backupBytes'] as number }),
    };
  }

  async unlockExecution(expectedGeneration: number): Promise<ExecutionGateState> {
    const result = await this.mutate<unknown>('/api/execution-gate/unlock', {
      expectedGeneration,
      idempotencyKey: key('unlock'),
    });
    return unlockResult(result);
  }

  startSession(
    projectId: string,
    modelChoice: ManualModelChoice,
    firstPrompt: string,
    idempotencyKey: string,
  ): Promise<{
    session: Session;
    firstPrompt: { promptId: string; sentAt: string; acceptedAt: string };
  }> {
    return this.mutate('/api/sessions', {
      projectId,
      disposable: false,
      modelChoice,
      firstPrompt,
      idempotencyKey,
    });
  }

  prompt(sessionId: string, projectId: string, text: string, idempotencyKey: string) {
    return this.mutate<{ promptId: string; sentAt: string; acceptedAt: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/prompts`,
      { projectId, text, disposable: false, idempotencyKey },
    );
  }

  stop(
    session: Session,
    idempotencyKey: string,
  ): Promise<{
    session: Session;
    status: 'stopped' | 'already_exited' | 'stop_failed';
    forced: boolean;
    latchLocked: boolean;
  }> {
    return this.mutate(`/api/sessions/${encodeURIComponent(session.id)}/stop`, {
      projectId: session.projectId,
      expectedVersion: session.version,
      idempotencyKey,
    });
  }

  deleteSession(session: Session): Promise<{ sessionId: string; status: 'deleted' }> {
    return this.mutate(`/api/sessions/${encodeURIComponent(session.id)}/delete`, {
      projectId: session.projectId,
      expectedVersion: session.version,
    });
  }

  decideApproval(input: {
    approvalId: string;
    projectId: string;
    sessionId: string;
    expectedVersion: number;
    decision: 'approve_once' | 'deny';
    idempotencyKey: string;
  }): Promise<{
    approvalId: string;
    state: 'approved' | 'denied';
    nativeDelivery: 'confirmed';
    version: number;
  }> {
    return this.mutate(`/api/approvals/${encodeURIComponent(input.approvalId)}/decision`, {
      projectId: input.projectId,
      sessionId: input.sessionId,
      expectedVersion: input.expectedVersion,
      decision: input.decision,
      idempotencyKey: input.idempotencyKey,
    });
  }

  private mutate<T>(
    path: string,
    body: Readonly<Record<string, unknown>>,
    method = 'POST',
    acceptedStatus?: number,
  ): Promise<T> {
    if (this.#csrfToken === undefined) {
      return Promise.reject(new Error('Security token is unavailable. Refresh before retrying.'));
    }
    return request<T>(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': this.#csrfToken },
        body: JSON.stringify(body),
      },
      acceptedStatus,
    );
  }
}

async function request<T>(path: string, init?: RequestInit, acceptedStatus?: number): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const body = (await response.json()) as T & ApiErrorBody;
  if (!response.ok && response.status !== acceptedStatus) throw new ApiError(response.status, body);
  return body;
}

function key(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}
