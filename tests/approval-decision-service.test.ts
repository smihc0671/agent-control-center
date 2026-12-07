import { rm } from 'node:fs/promises';
import path from 'node:path';

import { OpenCodeApprovalReplyError } from '@agent-control-center/adapter-opencode';
import { loadPolicy } from '@agent-control-center/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ApprovalDecisionError,
  ApprovalDecisionService,
} from '../apps/server/src/approvals/approval-decision-service.js';
import { ApprovalRepository } from '../apps/server/src/approvals/approval-repository.js';
import { AuditRepository } from '../apps/server/src/audit/audit-repository.js';
import { OperationJournal } from '../apps/server/src/operations/operation-journal.js';
import { openDatabase, type DatabaseConnection } from '../apps/server/src/persistence/database.js';
import { applyMigrations } from '../apps/server/src/persistence/migrations.js';
import { SafetyRepository } from '../apps/server/src/safety/safety-repository.js';
import { SessionRepository } from '../apps/server/src/sessions/session-repository.js';

const databasePath = path.resolve('.tmp', 'approval-decision-service-test.sqlite');
const occurredAt = '2026-09-21T10:00:00.000Z';
const expiresAt = '2026-09-21T10:05:00.000Z';
const directory = String.raw`F:\Projects\Fixture`;
const endpoint = {
  port: 41_234,
  username: 'user_1234567890123456',
  password: 'password_1234567890123456',
};

afterEach(async () => {
  await removeDatabase();
});

