import { setTimeout as delay } from 'node:timers/promises';

const lifetimeMilliseconds = Number(process.argv[2]);
if (!Number.isSafeInteger(lifetimeMilliseconds) || lifetimeMilliseconds < 1_000) process.exit(2);

await delay(lifetimeMilliseconds);
