import type { UnattendedWorkerPort } from '@agent-control-center/core';

import type { UnattendedSupervisorTick } from './unattended-supervisor.js';
import type {
  UnattendedTaskRecord,
  UnattendedTaskRepository,
} from './unattended-task-repository.js';

export async function shutdownUnattendedSupervisor(input: {
  readonly tasks: UnattendedTaskRepository;
  readonly worker: UnattendedWorkerPort;
  readonly signal: AbortSignal;
  readonly transition: (
    task: UnattendedTaskRecord,
    to: Parameters<UnattendedTaskRepository['transition']>[0]['to'],
    reason: string,
    updates?: Partial<
      Pick<
        Parameters<UnattendedTaskRepository['transition']>[0],
        'workerSessionId' | 'attempt' | 'retryAt' | 'quotaAttempt' | 'usage'
      >
    >,
  ) => UnattendedTaskRecord;
}): Promise<UnattendedSupervisorTick> {
  const task = input.tasks.getActive();
  if (task === undefined) return { status: 'idle' };
  if (task.workerSessionId === undefined) {
    const unresolved = input.transition(
      task,
      'attention_required',
      'host_shutdown_start_outcome_unknown',
    );
    return { status: 'attention_required', task: unresolved };
  }
  const stopping = input.transition(task, 'stopping_worker', 'host_shutdown_requested');
  try {
    const stopped = await input.worker.stop(task.workerSessionId, 'host_shutdown', input.signal);
    if (!stopped.stopped) throw new Error('Worker stop was not verified.');
    const ready = input.transition(
      stopping,
      task.checkpoint === undefined ? 'attention_required' : 'ready_to_continue',
      task.checkpoint === undefined
        ? 'host_shutdown_without_checkpoint'
        : 'host_shutdown_cleanup_confirmed',
      { workerSessionId: null },
    );
    return {
      status: ready.state === 'attention_required' ? 'attention_required' : 'advanced',
      task: ready,
    };
  } catch {
    const unresolved = input.transition(
      stopping,
      'attention_required',
      'host_shutdown_worker_outcome_unknown',
    );
    return { status: 'attention_required', task: unresolved };
  }
}
