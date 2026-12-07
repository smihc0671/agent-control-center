import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { DatabaseRetention } from './database-retention.js';
import type { ManagedBackups } from './managed-backups.js';
import { ManagedFiles, measureStorage } from './managed-files.js';
import type { StorageGate, StorageStatus } from './storage-gate.js';
import { AuditRepository } from '../audit/audit-repository.js';

export class RetentionService {
  readonly #db: DatabaseConnection;
  readonly #policy: AppConfig['retention'];
  readonly #root: ManagedFiles;
  readonly #gate: StorageGate;
  readonly #records: DatabaseRetention;
  readonly #backups: ManagedBackups;
  readonly #logs: () => Promise<void>;
  readonly #measure: typeof measureStorage;
  readonly #now: () => Date;
  readonly #held: boolean;
  #run: Promise<void> | undefined;
  #probe: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #probeTimer: NodeJS.Timeout | undefined;
  #stopped = false;
  #lastProbe = 0;
  constructor(input: {
    readonly database: DatabaseConnection;
    readonly root: string;
    readonly gate: StorageGate;
    readonly policy: AppConfig['retention'];
    readonly records: DatabaseRetention;
    readonly backups: ManagedBackups;
    readonly logs: () => Promise<void>;
    readonly measure?: typeof measureStorage;
    readonly now?: () => Date;
    readonly held?: boolean;
  }) {
    this.#db = input.database;
    this.#root = new ManagedFiles(input.root);
    this.#gate = input.gate;
    this.#policy = input.policy;
    this.#records = input.records;
    this.#backups = input.backups;
    this.#logs = input.logs;
    this.#measure = input.measure ?? measureStorage;
    this.#now = input.now ?? (() => new Date());
    this.#held = input.held ?? false;
  }
  async start(): Promise<void> {
    await this.runNow();
    if (this.#stopped || this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      void this.runNow();
    }, this.#policy.intervalMs);
    this.#probeTimer = setInterval(() => {
      if (this.#gate.snapshot().status === 'blocked') void this.runNow();
      else void this.checkStorage();
    }, 60_000);
    this.#timer.unref();
    this.#probeTimer.unref();
  }
  async close(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearInterval(this.#probeTimer);
    await Promise.allSettled([this.#run, this.#probe]);
  }
  runNow(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#run ??= (async () => {
      if (this.#probe !== undefined) await this.#probe;
      await this.#cleanup();
    })().finally(() => {
      this.#run = undefined;
    });
    return this.#run;
  }
  async checkStorage(): Promise<boolean> {
    if (this.#stopped) return false;
    if (this.#now().getTime() - this.#lastProbe >= 60_000 && this.#run === undefined) {
      this.#probe ??= this.#sample().finally(() => {
        this.#probe = undefined;
      });
      await this.#probe;
    }
    return this.#gate.allowed(this.#now().getTime());
  }
  snapshot(): StorageStatus {
    return this.#gate.snapshot();
  }
  async #sample(): Promise<void> {
    try {
      await this.#root.verifyRoot();
      const sample = await this.#measure(this.#root.root);
      const backupBytes = (await this.#measure(this.#backups.files.root)).dataBytes;
      const old = this.#gate.snapshot();
      this.#lastProbe = this.#now().getTime();
      const capacity =
        sample.dataBytes > this.#policy.dataBytes ||
        sample.freeBytes < this.#policy.minimumFreeBytes ||
        backupBytes > this.#policy.backupBytes;
      // A disk sample never clears a failed cleanup/write. Only a completed retention pass may do so.
      const failed = old.reason === 'retention_failed' || old.reason === 'capacity';
      this.#gate.record({
        ...old,
        ...sample,
        backupBytes,
        measuredAt: this.#now().toISOString(),
        status: capacity || failed ? 'blocked' : 'ready',
        reason: failed ? old.reason : capacity ? 'capacity' : 'ready',
      });
    } catch {
      this.#gate.record({ status: 'blocked', reason: 'retention_failed' });
    }
  }
  async #cleanup(): Promise<void> {
    const now = this.#now();
    try {
      await this.#root.verifyRoot();
      if (this.#held) {
        const sample = await this.#measure(this.#root.root);
        const backupBytes = (await this.#measure(this.#backups.files.root)).dataBytes;
        const blocked =
          sample.dataBytes > this.#policy.dataBytes ||
          sample.freeBytes < this.#policy.minimumFreeBytes ||
          backupBytes > this.#policy.backupBytes;
        this.#lastProbe = now.getTime();
        this.#gate.record({
          ...sample,
          backupBytes,
          retentionHeld: true,
          measuredAt: now.toISOString(),
          status: blocked ? 'blocked' : 'ready',
          reason: blocked ? 'capacity' : 'ready',
        });
        return; // Initial maintenance generation accounts only; no purge or routine-backup side effect.
      }
      const records = await this.#records.run(now);
      await this.#logs();
      const backups = await this.#backups.prune(now);
      const before = await this.#measure(this.#root.root);
      const needed = this.#backups.estimatedCreationBytes();
      if (
        this.#backups.due(now) &&
        before.freeBytes >= this.#policy.minimumFreeBytes + needed &&
        before.dataBytes + needed <= this.#policy.dataBytes &&
        backups.bytes + needed <= this.#policy.backupBytes
      ) {
        await this.#backups.create(now);
      }
      const sample = await this.#measure(this.#root.root);
      const backupBytes = (await this.#measure(this.#backups.files.root)).dataBytes;
      const blocked =
        sample.freeBytes < this.#policy.minimumFreeBytes ||
        sample.dataBytes > this.#policy.dataBytes ||
        backupBytes > this.#policy.backupBytes ||
        records.activityBytes > this.#policy.activityBytes ||
        records.auditBytes > this.#policy.auditBytes ||
        this.#backups.due(now); // A missing/overdue backup is visible, never silently declared healthy.
      // This write proves persistence recovered; failure leaves admission blocked.
      new AuditRepository(this.#db).append({
        occurredAt: now.toISOString(),
        actorId: 'system_retention',
        operation: 'retention.cleanup',
        targetType: 'storage',
        outcome: blocked ? 'capacity_blocked' : 'completed',
        correlationId: randomUUID(),
        details: { removedRecords: records.removed, removedBackups: backups.removed },
      });
      this.#lastProbe = now.getTime();
      this.#gate.record(
        {
          status: blocked ? 'blocked' : 'ready',
          reason: blocked ? 'capacity' : 'ready',
          measuredAt: now.toISOString(),
          ...sample,
          backupBytes,
        },
        true,
      );
    } catch {
      this.#gate.record({
        status: 'blocked',
        reason: 'retention_failed',
        measuredAt: now.toISOString(),
      });
      // No raw filesystem/SQLite/provider text is logged. Existing records/evidence remain for recovery.
    }
  }
}
