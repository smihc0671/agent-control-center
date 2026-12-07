import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './control-api.js';
import type { ExecutionGateState } from './types.js';
import type { EmergencyStopSummary } from './emergency-data.js';
import { message } from './ui.js';

export function useEmergencyControl(authenticated: boolean) {
  const [gate, setGate] = useState<ExecutionGateState>();
  const latestGate = useRef(gate);
  latestGate.current = gate;
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<EmergencyStopSummary>();
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const sending = useRef(false);
  const key = useRef<string | undefined>(undefined);
  const epoch = useRef(0);
  const readVersion = useRef(0);
  const refresh = useCallback(async () => {
    const generation = epoch.current;
    const version = ++readVersion.current;
    try {
      const state = await api.executionGate();
      if (generation === epoch.current && version === readVersion.current) {
        setGate((current) =>
          current !== undefined && current.generation > state.generation ? current : state,
        );
        setError(undefined);
      }
    } catch {
      if (generation === epoch.current && version === readVersion.current) {
        setGate(undefined);
        setError('Safety state is unavailable. Execution must not be assumed unlocked.');
      }
    }
  }, []);
  useEffect(() => {
    epoch.current += 1;
    if (!authenticated) {
      setGate(undefined);
      setResult(undefined);
      setError(undefined);
      setUncertain(false);
      setPending(false);
      key.current = undefined;
      return;
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    const foreground = () => {
      if (document.visibilityState !== 'hidden' && navigator.onLine) void refresh();
    };
    window.addEventListener('focus', foreground);
    window.addEventListener('online', foreground);
    document.addEventListener('visibilitychange', foreground);
    return () => {
      epoch.current += 1;
      window.clearInterval(timer);
      window.removeEventListener('focus', foreground);
      window.removeEventListener('online', foreground);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [authenticated, refresh]);
  const stop = async () => {
    if (
      !authenticated ||
      sending.current ||
      !navigator.onLine ||
      gate?.emergencyStopAvailable === false
    )
      return;
    sending.current = true;
    const generation = ++epoch.current; // Older in-flight reads cannot erase this conservative state.
    key.current ??= `emergency_${crypto.randomUUID().replaceAll('-', '')}`;
    setPending(true);
    setUncertain(true);
    setError(undefined);
    try {
      const response = await api.emergencyStop(key.current);
      if (generation !== epoch.current) return;
      setResult(response);
      await refresh();
    } catch (cause) {
      if (generation === epoch.current)
        setError(`${message(cause)} Outcome is unverified; do not assume stopped.`);
    } finally {
      sending.current = false;
      if (generation === epoch.current) setPending(false);
    }
  };
  const updateEpoch = epoch.current;
  const update = (state: ExecutionGateState) => {
    // The caller retains this render's callback while awaiting its unlock acknowledgement.
    const current = latestGate.current;
    if (
      !authenticated ||
      updateEpoch !== epoch.current ||
      (current !== undefined &&
        (current.generation > state.generation ||
          (current.generation === state.generation &&
            current.status === 'locked' &&
            state.status === 'unlocked')))
    )
      return;
    epoch.current += 1;
    setGate(state);
    setResult(undefined);
    setUncertain(false);
    setError(undefined);
    key.current = undefined;
  };
  return { gate, result, error, pending, uncertain, refresh, stop, update };
}
export type EmergencyControl = ReturnType<typeof useEmergencyControl>;
