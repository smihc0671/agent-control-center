import { randomUUID } from 'node:crypto';

import type { ProcessIdentity } from '@agent-control-center/core';
import {
  inspectPersistedProcess,
  type PersistedProcessInspection,
} from '@agent-control-center/platform-windows';

import { AuditRepository } from '../audit/audit-repository.js';
import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import { SafetyRepository, type WorkLease } from '../safety/safety-repository.js';
import { PromptOutcomeRepository } from './prompt-outcome-repository.js';
import { SessionRepository, type SessionRecord } from './session-repository.js';
import { SessionTransitionService } from './session-transition-service.js';

export interface StartupReconciliationBlocker {
  readonly sessionId: string;
  readonly leaseGeneration: number;
  readonly reason:
    | 'associated_process_active'
    | 'owner_session_missing'
    | 'process_exit_unverifiable'
    | 'session_identity_changed'
    | 'unresolved_emergency_operation';
  readonly detail?: string;
}

export interface StartupReconciliationResult {
  readonly reconciled: readonly SessionRecord[];
  readonly releasedLease?: WorkLease;
  readonly releasedHeavyLease?: WorkLease;
  readonly blockers: readonly StartupReconciliationBlocker[];
}

export class StartupReconciliationService {
  readonly #database: DatabaseConnection;
  readonly #sessions: SessionRepository;
  readonly #transitions: SessionTransitionService;
  readonly #safety: SafetyRepository;
  readonly #audit: AuditRepository;
  readonly #journal: OperationJournal;
  readonly #promptOutcomes: PromptOutcomeRepository;
  readonly #now: () => Date;
  readonly #correlationId: () => string;
  readonly #inspectProcess: (identity: ProcessIdentity) => PersistedProcessInspection;

  constructor(
    database: DatabaseConnection,
    options: {
      readonly now?: () => Date;
      readonly correlationId?: () => string;
      readonly inspectProcess?: (identity: ProcessIdentity) => PersistedProcessInspection;
    } = {},
  ) {
    this.#database = database;
    this.#sessions = new SessionRepository(database);
    this.#transitions = new SessionTransitionService(database);
    this.#safety = new SafetyRepository(database);
    this.#audit = new AuditRepository(database);
    this.#journal = new OperationJournal(database);
    this.#promptOutcomes = new PromptOutcomeRepository(database);
    this.#now = options.now ?? (() => new Date());
    this.#correlationId = options.correlationId ?? randomUUID;
    this.#inspectProcess = options.inspectProcess ?? inspectPersistedProcess;
  }

