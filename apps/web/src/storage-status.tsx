import { useEffect, useState } from 'react';
import { api } from './control-api.js';
import { Notice } from './ui.js';

export interface StorageStatus {
  readonly retentionHeld?: true;
  readonly status: 'ready' | 'blocked';
  readonly reason: string;
  readonly dataBytes?: number;
  readonly freeBytes?: number;
  readonly backupBytes?: number;
}
export function StorageStatusPanel() {
  const [status, setStatus] = useState<StorageStatus>();
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void api.storage().then(
        (value) => {
          if (!cancelled) setStatus(value);
        },
        () => {
          if (!cancelled) setStatus(undefined);
        },
      );
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  const mib = (n: number | undefined) =>
    n === undefined ? 'Unavailable' : `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return (
    <section className="panel" aria-label="Storage and retention status">
      <h2>Storage and retention</h2>
      {status?.retentionHeld === true ? (
        <p>
          Retention is held for initial maintenance. No purge or routine backup runs in this
          process.
        </p>
      ) : null}
      {status?.status === 'ready' ? (
        <p>Storage checks ready.</p>
      ) : (
        <Notice tone="warning">
          Storage blocked or unavailable. New mutations require verified capacity and retention
          state.
        </Notice>
      )}
      <p>
        Data: {mib(status?.dataBytes)} · Free: {mib(status?.freeBytes)} · Managed backups:{' '}
        {mib(status?.backupBytes)}
      </p>
      <small>
        Protected backups and unresolved recovery evidence are retained even at quota. Emergency
        stop remains independently available.
      </small>
    </section>
  );
}
