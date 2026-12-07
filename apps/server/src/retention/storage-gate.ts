export interface StorageStatus {
  readonly retentionHeld?: true;
  readonly status: 'ready' | 'blocked';
  readonly reason: 'checking' | 'capacity' | 'retention_failed' | 'storage_write_failed' | 'ready';
  readonly measuredAt?: string;
  readonly dataBytes?: number;
  readonly freeBytes?: number;
  readonly backupBytes?: number;
}
export class StorageGate {
  #status: StorageStatus = { status: 'blocked', reason: 'checking' };
  #writeFailed = false;
  snapshot(): StorageStatus {
    return this.#status;
  }
  markWriteFailure(): void {
    this.#writeFailed = true;
    this.#status = { ...this.#status, status: 'blocked', reason: 'storage_write_failed' };
  }
  record(status: StorageStatus, successfulCleanup = false): void {
    if (successfulCleanup) this.#writeFailed = false;
    this.#status = this.#writeFailed
      ? { ...status, status: 'blocked', reason: 'storage_write_failed' }
      : status;
  }
  allowed(now = Date.now()): boolean {
    const at = this.#status.measuredAt;
    return (
      this.#status.status === 'ready' &&
      at !== undefined &&
      now >= Date.parse(at) &&
      now - Date.parse(at) <= 120_000
    );
  }
}
