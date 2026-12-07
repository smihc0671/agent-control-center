import { closeSync, openSync, writeFileSync } from 'node:fs';
import { setInterval } from 'node:timers';

const [signalPath, mode] = process.argv.slice(2);
if (signalPath === undefined || (mode !== 'wait' && mode !== 'ignore')) {
  process.exitCode = 2;
} else {
  const descriptor = openSync(signalPath, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${String(process.pid)}\n`, { encoding: 'ascii', flush: true });
  } finally {
    closeSync(descriptor);
  }

  if (mode === 'wait') {
    process.once('message', (message) => {
      if (message === 'shutdown') process.exit(0);
    });
  }
  setInterval(() => undefined, 60_000);
}
