import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { WindowsJobProcess } from '@agent-control-center/platform-windows';
import { connectLocalLifecycle } from '../../apps/server/dist/manual/local-lifecycle.js';

const child = WindowsJobProcess.launch({
  executablePath: process.execPath,
  arguments: ['-e', 'setInterval(() => {}, 1000)'],
  workingDirectory: process.cwd(),
  environment: { SystemRoot: process.env['SystemRoot'] },
  runtimeNonce: 'nested-fixture-job-12345678',
});
const server = createServer((_request, response) => response.end('healthy'));
server.listen(Number(process.env['FIXTURE_PORT']), '127.0.0.1');
const close = await connectLocalLifecycle(process.env, () => {
  if (process.env['FIXTURE_BEHAVIOR'] === 'ignore') return;
  void child.terminate(5000).then((exited) => {
    if (!exited) throw new Error('Nested fixture exit unproven');
    child.releaseAfterExit();
    server.close(() => void close().then(() => process.exit(0)));
  });
});
writeFileSync(
  process.env['FIXTURE_RECORD'],
  JSON.stringify({ pid: process.pid, child: child.identity.pid }),
);
