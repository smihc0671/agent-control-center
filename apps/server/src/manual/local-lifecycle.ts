import { timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';

/** Private launcher capability, never an HTTP route or inherited by an agent. */
export async function connectLocalLifecycle(
  environment: NodeJS.ProcessEnv,
  stop: () => void,
): Promise<(() => Promise<void>) | undefined> {
  const name = environment['ACC_LIFECYCLE_PIPE'];
  const token = environment['ACC_LIFECYCLE_TOKEN'];
  delete environment['ACC_LIFECYCLE_PIPE'];
  delete environment['ACC_LIFECYCLE_TOKEN'];
  if (name === undefined && token === undefined) return undefined;
  if (
    process.platform !== 'win32' ||
    name === undefined ||
    !/^acc-backend-[a-f0-9]{48}$/u.test(name) ||
    token === undefined ||
    !/^[a-f0-9]{64}$/u.test(token)
  ) {
    throw new Error('Invalid local lifecycle capability.');
  }
  const socket = createConnection(`\\\\.\\pipe\\${name}`);
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => socket.destroy(new Error('Local lifecycle connection timed out.')),
      2_000,
    );
    socket.once('error', reject);
    socket.once('connect', () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.once('close', () => {
      clearTimeout(timeout);
    });
  });
  socket.on('error', () => socket.destroy());
  let request = '';
  socket.on('data', (data: Buffer) => {
    request += data.toString('ascii');
    if (request.length > 80) return void socket.destroy();
    if (!request.endsWith('\n')) return;
    const [credential, command, extra] = request.trimEnd().split(' ');
    if (
      extra !== undefined ||
      credential?.length !== token.length ||
      !timingSafeEqual(Buffer.from(credential), Buffer.from(token))
    ) {
      socket.destroy();
      return;
    }
    request = '';
    if (command === 'status') socket.write('ready\n');
    else if (command === 'stop') {
      socket.write('stopping\n', stop);
    } else socket.destroy();
  });
  return () => {
    socket.destroy();
    return Promise.resolve();
  };
}
