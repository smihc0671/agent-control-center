import type { EmergencyControl } from './use-emergency-control.js';
import { Notice } from './ui.js';

export function EmergencyStatus({
  control,
  owner,
  onOpen,
}: {
  readonly control: EmergencyControl;
  readonly owner: boolean;
  readonly onOpen: () => void;
}) {
  const locked = control.uncertain || control.gate?.status === 'locked';
  return (
    <aside className="emergency-status" aria-label="Emergency execution status">
      {locked ? (
        <Notice tone="danger">
          <strong>Execution locked or emergency outcome unverified.</strong> New agent work requires
          verified safety state and explicit owner unlock.
        </Notice>
      ) : control.gate === undefined ? (
        <Notice tone="warning">
          Execution lock state unavailable. Do not assume execution is unlocked.
        </Notice>
      ) : null}
      {owner ? (
        <button className="emergency-button" onClick={onOpen}>
          Emergency controls
        </button>
      ) : null}
    </aside>
  );
}
