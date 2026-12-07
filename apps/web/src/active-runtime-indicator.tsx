import type { OmniRouteSummary } from './types.js';

export function ActiveRuntimeIndicator({
  summary,
}: {
  readonly summary: OmniRouteSummary | undefined;
}) {
  const runtime = summary?.activeRuntime;
  const status = runtime?.status ?? 'waiting';
  const identity =
    (status === 'available' || status === 'stale') &&
    runtime?.provider !== undefined &&
    runtime.model !== undefined
      ? `${runtime.kind === 'local' ? 'Local' : (runtime.providerLabel ?? runtime.provider)} · ${runtime.modelLabel ?? runtime.model}`
      : status === 'waiting'
        ? 'AI provider: Waiting'
        : status === 'unknown'
          ? 'AI provider: Unknown'
          : 'AI provider: Unavailable';
  return (
    <div
      className={`active-runtime ${status}`}
      aria-label={`Most recently used AI runtime: ${identity}`}
      title="Most recently used provider and model across this ACC host"
    >
      <span className="active-runtime-dot" aria-hidden="true" />
      <span>{identity}</span>
    </div>
  );
}
