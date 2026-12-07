import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OpenCodeReconciliationSnapshot } from '@agent-control-center/adapter-opencode';
import { mapOpenCodeEvent } from '@agent-control-center/adapter-opencode';
import { OpenCodeEventService } from '../apps/server/src/events/opencode-event-service.js';
import { PromptOutcomeRepository } from '../apps/server/src/sessions/prompt-outcome-repository.js';
import { OwnerCredentialService } from '../apps/server/src/auth/owner-credentials.js';
import { UserService } from '../apps/server/src/auth/user-service.js';
import { SessionService } from '../apps/server/src/auth/session-service.js';
import { openDatabase } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { ProjectService } from '../apps/server/src/projects/project-service.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';
import { StartSessionService } from '../apps/server/src/sessions/start-session-service.js';
import { PromptMutationService } from '../apps/server/src/sessions/prompt-mutation-service.js';
import { OpenCodePromptService } from '../apps/server/src/sessions/opencode-prompt-service.js';
import { ManualSessionViewService } from '../apps/server/src/sessions/manual-session-view-service.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { createHttpApp } from '../apps/server/src/http/app.js';
import { EventStreamGateway } from '../apps/server/src/http/event-stream.js';
import { SessionStreamRegistry } from '../apps/server/src/http/session-streams.js';
import { EventRepository } from '../apps/server/src/events/event-repository.js';
import { ApprovalRepository } from '../apps/server/src/approvals/approval-repository.js';
import { ApprovalDecisionService } from '../apps/server/src/approvals/approval-decision-service.js';

const now = '2026-10-28T12:00:00.000Z';
const host = 'fixture.test.ts.net';
const origin = `https://${host}`;
const endpoint = { port: 41234, username: 'fixture-user', password: 'fixture-provider-password' };

