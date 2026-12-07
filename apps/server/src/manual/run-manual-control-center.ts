import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';

import { ResourceAdmission, defaultResourceThresholds } from '@agent-control-center/core';
import {
  detectManualOpenCode,
  supportedManualOpenCodeVersion,
} from '@agent-control-center/adapter-opencode';
import {
  initializeDataDirectories,
  WindowsResourceSampler,
} from '@agent-control-center/platform-windows';
import { OmniRouteClient } from '@agent-control-center/integration-omniroute';

import { AuditRepository } from '../audit/audit-repository.js';
import { ApprovalDecisionService } from '../approvals/approval-decision-service.js';
import { ApprovalRepository } from '../approvals/approval-repository.js';
import { AuditedRateLimiter, defaultRateLimitPolicies } from '../auth/rate-limiter.js';
import { OwnerCredentialService } from '../auth/owner-credentials.js';
import { UserService } from '../auth/user-service.js';
import { SessionService } from '../auth/session-service.js';
import { loadConfig } from '../config.js';
import { EventRepository } from '../events/event-repository.js';
import { ManualOpenCodeEventMonitor } from '../events/manual-opencode-event-monitor.js';
import { OpenCodeEventService } from '../events/opencode-event-service.js';
import { MetricsService } from '../metrics/metrics-service.js';
import { StructuredLogger } from '../logging/logger.js';
import { createManualRetention, openManualDatabase } from './manual-retention.js';
import { applyMigrations } from '../persistence/migrations.js';
import { ProjectService } from '../projects/project-service.js';
import { ProjectCreationService } from '../projects/project-creation-service.js';
import { EmergencyUnlockService } from '../safety/emergency-unlock-service.js';
import { FileEmergencyPersistenceMarker } from '../safety/emergency-persistence-marker.js';
import { createManualEmergencyControl } from './manual-emergency-control.js';
import { SafetyRepository } from '../safety/safety-repository.js';
import { OpenCodePromptService } from '../sessions/opencode-prompt-service.js';
import { OpenCodeRuntimeService } from '../sessions/opencode-runtime-service.js';
import { OpenCodeSessionService } from '../sessions/opencode-session-service.js';
import { OpenCodeStopService } from '../sessions/opencode-stop-service.js';
import { ManualSessionViewService } from '../sessions/manual-session-view-service.js';
import { ProcessExitMonitor } from '../sessions/process-exit-monitor.js';
import { ProcessSupervisor } from '../sessions/process-supervisor.js';
import { PromptMutationService } from '../sessions/prompt-mutation-service.js';
import { PromptOutcomeRepository } from '../sessions/prompt-outcome-repository.js';
import { SessionRepository } from '../sessions/session-repository.js';
import { StartSessionService } from '../sessions/start-session-service.js';
import { StartupReconciliationService } from '../sessions/startup-reconciliation.js';
import { StopSessionService } from '../sessions/stop-session-service.js';
import { DeleteSessionService } from '../sessions/delete-session-service.js';
import { createHttpApp } from '../http/app.js';
import { EventStreamGateway } from '../http/event-stream.js';
import { SessionStreamRegistry } from '../http/session-streams.js';
import { StartupDiagnosticError } from '../startup-diagnostics.js';
import { connectLocalLifecycle } from './local-lifecycle.js';
import {
  shutdownOwnedSessions,
  finalizeManualRuntime,
  holdManualExecution,
} from './shutdown-owned-sessions.js';
import { assertProductionLaunch } from './production-launch-preflight.js';
import {
  manualOpenCodeEnvironment,
  registerStaticWeb,
  publicSession,
  currentCredentialVersion,
  liveUnattendedWorkExists,
  cookie,
  requiredLocalPath,
  requiredModel,
  requiredHttpsOrigin,
  requiredDisplayName,
  loadOwnerPassword,
  resolveManualWebRoot,
  requireRegularFile,
  requireDirectory,
  validateIsolatedManual,
} from './manual-composition-support.js';
export { resolveManualWebRoot } from './manual-composition-support.js';

