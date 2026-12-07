import { randomUUID } from 'node:crypto';

import type { PolicyEffect, PolicyRisk } from '@agent-control-center/contracts';

import type { DatabaseConnection } from '../persistence/database.js';

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired';
export type NativeDeliveryState = 'pending' | 'confirmed' | 'unknown' | 'reconciled';

export interface ApprovalRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly nativeId: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly risk: PolicyRisk;
  readonly policyEffect: PolicyEffect;
  readonly state: ApprovalState;
  readonly nativeDelivery: NativeDeliveryState;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export class ApprovalRepository {
  readonly #database: DatabaseConnection;

  constructor(database: DatabaseConnection) {
    this.#database = database;
  }

  create(input: {
    readonly sessionId: string;
    readonly nativeId: string;
    readonly action: string;
    readonly resources: readonly string[];
    readonly risk: PolicyRisk;
    readonly policyEffect: PolicyEffect;
    readonly expiresAt: string;
    readonly occurredAt: string;
  }): ApprovalRecord {
    validateInput(input);
    const existing = this.getByNative(input.sessionId, input.nativeId);
    if (existing !== undefined) return existing;
    const id = randomUUID();
    this.#database.run(
      `INSERT INTO approvals (
        id, session_id, native_id, action, resources_json, risk, policy_effect,
        state, native_delivery, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)`,
      id,
      input.sessionId,
      input.nativeId,
      input.action,
      JSON.stringify(input.resources),
      input.risk,
      input.policyEffect,
      input.expiresAt,
      input.occurredAt,
      input.occurredAt,
    );
    return this.getRequired(id);
  }

  getRequired(id: string): ApprovalRecord {
    const row = this.#database.get('SELECT * FROM approvals WHERE id = ?', id);
    if (row === undefined) throw new Error('Approval not found.');
    return mapApproval(row as ApprovalRow);
  }

  getByNative(sessionId: string, nativeId: string): ApprovalRecord | undefined {
    const row = this.#database.get(
      'SELECT * FROM approvals WHERE session_id = ? AND native_id = ?',
      sessionId,
      nativeId,
    );
    return row === undefined ? undefined : mapApproval(row as ApprovalRow);
  }

  listPending(sessionId: string): ApprovalRecord[] {
    return (
      this.#database.all(
        `SELECT * FROM approvals
         WHERE session_id = ? AND state = 'pending'
         ORDER BY created_at, id`,
        sessionId,
      ) as ApprovalRow[]
    ).map(mapApproval);
  }

  transition(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly state: ApprovalState;
    readonly nativeDelivery: NativeDeliveryState;
    readonly occurredAt: string;
  }): ApprovalRecord {
    const current = this.getRequired(input.id);
    if (current.version !== input.expectedVersion) throw new Error('Approval version conflict.');
    validateTransition(current, input.state, input.nativeDelivery);
    const row = this.#database.get(
      `UPDATE approvals SET state = ?, native_delivery = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ? RETURNING *`,
      input.state,
      input.nativeDelivery,
      input.occurredAt,
      input.id,
      input.expectedVersion,
    );
    if (row === undefined) throw new Error('Approval version conflict.');
    return mapApproval(row as ApprovalRow);
  }

  expire(now: string): number {
    const before = (
      this.#database.get(
        `SELECT count(*) AS count FROM approvals WHERE state = 'pending' AND expires_at <= ?`,
        now,
      ) as { count: number }
    ).count;
    this.#database.run(
      `UPDATE approvals SET state = 'expired', updated_at = ?, version = version + 1
       WHERE state = 'pending' AND expires_at <= ?`,
      now,
      now,
    );
    return before;
  }

  reconcilePending(
    sessionId: string,
    nativePendingIds: ReadonlySet<string>,
    occurredAt: string,
  ): ApprovalRecord[] {
    const pending = this.#database.all(
      `SELECT * FROM approvals WHERE session_id = ? AND state = 'pending' ORDER BY created_at, id`,
      sessionId,
    ) as ApprovalRow[];
    return pending.map((row) => {
      const approval = mapApproval(row);
      if (nativePendingIds.has(approval.nativeId)) return approval;
      return this.transition({
        id: approval.id,
        expectedVersion: approval.version,
        state: 'expired',
        nativeDelivery: approval.nativeDelivery === 'unknown' ? 'unknown' : 'reconciled',
        occurredAt,
      });
    });
  }
}

interface ApprovalRow {
  id: string;
  session_id: string;
  native_id: string;
  action: string;
  resources_json: string;
  risk: PolicyRisk;
  policy_effect: PolicyEffect;
  state: ApprovalState;
  native_delivery: NativeDeliveryState;
  expires_at: string;
  created_at: string;
  updated_at: string;
  version: number;
}

function mapApproval(row: ApprovalRow): ApprovalRecord {
  const resources = JSON.parse(row.resources_json) as unknown;
  if (!Array.isArray(resources) || resources.some((resource) => typeof resource !== 'string')) {
    throw new Error('Stored approval resources are invalid.');
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    nativeId: row.native_id,
    action: row.action,
    resources,
    risk: row.risk,
    policyEffect: row.policy_effect,
    state: row.state,
    nativeDelivery: row.native_delivery,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function validateInput(input: {
  readonly sessionId: string;
  readonly nativeId: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly expiresAt: string;
  readonly occurredAt: string;
}): void {
  for (const value of [input.sessionId, input.nativeId, input.action]) {
    if (value.length < 1 || value.length > 256 || value.includes('\0')) {
      throw new Error('Approval identity or action is invalid.');
    }
  }
  if (
    input.resources.length < 1 ||
    input.resources.length > 100 ||
    input.resources.some(
      (resource) => resource.length < 1 || resource.length > 512 || resource.includes('\0'),
    )
  ) {
    throw new Error('Approval resources are invalid.');
  }
  if (
    !Number.isFinite(Date.parse(input.expiresAt)) ||
    !Number.isFinite(Date.parse(input.occurredAt))
  ) {
    throw new Error('Approval timestamp is invalid.');
  }
}

function validateTransition(
  current: ApprovalRecord,
  state: ApprovalState,
  delivery: NativeDeliveryState,
): void {
  if (current.state !== 'pending') throw new Error('Approval is no longer pending.');
  if (state === 'pending' && delivery !== 'unknown') {
    throw new Error('Pending approval may transition only to unknown native delivery.');
  }
  if (state === 'approved' && delivery !== 'confirmed') {
    throw new Error('Approved state requires confirmed native delivery.');
  }
  if (state === 'denied' && delivery !== 'confirmed') {
    throw new Error('Denied state requires confirmed native delivery.');
  }
  if (state === 'expired' && delivery === 'pending') {
    throw new Error('Expired approval cannot retain pending native delivery.');
  }
}