  reconcile(): StartupReconciliationResult {
    const reconciled: SessionRecord[] = [];
    const lease = this.#safety.getLease('managed_session');
    for (const session of this.#sessions.listLive()) {
      if (session.id === lease?.ownerId) continue;
      reconciled.push(
        this.#transitions.transition({
          sessionId: session.id,
          expectedVersion: session.version,
          to: 'failed',
          controlStatus: 'normal',
          cause: 'control_server_restart_runtime_not_owned',
          correlationId: this.#correlationId(),
          occurredAt: this.#now().toISOString(),
        }),
      );
    }
    if (lease === undefined)
      return this.#withHeavyLeaseReconciliation({ reconciled, blockers: [] });

    const owner = this.#sessions.get(lease.ownerId);
    const launchNotAttempted = this.#runtimeLaunchNotAttempted(lease.ownerId);
    const initialBlocker = this.#initialBlocker(lease, owner, launchNotAttempted);
    const inspection = launchNotAttempted
      ? ({ status: 'exited' } as const)
      : initialBlocker === undefined && owner?.processIdentity !== undefined
        ? this.#inspectProcess(owner.processIdentity)
        : undefined;
    const processBlocker =
      inspection?.status === 'active'
        ? this.#blocker(lease, 'associated_process_active')
        : inspection?.status === 'unverifiable'
          ? this.#blocker(lease, 'process_exit_unverifiable', inspection.reason)
          : undefined;

    const outcome = this.#database.transaction(() => {
      const currentLease = this.#safety.getLease('managed_session');
      if (!sameLease(currentLease, lease))
        return { blockers: [] as StartupReconciliationBlocker[] };
      const current = this.#sessions.get(lease.ownerId);
      let blocker = initialBlocker ?? processBlocker;
      if (this.#hasUnresolvedEmergencyOperation()) {
        blocker = this.#blocker(lease, 'unresolved_emergency_operation');
      } else if (current === undefined) {
        blocker = this.#blocker(lease, 'owner_session_missing');
      } else if (
        owner?.processIdentity !== undefined &&
        (current.processIdentity === undefined ||
          !sameIdentity(current.processIdentity, owner.processIdentity))
      ) {
        blocker = this.#blocker(lease, 'session_identity_changed');
      }

      let session = current;
      if (session !== undefined && isLive(session)) {
        session = this.#transitions.transitionInTransaction({
          sessionId: session.id,
          expectedVersion: session.version,
          to: 'failed',
          controlStatus: 'normal',
          cause: 'control_server_restart_runtime_not_owned',
          correlationId: this.#correlationId(),
          occurredAt: this.#now().toISOString(),
        });
      }

      if (blocker !== undefined || inspection?.status !== 'exited') {
        const preserved = blocker ?? this.#blocker(lease, 'process_exit_unverifiable');
        this.#appendLeaseAudit(lease, 'preserved', preserved.reason, preserved.detail);
        return { session, blockers: [preserved] };
      }

      if (!this.#safety.releaseLease(lease)) {
        throw new Error('Managed-session lease changed during startup reconciliation.');
      }
      this.#appendLeaseAudit(lease, 'released', 'verified_process_exit');
      return { session, releasedLease: lease, blockers: [] as StartupReconciliationBlocker[] };
    });
    const reconciledOwner = outcome.session;
    if (reconciledOwner !== undefined && !reconciled.some(({ id }) => id === reconciledOwner.id)) {
      reconciled.push(reconciledOwner);
    }
    return this.#withHeavyLeaseReconciliation({
      reconciled,
      ...(outcome.releasedLease === undefined ? {} : { releasedLease: outcome.releasedLease }),
      blockers: outcome.blockers,
    });
  }

  #withHeavyLeaseReconciliation(result: StartupReconciliationResult): StartupReconciliationResult {
    const lease = this.#safety.getLease('heavy_agent');
    if (lease === undefined) return result;
    const operation = this.#journal.get(lease.ownerId);
    const outcome = this.#promptOutcomes.get(lease.ownerId);
    const session = outcome === undefined ? undefined : this.#sessions.get(outcome.sessionId);
    if (
      operation?.operationType !== 'prompt.mutation' ||
      operation.targetId !== outcome?.sessionId ||
      session?.processIdentity === undefined
    ) {
      return {
        ...result,
        blockers: [
          ...result.blockers,
          this.#blocker(lease, 'process_exit_unverifiable', 'prompt_lease_identity_missing'),
        ],
      };
    }
    const inspection = this.#inspectProcess(session.processIdentity);
    if (inspection.status !== 'exited') {
      return {
        ...result,
        blockers: [
          ...result.blockers,
          this.#blocker(
            lease,
            inspection.status === 'active'
              ? 'associated_process_active'
              : 'process_exit_unverifiable',
            inspection.status === 'unverifiable' ? inspection.reason : 'prompt_runtime_active',
          ),
        ],
      };
    }
    this.#database.transaction(() => {
      this.#promptOutcomes.failAfterRuntimeExit(outcome.id, this.#now().toISOString());
      this.#reconcilePromptOperation(operation);
      const native = this.#journal.getByKey(`${operation.idempotencyKey}_native`);
      if (native !== undefined) this.#reconcilePromptOperation(native);
      if (!this.#safety.releaseLease(lease)) {
        throw new Error('Heavy-work lease changed during startup reconciliation.');
      }
      this.#appendLeaseAudit(lease, 'released', 'verified_process_exit');
    });
    return { ...result, releasedHeavyLease: lease };
  }

  #reconcilePromptOperation(entry: JournalEntry): void {
    let current = entry;
    if (current.state === 'prepared') {
      this.#journal.transition(current.id, current.version, 'failed', this.#now().toISOString());
      return;
    }
    if (current.state === 'sent') {
      current = this.#journal.transition(
        current.id,
        current.version,
        'unknown',
        this.#now().toISOString(),
      );
    }
    if (current.state === 'unknown') {
      this.#journal.transition(
        current.id,
        current.version,
        'reconciled',
        this.#now().toISOString(),
        'runtime_exit_verified',
      );
    }
  }

  #initialBlocker(
    lease: WorkLease,
    owner: SessionRecord | undefined,
    launchNotAttempted: boolean,
  ): StartupReconciliationBlocker | undefined {
    if (this.#hasUnresolvedEmergencyOperation()) {
      return this.#blocker(lease, 'unresolved_emergency_operation');
    }
    if (owner === undefined) return this.#blocker(lease, 'owner_session_missing');
    if (owner.processIdentity === undefined && !launchNotAttempted) {
      return this.#blocker(lease, 'process_exit_unverifiable', 'process_identity_missing');
    }
    return undefined;
  }

  #runtimeLaunchNotAttempted(sessionId: string): boolean {
    const start = this.#journal.getUnresolved('session.start', sessionId);
    return (
      start?.state === 'sent' &&
      this.#journal.getByKey(`${start.idempotencyKey}_runtime`) === undefined
    );
  }

  #hasUnresolvedEmergencyOperation(): boolean {
    return (
      this.#database.get(
        `SELECT 1 FROM operation_journal
         WHERE operation_type = 'emergency.stop' AND state IN ('prepared','sent','unknown')
         LIMIT 1`,
      ) !== undefined
    );
  }

  #blocker(
    lease: WorkLease,
    reason: StartupReconciliationBlocker['reason'],
    detail?: string,
  ): StartupReconciliationBlocker {
    return {
      sessionId: lease.ownerId,
      leaseGeneration: lease.generation,
      reason,
      ...(detail === undefined ? {} : { detail }),
    };
  }

  #appendLeaseAudit(
    lease: WorkLease,
    outcome: 'preserved' | 'released',
    reason: string,
    detail?: string,
  ): void {
    this.#audit.append({
      occurredAt: this.#now().toISOString(),
      operation: 'managed_session.lease_reconciliation',
      targetType: 'session',
      targetId: lease.ownerId,
      outcome,
      correlationId: this.#correlationId(),
      details: {
        generation: lease.generation,
        reason,
        ...(detail === undefined ? {} : { detail }),
      },
    });
  }
}

function isLive(session: SessionRecord): boolean {
  return ['starting', 'running', 'waiting', 'waiting_for_approval', 'paused'].includes(
    session.state,
  );
}

function sameLease(current: WorkLease | undefined, expected: WorkLease): boolean {
  return (
    current?.kind === expected.kind &&
    current.ownerId === expected.ownerId &&
    current.generation === expected.generation
  );
}

function sameIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.executablePath === right.executablePath &&
    left.runtimeNonce === right.runtimeNonce
  );
}