export async function runManualControlCenter(
  environment: NodeJS.ProcessEnv = process.env,
  lifecycle: ManualControlCenterLifecycle = {},
): Promise<void> {
  const config = loadConfig(environment);
  const isolatedTest = await validateIsolatedManual(environment);
  const maintenanceHeld = await assertProductionLaunch(environment, isolatedTest);
  const executablePath = requiredLocalPath(environment, 'ACC_OPENCODE_EXECUTABLE');
  const modelId = requiredModel(environment['ACC_OPENCODE_MODEL']);
  const publicOrigin = requiredHttpsOrigin(environment['ACC_PUBLIC_ORIGIN']);
  const projectPath = requiredLocalPath(environment, 'ACC_MANUAL_PROJECT_PATH');
  const projectName = requiredDisplayName(
    environment['ACC_MANUAL_PROJECT_NAME'] ?? 'Manual workspace',
  );
  const webRoot = resolveManualWebRoot(environment['ACC_WEB_ROOT']);
  const ownerPassword = await loadOwnerPassword(environment);
  if (environment['NODE_ENV'] !== 'production') {
    throw new StartupDiagnosticError('Manual remote-control mode requires NODE_ENV=production.');
  }
  await requireRegularFile(executablePath, 'ACC_OPENCODE_EXECUTABLE');
  await requireDirectory(projectPath, 'ACC_MANUAL_PROJECT_PATH');
  await requireDirectory(webRoot, 'ACC_WEB_ROOT');
  if (
    environment['ACC_UNATTENDED_AUTOMATIC_START'] !== undefined ||
    environment['ACC_UNATTENDED_LIVE_TEST'] !== undefined
  ) {
    throw new StartupDiagnosticError('Unattended execution flags are not accepted by manual mode.');
  }

  const directories = await initializeDataDirectories(config.data.root);
  const { database, storageGate } = openManualDatabase(
    path.win32.join(directories.database, 'control-center.sqlite'),
  );
  const processSupervisor = new ProcessSupervisor(
    new Map([
      [
        'opencode',
        {
          executablePath,
          arguments: [],
          workingDirectory: projectPath,
          environment: manualOpenCodeEnvironment(environment),
        },
      ],
    ]),
  );
  const streams = new SessionStreamRegistry();
  const endpoints = new Map<string, Awaited<ReturnType<typeof createEndpoint>>>();
  const runtimeId = randomUUID();
  let metrics: MetricsService | undefined;
  let retention: ReturnType<typeof createManualRetention> | undefined;
  let closeLocalLifecycle: (() => Promise<void>) | undefined;
  const localStop = new AbortController();

  try {
    applyMigrations(database);
    if (liveUnattendedWorkExists(database)) {
      throw new StartupDiagnosticError(
        'Manual mode refuses to start while unattended work is live or unresolved.',
      );
    }
    const credentials = new OwnerCredentialService(database);
    const enrollment = await credentials.enrollFromLocalConsole(ownerPassword);
    if (
      enrollment.status === 'already_exists' &&
      !(await credentials.verifyPassword(ownerPassword))
    ) {
      throw new StartupDiagnosticError(
        'Owner password file does not match the enrolled owner credential.',
      );
    }
    credentials.synchronizeOwnerUser();
    const users = new UserService(database, {
      onSessionsRevoked: (sessionIds) => {
        sessionIds.forEach((sessionId) => {
          streams.closeSession(sessionId);
        });
      },
    });
    const credentialVersion = currentCredentialVersion(database);
    const authSessions = new SessionService(database, {
      idleTimeoutMs: 30 * 60_000,
      absoluteTimeoutMs: 24 * 60 * 60_000,
      onRevoked: (sessionId) => {
        streams.closeSession(sessionId);
      },
    });
    const safety = new SafetyRepository(database);
    const emergencyMarker = new FileEmergencyPersistenceMarker(
      path.win32.join(directories.root, 'emergency-latch-failed'),
    );
    holdManualExecution(safety, maintenanceHeld, new Date().toISOString());
    safety.initializeExecutionGate(
      emergencyMarker,
      processSupervisor,
      runtimeId,
      new Date().toISOString(),
    );
    const startupReconciliation = new StartupReconciliationService(database).reconcile();
    startupReconciliation.blockers.forEach((blocker) => {
      process.stderr.write(
        `Managed-session lease preserved for session ${blocker.sessionId}, generation ${String(blocker.leaseGeneration)}: ${blocker.reason}${blocker.detail === undefined ? '' : ` (${blocker.detail})`}.\n`,
      );
    });

    const projects = new ProjectService(database);
    const operationalLogger = new StructuredLogger({
      directory: directories.logs,
      maxFieldBytes: config.logging.maxFieldBytes,
      maxRecordBytes: config.logging.maxRecordBytes,
      retentionDays: config.retention.operationalLogDays,
      retentionBytes: config.retention.operationalLogBytes,
    });
    if (!maintenanceHeld) await operationalLogger.enforceRetention();
    let project = projects
      .list(true)
      .find(
        (candidate) =>
          candidate.canonicalRoot.toLocaleLowerCase('en-US') ===
          path.win32.normalize(projectPath).toLocaleLowerCase('en-US'),
      );
    project ??= await projects.create({
      authorized: true,
      displayName: projectName,
      path: projectPath,
      enabledAdapters: ['opencode'],
      occurredAt: new Date().toISOString(),
    });
    const isRegisteredProject = (projectId: string): boolean => {
      try {
        projects.getRequired(projectId, true);
        return true;
      } catch {
        return false;
      }
    };

    const admission = new ResourceAdmission(
      { ...defaultResourceThresholds, cpuWindowMs: 1_000, staleAfterMs: 45_000 },
      Date.now() - 1_000,
    );
    const sampler = new WindowsResourceSampler(path.win32.parse(config.data.root).root);
    await admissionSample(sampler, admission);
    const runtime = new OpenCodeRuntimeService(database, processSupervisor, {
      definitionId: 'opencode',
      healthTimeoutMilliseconds: 15_000,
    });
    const nativeSessions = new OpenCodeSessionService(database, projects, {
      executablePath,
      providerId: 'omniroute',
      modelId,
      permissionRules: [
        { permission: 'read', pattern: '*', action: 'ask' },
        { permission: 'edit', pattern: '*', action: 'ask' },
        { permission: 'bash', pattern: '*', action: 'ask' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ],
      detectRuntime: detectManualOpenCode,
      supportedVersion: supportedManualOpenCodeVersion,
    });
    const events = new EventRepository(database);
    const eventGateway = new EventStreamGateway({
      events,
      streams,
      snapshot: (userId) => ({
        highWater: events.bounds().highWater,
        value: {
          sessions: new SessionRepository(database)
            .list()
            .filter((session) => {
              const user = userId === undefined ? undefined : users.get(userId);
              return user !== undefined && users.canAccessProject(user, session.projectId);
            })
            .map(publicSession),
        },
      }),
      canAccessSession: (userId, sessionId) => {
        const user = userId === undefined ? undefined : users.get(userId);
        const session = new SessionRepository(database).get(sessionId);
        return (
          user !== undefined &&
          session !== undefined &&
          users.canAccessProject(user, session.projectId)
        );
      },
    });
    events.setAppendListener((event) => {
      eventGateway.publish(event);
    });
    const nativeEvents = new ManualOpenCodeEventMonitor({
      events: new OpenCodeEventService(
        events,
        () => new Date(),
        new PromptOutcomeRepository(database),
      ),
    });
    const exitMonitor = new ProcessExitMonitor(database, processSupervisor);
    const endpoint = await createEndpoint();
    const promptMutations = new PromptMutationService(database, {
      prompts: new OpenCodePromptService(database, projects, {
        providerId: 'omniroute',
        modelId,
      }),
      endpoint: (sessionId) => endpoints.get(sessionId),
      isManuallyAuthorizedProject: isRegisteredProject,
      resourceAdmission: admission,
      supervisor: processSupervisor,
    });
    const startSessions = new StartSessionService(database, {
      projects,
      runtime: {
        start: async (input) => {
          const handle = await runtime.start({ ...input, endpoint });
          endpoints.set(input.targetId, endpoint);
          return handle;
        },
        stop: (runtimeNonce, identity, timeout) => runtime.stop(runtimeNonce, identity, timeout),
      },
      nativeSessions,
      supervisor: processSupervisor,
      exitMonitor,
      resourceAdmission: admission,
      endpoint: () => endpoint,
      prompts: promptMutations,
      isManuallyAuthorizedProject: isRegisteredProject,
      events: nativeEvents,
    });
    const nativeStops = new OpenCodeStopService(database, projects, processSupervisor);
    const stops = new StopSessionService(database, {
      stops: nativeStops,
      endpoint: (sessionId) => endpoints.get(sessionId),
      supervisor: processSupervisor,
    });
    const deletions = new DeleteSessionService(database, {
      supervisor: processSupervisor,
      quiesce: (sessionId) => nativeEvents.stopAndWait(sessionId),
      onDeleted: (sessionId) => {
        endpoints.delete(sessionId);
      },
    });
    const approvalDecisions = new ApprovalDecisionService(database, {
      sessions: new SessionRepository(database),
      projects,
      safety,
      policy: {
        version: 1,
        rules: [
          {
            id: 'manual-owner-ask',
            action: { kind: 'all' },
            resource: { kind: 'all' },
            effect: 'ask',
            risk: 'elevated',
            reason: 'Manual owner confirmation is required for every native permission request.',
          },
        ],
      },
      classify: (_project, action, resource) => ({
        action,
        resource,
        workspace: { valid: true, contained: true },
      }),
      endpoint,
    });
    metrics = new MetricsService({
      sampler,
      admission,
      owned: processSupervisor,
      activeIntervalMs: config.metrics.activeIntervalMs,
      idleIntervalMs: config.metrics.idleIntervalMs,
      staleAfterMs: config.metrics.staleAfterMs,
    });
    metrics.start();

    const manualViews = new ManualSessionViewService(database, {
      projects,
      endpoint: (sessionId) => endpoints.get(sessionId),
      providerId: 'omniroute',
      modelId,
      events,
    });
    retention = createManualRetention({
      database,
      directories,
      gate: storageGate,
      held: maintenanceHeld,
      policy: config.retention,
      supervisor: processSupervisor,
      quiesce: (id) => nativeEvents.stopAndWait(id),
      revokeStream: (id) => {
        streams.closeSession(id);
      },
      logs: () => operationalLogger.enforceRetention(),
    });
    await retention.start();
    const limiter = new AuditedRateLimiter(new AuditRepository(database), defaultRateLimitPolicies);
    const loginCsrfToken = randomBytes(32).toString('base64url');
    const originUrl = new URL(publicOrigin);
    if (
      originUrl.hostname !== 'localhost' &&
      originUrl.hostname !== '127.0.0.1' &&
      !originUrl.hostname.endsWith('.ts.net')
    ) {
      throw new StartupDiagnosticError(
        'ACC_PUBLIC_ORIGIN must be a private Tailscale HTTPS hostname.',
      );
    }
    const allowedHosts = new Set([
      originUrl.host.toLocaleLowerCase('en-US'),
      `127.0.0.1:${String(config.network.port)}`,
      `localhost:${String(config.network.port)}`,
    ]);
    const allowedOrigins = new Set([
      publicOrigin,
      `http://127.0.0.1:${String(config.network.port)}`,
      `http://localhost:${String(config.network.port)}`,
    ]);
    const app = createHttpApp({
      storage: retention,
      maintenanceHeld,
      allowedHosts,
      allowedOrigins,
      authenticateToken: (token) => {
        const session = authSessions.authenticate(token);
        const user = session?.userId === undefined ? undefined : users.get(session.userId);
        return session === undefined || user === undefined
          ? undefined
          : {
              id: session.id,
              userId: user.id,
              username: user.username,
              role: user.role,
              recentPassword: authSessions.hasRecentPassword(session.id, 15 * 60_000),
            };
      },
      validateCsrf: (request, token) => {
        if (request.url === '/api/auth/login') return token === loginCsrfToken;
        const sessionToken = cookie(request.headers.cookie, '__Host-acc-session');
        if (sessionToken === undefined) return false;
        const session = authSessions.authenticate(sessionToken);
        return session !== undefined && authSessions.validateCsrf(session.id, token);
      },
      publicApiPaths: new Set(['/api/auth/bootstrap', '/api/auth/login']),
      authApi: {
        users,
        credentials,
        sessions: authSessions,
        credentialVersion: () => credentialVersion,
        loginCsrfToken: () => loginCsrfToken,
        rateLimit: ({ key, correlationId }) =>
          limiter.check({
            classification: 'login',
            key,
            correlationId,
            targetType: 'authentication',
          }),
      },
      readApi: {
        projects,
        sessions: new SessionRepository(database),
        users,
        metrics,
        ...(isolatedTest
          ? {}
          : {
              omniroute: new OmniRouteClient({
                configuredModel: modelId,
                ...(environment['ACC_OMNIROUTE_MANAGEMENT_TOKEN'] === undefined
                  ? {}
                  : { managementToken: environment['ACC_OMNIROUTE_MANAGEMENT_TOKEN'] }),
              }),
            }),
        approvals: new ApprovalRepository(database),
      },
      ...(isolatedTest
        ? {}
        : {
            projectApi: {
              projects,
              audit: new AuditRepository(database),
              creation: new ProjectCreationService(projects, {
                diagnose: (classification, fields) =>
                  operationalLogger.log('error', classification, randomUUID(), fields),
              }),
            },
          }),
      userApi: { users, audit: new AuditRepository(database) },
      authorization: { users },
      eventStreamGateway: eventGateway,
      startSessionApi: { sessions: startSessions },
      promptApi: { prompts: promptMutations },
      stopSessionApi: { sessions: stops },
      deleteSessionApi: { sessions: deletions },
      manualSessionApi: { sessions: manualViews, records: new SessionRepository(database), users },
      approvalApi: { decisions: approvalDecisions },
      emergencyApi: {
        stop: createManualEmergencyControl({
          database,
          supervisor: processSupervisor,
          marker: emergencyMarker,
          projects,
          endpoint: (sessionId) => endpoints.get(sessionId),
        }),
        executionLocked: () => processSupervisor.executionLocked(),
        unlock: new EmergencyUnlockService(database, processSupervisor),
        latch: safety,
        rateLimit: ({ authSessionId, correlationId }) =>
          limiter.check({
            classification: 'emergency',
            key: authSessionId,
            correlationId,
            targetType: 'execution_gate',
          }),
      },
    });
    registerStaticWeb(app, webRoot);

    let closePromise: Promise<void> | undefined;
    const close = () => {
      closePromise ??= (async () => {
        streams.closeAll();
        // Close HTTP admission and drain in-flight mutations before snapshotting owned sessions.
        await app.close();
        await retention?.close();
        await nativeEvents.closeAll();
        metrics?.stop();
        const stoppedEveryOwnedSession = await shutdownOwnedSessions({
          sessions: new SessionRepository(database).listLive(),
          endpoint: (sessionId) => endpoints.get(sessionId),
          native: nativeStops,
          supervisor: processSupervisor,
        });
        if (stoppedEveryOwnedSession) await exitMonitor.settle();
        finalizeManualRuntime({
          stoppedAll: stoppedEveryOwnedSession,
          supervisor: processSupervisor,
          markClean: () =>
            safety.markExecutionRuntimeClean(
              runtimeId,
              processSupervisor,
              new Date().toISOString(),
            ),
        });
      })();
      return closePromise;
    };
    const onSignal = () => {
      void close().catch(() => undefined);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    lifecycle.signal?.addEventListener('abort', onSignal, { once: true });
    await app.listen({ host: config.network.host, port: config.network.port });
    closeLocalLifecycle = await connectLocalLifecycle(environment, () => {
      localStop.abort();
    });
    localStop.signal.addEventListener('abort', onSignal, { once: true });
    lifecycle.started?.({ origin: publicOrigin, projectId: project.id });
    if (lifecycle.signal?.aborted === true) onSignal();
    await new Promise<void>((resolve) => {
      const finish = () => {
        resolve();
      };
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
      lifecycle.signal?.addEventListener('abort', finish, { once: true });
      localStop.signal.addEventListener('abort', finish, { once: true });
      if (localStop.signal.aborted || lifecycle.signal?.aborted === true) finish();
    });
    await close();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  } finally {
    await retention?.close();
    await closeLocalLifecycle?.();
    metrics?.stop();
    database.close();
  }
}

export interface ManualControlCenterLifecycle {
  readonly signal?: AbortSignal;
  readonly started?: (input: { readonly origin: string; readonly projectId: string }) => void;
}

async function admissionSample(
  sampler: WindowsResourceSampler,
  admission: ResourceAdmission,
): Promise<void> {
  admission.addSample(await sampler.sample());
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  admission.addSample(await sampler.sample());
}

async function createEndpoint() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new StartupDiagnosticError('No loopback port is available for the OpenCode sidecar.');
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  return {
    port: address.port,
    username: `acc-${randomBytes(18).toString('hex')}`,
    password: randomBytes(32).toString('base64url'),
  };
}