describe('isolated owner and collaborator workflows', () => {
  it.each([false, true])(
    'binds approval to the granted user/project/session/native request; revoke during native read=%s',
    async (revoke) => {
      await withFixture(async (f) => {
        const started = await f.start('alice', f.first.id, 'approval_start_key');
        const id = started.json<{ session: { id: string } }>().session.id;
        const approval = new ApprovalRepository(f.database).create({
          sessionId: id,
          nativeId: 'fixture-permission',
          action: 'read',
          resources: ['src.file.ts'],
          policyEffect: 'ask',
          risk: 'elevated',
          expiresAt: '2026-10-28T12:05:00.000Z',
          occurredAt: now,
        });
        const waiting = f.records.get(id);
        if (waiting === undefined) throw new Error('Fixture session missing');
        f.records.updateState(id, waiting.version, 'waiting_for_approval', 'normal', now);
        const decide = (actor: 'alice' | 'bob', projectId = f.first.id) =>
          f.app.inject({
            method: 'POST',
            url: `/api/approvals/${approval.id}/decision`,
            headers: f.headers(actor),
            payload: {
              projectId,
              sessionId: id,
              expectedVersion: approval.version,
              decision: 'approve_once',
              idempotencyKey: `approval_${actor}_${projectId}`,
            },
          });
        expect((await decide('bob')).statusCode).toBe(403);
        expect(f.replyNative).not.toHaveBeenCalled();
        expect((await decide('bob', f.second.id)).statusCode).toBe(403);
        if (revoke)
          f.listNative.mockImplementationOnce(() => {
            f.users.updateCollaborator({ userId: f.alice.id, projectIds: [], occurredAt: now });
            return Promise.resolve([
              {
                nativeId: 'fixture-permission',
                nativeSessionId: 'native-fixture',
                action: 'read',
                resources: ['src.file.ts'],
                metadataPresent: false,
              },
            ]);
          });
        expect((await decide('alice')).statusCode).toBe(revoke ? 403 : 200);
        expect(f.replyNative).toHaveBeenCalledTimes(revoke ? 0 : 1);
      });
    },
  );
  it('filters registered projects, creates an attributed session, and reconciles a collaborator prompt outcome', async () => {
    await withFixture(async (f) => {
      expect(
        (await f.get('owner', '/api/projects')).json<{ projects: unknown[] }>().projects,
      ).toHaveLength(2);
      expect(
        (await f.get('alice', '/api/projects')).json<{ projects: unknown[] }>().projects,
      ).toMatchObject([{ id: f.first.id }]);
      expect((await f.get('bob', `/api/projects/${f.first.id}`)).statusCode).toBe(404);
      expect((await f.get('alice', `/api/projects/${f.second.id}`)).statusCode).toBe(404);
      const denied = await f.start('bob', f.first.id, 'denied_start_key');
      expect(denied.statusCode).toBe(403);
      expect(f.runtime.start).not.toHaveBeenCalled();
      const started = await f.start('alice', f.first.id, 'allowed_start_key');
      expect(started.statusCode).toBe(201);
      const id = started.json<{ session: { id: string } }>().session.id;
      expect(f.records.get(id)?.startedByUserId).toBe(f.alice.id);
      expect(f.sender).toHaveBeenCalledOnce();
      expect((await f.get('bob', `/api/sessions/${id}/manual-view`)).statusCode).toBe(404);
      // Fake provider history is authoritative; delivery acknowledgement alone is not completion.
      f.setSnapshot({
        state: 'waiting',
        nativeStatus: 'idle',
        approvals: [],
        messages: [
          { id: 'user-1', role: 'user', text: 'Review this fixture.', sourceAt: now },
          { id: 'assistant-1', role: 'assistant', text: 'Fixture review complete.', sourceAt: now },
        ],
      });
      const nativeEvents = new OpenCodeEventService(
        new EventRepository(f.database),
        () => new Date(now),
        new PromptOutcomeRepository(f.database),
      );
      for (const role of ['user', 'assistant'])
        nativeEvents.ingest(
          id,
          'native-fixture',
          mapOpenCodeEvent({
            type: 'message.updated',
            properties: { info: { id: `${role}-1`, role, sessionID: 'native-fixture' } },
          }),
        );
      const view = await f.get('alice', `/api/sessions/${id}/manual-view`);
      expect(view.statusCode).toBe(200);
      expect(view.json()).toMatchObject({
        latestPrompt: { state: 'completed' },
        messages: [{ role: 'user' }, { role: 'assistant', text: 'Fixture review complete.' }],
      });
      expect(new SafetyRepository(f.database).getLease('heavy_agent')).toBeUndefined();
      const deniedPrompt = await f.prompt('bob', id, 'denied_prompt_key');
      expect(deniedPrompt.statusCode).toBe(403);
      expect(f.sender).toHaveBeenCalledOnce();
      expect((await f.prompt('alice', id, 'allowed_prompt_key')).statusCode).toBe(202);
      expect(f.sender).toHaveBeenCalledTimes(2);
    });
  });

  it('closes the actual affected stream and rejects subsequent reads, starts, and prompts after revocation/disable', async () => {
    await withFixture(async (f) => {
      const started = await f.start('alice', f.first.id, 'revocation_start_key');
      const id = started.json<{ session: { id: string } }>().session.id;
      const events = new EventRepository(f.database);
      const frames: string[] = [];
      const closed = vi.fn();
      const gateway = new EventStreamGateway({
        events,
        streams: f.streams,
        snapshot: () => ({ highWater: events.bounds().highWater, value: {} }),
        canAccessSession: (userId, sessionId) => {
          const user = userId === undefined ? undefined : f.users.get(userId);
          const record = f.records.get(sessionId);
          return (
            user !== undefined &&
            record !== undefined &&
            f.users.canAccessProject(user, record.projectId)
          );
        },
      });
      gateway.connect({
        authSessionId: f.auth.alice.id,
        userId: f.alice.id,
        sink: {
          write: (frame) => {
            frames.push(frame);
            return true;
          },
          close: closed,
        },
      });
      const event = events.append({
        sessionId: id,
        type: 'session.fixture',
        level: 'info',
        sensitivity: 'operational',
        retentionClass: 'lifecycle',
        ingestedAt: now,
        sourceTimeProvenance: 'absent',
        payload: {},
      });
      gateway.publish(event);
      expect(frames.join('')).toContain('session.fixture');
      const otherFrames: string[] = [];
      const other = gateway.connect({
        authSessionId: f.auth.bob.id,
        userId: f.bob.id,
        sink: {
          write: (frame) => {
            otherFrames.push(frame);
            return true;
          },
          close: () => undefined,
        },
      });
      expect(otherFrames.join('')).not.toContain('session.fixture');
      f.users.updateCollaborator({ userId: f.alice.id, projectIds: [], occurredAt: now });
      expect(closed).toHaveBeenCalledOnce();
      expect((await f.get('alice', `/api/projects/${f.first.id}`)).statusCode).toBe(404);
      expect((await f.prompt('alice', id, 'revoked_prompt_key')).statusCode).toBe(403);
      expect((await f.start('alice', f.first.id, 'revoked_start_key')).statusCode).toBe(403);
      f.users.updateCollaborator({ userId: f.bob.id, enabled: false, occurredAt: now });
      expect((await f.get('bob', '/api/projects')).statusCode).toBe(401);
      other.close();
    });
  });
});

