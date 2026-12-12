import { mkdir } from 'node:fs/promises';

export default async function setup(): Promise<void> {
  await mkdir(new URL('../.tmp/', import.meta.url), { recursive: true });
}