describe('ApprovalDecisionService', () => {
  it('rechecks all bindings and policy, journals intent, replies once, and audits success', async () => {
    await withService(async ({ service, approval, replyNative, database, authorize }) => {
      const response = await service.decide(decisionRequest(approval.id, authorize));
      expect(response).toMatchObject({
        approvalId: approval.id,
        state: 'approved',
        nativeDelivery: 'confirmed',
        replayed: false,
      });
      expect(replyNative).toHaveBeenCalledOnce();
      expect(replyNative).toHaveBeenCalledWith(
        expect.objectContaining({
          directory,
          nativeSessionId: 'native_session_1',
          nativePermissionId: 'native_permission_1',
          reply: 'once',
        }),
      );
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(new OperationJournal(database).getByKey('idempotency_key_1')).toMatchObject({
        operationType: 'approval.once',
        targetId: approval.id,
        state: 'confirmed',
      });
      expect(new AuditRepository(database).listAfter(0, 20)).toMatchObject([
        { operation: 'approval.decision', outcome: 'attempted' },
        { operation: 'approval.decision', outcome: 'succeeded' },
      ]);
    });
  });

  it('returns the confirmed result for the same key without a second native reply', async () => {
    await withService(async ({ service, approval, replyNative, authorize }) => {
      const input = decisionRequest(approval.id, authorize);
      await service.decide(input);
      await expect(service.decide(input)).resolves.toMatchObject({ replayed: true });
      expect(replyNative).toHaveBeenCalledOnce();
    });
  });

  it('marks ambiguous delivery unknown and blocks all replay or double submit', async () => {
    await withService(
      async ({ service, approval, replyNative, database, authorize }) => {
        const input = decisionRequest(approval.id, authorize);
        await expect(service.decide(input)).rejects.toMatchObject({ code: 'service_unavailable' });
        expect(new ApprovalRepository(database).getRequired(approval.id)).toMatchObject({
          state: 'pending',
          nativeDelivery: 'unknown',
        });
        expect(new OperationJournal(database).getByKey(input.idempotencyKey)).toMatchObject({
          state: 'unknown',
        });
        await expect(service.decide(input)).rejects.toMatchObject({ code: 'conflict' });
        await expect(
          service.decide({ ...input, idempotencyKey: 'different_key_123' }),
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(replyNative).toHaveBeenCalledOnce();
      },
      { replyError: new OpenCodeApprovalReplyError('timeout', 'unknown') },
    );
  });

  it('allows denial under central policy but never approval', async () => {
    await withService(
      async ({ service, approval, authorize, replyNative }) => {
        await expect(service.decide(decisionRequest(approval.id, authorize))).rejects.toMatchObject(
          {
            code: 'forbidden',
          },
        );
        expect(replyNative).not.toHaveBeenCalled();
      },
      { policyAction: 'git.push' },
    );
    await withService(
      async ({ service, approval, authorize, replyNative }) => {
        const input = {
          ...decisionRequest(approval.id, authorize),
          decision: 'deny',
          idempotencyKey: 'deny_key_1234567',
        };
        await expect(service.decide(input)).resolves.toMatchObject({ state: 'denied' });
        expect(replyNative).toHaveBeenCalledWith(expect.objectContaining({ reply: 'reject' }));
      },
      { policyAction: 'git.push' },
    );
  });

  it.each([
    ['recent password', 'recent'],
    ['authorization', 'authorization'],
    ['session binding', 'session'],
    ['project binding', 'project'],
  ])('fails closed for invalid %s', async (_name, override) => {
    await withService(async ({ service, approval, replyNative, authorize }) => {
      const input = decisionRequest(approval.id, authorize);
      if (override === 'recent') input.recentPassword = false;
      if (override === 'authorization') input.authorize = () => false;
      if (override === 'session') input.sessionId = 'session_mismatch';
      if (override === 'project') input.projectId = 'project_mismatch';
      await expect(service.decide(input)).rejects.toBeInstanceOf(ApprovalDecisionError);
      expect(replyNative).not.toHaveBeenCalled();
    });
  });

  it('expires stale or absent-native requests and rejects native shape drift', async () => {
    await withService(
      async ({ service, approval, database, replyNative, authorize }) => {
        await expect(service.decide(decisionRequest(approval.id, authorize))).rejects.toMatchObject(
          {
            code: 'conflict',
          },
        );
        expect(new ApprovalRepository(database).getRequired(approval.id).state).toBe('expired');
        expect(replyNative).not.toHaveBeenCalled();
      },
      { pending: [] },
    );
    await withService(
      async ({ service, approval, replyNative, authorize }) => {
        await expect(service.decide(decisionRequest(approval.id, authorize))).rejects.toMatchObject(
          {
            code: 'conflict',
          },
        );
        expect(replyNative).not.toHaveBeenCalled();
      },
      { pendingResources: ['different.ts'] },
    );
  });

  it('rejects decisions while the emergency latch is locked', async () => {
    await withService(
      async ({ service, approval, replyNative, authorize }) => {
        await expect(service.decide(decisionRequest(approval.id, authorize))).rejects.toMatchObject(
          {
            code: 'forbidden',
          },
        );
        expect(replyNative).not.toHaveBeenCalled();
      },
      { locked: true },
    );
  });

  it('rejects malformed requests before native state or reply access', async () => {
    await withService(async ({ service, approval, replyNative, authorize }) => {
      await expect(
        service.decide({
          ...decisionRequest(approval.id, authorize),
          decision: 'approve_always',
          idempotencyKey: 'short',
        }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      expect(replyNative).not.toHaveBeenCalled();
    });
  });

  it('rejects an expired deadline before listing or replying natively', async () => {
    await withService(
      async ({ service, approval, replyNative, authorize, listNative }) => {
        await expect(service.decide(decisionRequest(approval.id, authorize))).rejects.toMatchObject(
          {
            code: 'conflict',
          },
        );
        expect(listNative).not.toHaveBeenCalled();
        expect(replyNative).not.toHaveBeenCalled();
      },
      { now: '2026-09-21T10:06:00.000Z' },
    );
  });
});

function decisionRequest(approvalId: string, authorize: () => boolean) {
  return {
    approvalId,
    projectId: 'project_12345678',
    sessionId: 'session_12345678',
    expectedVersion: 1,
    decision: 'approve_once',
    idempotencyKey: 'idempotency_key_1',
    authSessionId: 'auth_session_1234',
    recentPassword: true,
    correlationId: 'correlation_1234',
    authorize,
    signal: new AbortController().signal,
  };
}

async function withService(
  operation: (context: {
    service: ApprovalDecisionService;
    approval: ReturnType<ApprovalRepository['create']>;
    database: DatabaseConnection;
    replyNative: ReturnType<typeof vi.fn>;
    authorize: ReturnType<typeof vi.fn<() => boolean>>;
    listNative: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  options: {
    replyError?: Error;
    policyEffect?: 'ask' | 'deny';
    risk?: 'elevated' | 'high';
    policyAction?: string;
    pending?: readonly never[];
    pendingResources?: readonly string[];
    locked?: boolean;
    now?: string;
  } = {},
): Promise<void> {
  await removeDatabase();
  const database = openDatabase(databasePath);
  try {
    applyMigrations(database);
    const sessions = new SessionRepository(database);
    sessions.create({
      id: 'session_12345678',
      projectId: 'project_12345678',
      adapterType: 'opencode',
      occurredAt,
    });
    database.run(
      `UPDATE managed_sessions SET state = 'waiting_for_approval', native_session_id = ?,
       process_identity_json = ? WHERE id = ?`,
      'native_session_1',
      JSON.stringify({
        pid: 1234,
        startTime: occurredAt,
        executablePath: String.raw`F:\Tools\opencode.exe`,
        runtimeNonce: 'runtime_nonce_1234',
      }),
      'session_12345678',
    );
    const policyAction = options.policyAction ?? 'read';
    const policyEffect = options.policyEffect ?? 'ask';
    const risk = options.risk ?? 'elevated';
    const policy = loadPolicy({
      version: 1,
      rules: [
        {
          id: 'approval-rule',
          action: { kind: 'exact', value: policyAction },
          resource: { kind: 'prefix', value: 'src.' },
          effect: policyEffect,
          risk,
          reason: 'Reviewed approval rule.',
        },
      ],
    });
    const approval = new ApprovalRepository(database).create({
      sessionId: 'session_12345678',
      nativeId: 'native_permission_1',
      action: policyAction,
      resources: ['src.file.ts'],
      policyEffect,
      risk,
      expiresAt,
      occurredAt,
    });
    const safety = new SafetyRepository(database);
    if (options.locked === true) safety.lock('test emergency', occurredAt);
    const pending =
      options.pending ??
      ([
        {
          nativeId: 'native_permission_1',
          nativeSessionId: 'native_session_1',
          action: policyAction,
          resources: options.pendingResources ?? ['src.file.ts'],
          metadataPresent: false,
        },
      ] as const);
    const replyNative = vi.fn(() =>
      options.replyError === undefined ? Promise.resolve() : Promise.reject(options.replyError),
    );
    const authorize = vi.fn<() => boolean>(() => true);
    const listNative = vi.fn(() => Promise.resolve(pending));
    const service = new ApprovalDecisionService(database, {
      sessions,
      projects: {
        revalidateForOperation: vi.fn(() =>
          Promise.resolve({
            id: 'project_12345678',
            displayName: 'Fixture',
            userPath: directory,
            canonicalRoot: directory,
            allowedRoot: directory,
            rootIdentity: { canonicalPath: directory, volumeSerial: 1, fileId: '1:2' },
            enabledAdapters: ['opencode'],
            version: 1,
          }),
        ),
      },
      safety,
      policy,
      classify: (_project, action, resource) => ({
        action,
        resource,
        workspace: { valid: true, contained: true },
      }),
      endpoint,
      listNative,
      replyNative,
      now: () => new Date(options.now ?? occurredAt),
    });
    await operation({ service, approval, database, replyNative, authorize, listNative });
  } finally {
    database.close();
  }
}

async function removeDatabase(): Promise<void> {
  await Promise.all(
    ['', '-wal', '-shm'].map(async (suffix) => rm(`${databasePath}${suffix}`, { force: true })),
  );
}