async function withFixture(
  operation: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const f = await fixture();
  try {
    await operation(f);
  } finally {
    await f.app.close();
    f.streams.closeAll();
    f.database.close();
    await rm(f.directory, { recursive: true, force: true });
  }
}
async function fixture() {
  const directory = await mkdtemp(path.resolve('.tmp/collaborators-'));
  const database = openDatabase(path.join(directory, 'fixture.sqlite'));
  applyMigrations(database);
  const credentials = new OwnerCredentialService(database);
  await credentials.enrollFromLocalConsole('fixture-owner-password');
  credentials.synchronizeOwnerUser();
  const streams = new SessionStreamRegistry();
  const users = new UserService(database, {
    onSessionsRevoked: (ids) => {
      ids.forEach((id) => {
        streams.closeSession(id);
      });
    },
  });
  const projects = new ProjectService(database, {
    authorize: (root) =>
      Promise.resolve({ root: { canonicalPath: root, volumeSerial: 1, fileId: root } }),
    revalidate: (identity) => Promise.resolve(identity),
  });
  const first = await projects.create({
    authorized: true,
    displayName: 'A',
    path: 'F:\\FixtureA',
    enabledAdapters: ['opencode'],
    occurredAt: now,
  });
  const second = await projects.create({
    authorized: true,
    displayName: 'B',
    path: 'F:\\FixtureB',
    enabledAdapters: ['opencode'],
    occurredAt: now,
  });
  const alice = await users.createCollaborator({
    username: 'alice',
    password: 'fixture-alice-password',
    projectIds: [first.id],
    occurredAt: now,
  });
  const bob = await users.createCollaborator({
    username: 'bob',
    password: 'fixture-bob-password',
    projectIds: [second.id],
    occurredAt: now,
  });
  const owner = await users.authenticate('owner', 'fixture-owner-password');
  if (owner === undefined) throw new Error('Missing owner');
  expect(await users.authenticate('alice', 'fixture-alice-password')).toMatchObject({
    id: alice.id,
  });
  const sessions = new SessionService(database, {
    idleTimeoutMs: 60_000,
    absoluteTimeoutMs: 120_000,
    now: () => new Date(now),
  });
  const auth = {
    owner: sessions.create(owner.id, owner.credentialVersion),
    alice: sessions.create(alice.id, alice.credentialVersion),
    bob: sessions.create(bob.id, bob.credentialVersion),
  };
  const records = new SessionRepository(database);
  let snapshot: OpenCodeReconciliationSnapshot = {
    state: 'waiting',
    nativeStatus: 'idle',
    messages: [],
    approvals: [],
  };
  const reconcile = () => Promise.resolve(snapshot);
  const sender = vi.fn(() => Promise.resolve({ sentAt: now, acceptedAt: now }));
  const supervisor = {
    executionLocked: () => false,
    executionGeneration: () => 1,
    identity: () => identity,
  };
  const resourceAdmission = {
    evaluate: () => ({ allowed: true, level: 'normal' as const, reasons: [] }),
  };
  const prompts = new PromptMutationService(
    database,
    {
      prompts: new OpenCodePromptService(database, projects, {
        providerId: 'omniroute',
        modelId: 'cx/gpt-5.6-sol-high',
        sendNativePrompt: sender,
        reconcileNativeSession: reconcile,
        now: () => new Date(now),
      }),
      endpoint: () => endpoint,
      supervisor,
      resourceAdmission,
      isManuallyAuthorizedProject: () => true,
    },
    { now: () => new Date(now) },
  );
  const runtime = {
    start: vi.fn(() =>
      Promise.resolve({
        runtimeId: identity.runtimeNonce,
        identity,
        endpoint,
        exit: new Promise<never>(() => undefined),
      }),
    ),
    stop: () => Promise.resolve({ status: 'stopped' as const, forced: true }),
  };
  const starts = new StartSessionService(
    database,
    {
      projects,
      runtime,
      nativeSessions: {
        validate: () => Promise.resolve(),
        create: (input) => {
          input.beforeSend?.();
          return Promise.resolve({
            id: 'native-fixture',
            directory: first.canonicalRoot,
            model: { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
          });
        },
      },
      supervisor,
      resourceAdmission,
      prompts,
      endpoint: () => endpoint,
      isManuallyAuthorizedProject: () => true,
      exitMonitor: { monitor: () => new Promise<never>(() => undefined) },
    },
    { now: () => new Date(now) },
  );
  const views = new ManualSessionViewService(
    database,
    {
      projects,
      endpoint: () => endpoint,
      providerId: 'omniroute',
      modelId: 'cx/gpt-5.6-sol-high',
      reconcile,
    },
    { now: () => new Date(now) },
  );
  const replyNative = vi.fn(() => Promise.resolve());
  const listNative = vi.fn(() =>
    Promise.resolve([
      {
        nativeId: 'fixture-permission',
        nativeSessionId: 'native-fixture',
        action: 'read',
        resources: ['src.file.ts'],
        metadataPresent: false,
      },
    ]),
  );
  const decisions = new ApprovalDecisionService(database, {
    sessions: records,
    projects,
    safety: new SafetyRepository(database),
    policy: {
      version: 1,
      rules: [
        {
          id: 'fixture-read',
          action: { kind: 'exact', value: 'read' },
          resource: { kind: 'all' },
          effect: 'ask',
          risk: 'elevated',
          reason: 'Fixture approval.',
        },
      ],
    },
    classify: (_project, action, resource) => ({
      action,
      resource,
      workspace: { valid: true, contained: true },
    }),
    endpoint,
    replyNative,
    listNative,
    now: () => new Date(now),
  });
  const app = createHttpApp({
    allowedHosts: new Set([host]),
    allowedOrigins: new Set([origin]),
    authenticateToken: (token) => {
      const session = sessions.authenticate(token);
      const user = session?.userId === undefined ? undefined : users.get(session.userId);
      return session === undefined || user === undefined
        ? undefined
        : {
            id: session.id,
            userId: user.id,
            role: user.role,
            username: user.username,
            recentPassword: true,
          };
    },
    validateCsrf: (request, token) => {
      const value = request.headers.cookie?.split('=')[1];
      const session = value === undefined ? undefined : sessions.authenticate(value);
      return session !== undefined && sessions.validateCsrf(session.id, token);
    },
    authorization: { users },
    readApi: { projects, sessions: records, users },
    startSessionApi: { sessions: starts },
    promptApi: { prompts },
    manualSessionApi: { sessions: views, records, users },
    approvalApi: { decisions },
  });
  const headers = (actor: keyof typeof auth) => ({
    host,
    origin,
    cookie: `__Host-acc-session=${auth[actor].token}`,
    'x-csrf-token': auth[actor].csrfToken,
  });
  return {
    directory,
    database,
    app,
    auth,
    users,
    alice,
    bob,
    first,
    second,
    records,
    runtime,
    sender,
    streams,
    headers,
    listNative,
    replyNative,
    setSnapshot: (value: OpenCodeReconciliationSnapshot) => {
      snapshot = value;
    },
    get: (actor: keyof typeof auth, url: string) =>
      app.inject({ method: 'GET', url, headers: headers(actor) }),
    start: (actor: keyof typeof auth, projectId: string, idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: headers(actor),
        payload: {
          projectId,
          idempotencyKey,
          firstPrompt: 'Review this fixture.',
          modelChoice: 'strong',
        },
      }),
    prompt: (actor: keyof typeof auth, id: string, idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: `/api/sessions/${id}/prompts`,
        headers: headers(actor),
        payload: { projectId: first.id, text: 'Review another fixture.', idempotencyKey },
      }),
  };
}
const identity = {
  pid: 1234,
  startTime: now,
  executablePath: 'F:\\Fixture\\opencode.exe',
  runtimeNonce: 'fixture-runtime-12345678',
};
