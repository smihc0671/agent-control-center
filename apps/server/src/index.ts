import { pathToFileURL } from 'node:url';

import { runUnattendedSupervisor } from './supervisor/run-unattended-supervisor.js';
import { runManualControlCenter } from './manual/run-manual-control-center.js';
import { formatStartupFailure } from './startup-diagnostics.js';

export { runUnattendedSupervisor } from './supervisor/run-unattended-supervisor.js';
export { runManualControlCenter } from './manual/run-manual-control-center.js';

export async function runEntrypoint(
  run: () => Promise<void>,
  writeDiagnostic: (message: string) => void = (message) => {
    process.stderr.write(message);
  },
): Promise<0 | 1> {
  try {
    await run();
    return 0;
  } catch (error) {
    writeDiagnostic(formatStartupFailure(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.argv.includes('--manual') ? runManualControlCenter : runUnattendedSupervisor;
  void runEntrypoint(run).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
