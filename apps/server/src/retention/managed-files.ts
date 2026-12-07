import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface FileEvidence {
  readonly identity: string;
  readonly bytes: number;
  readonly sha256: string;
}
const identityOf = (s: Awaited<ReturnType<typeof info>>) =>
  `${String(s.dev)}:${String(s.ino)}:${String(s.birthtimeNs)}`;
const info = (file: string) => lstat(file, { bigint: true });

export async function ordinaryPath(file: string): Promise<void> {
  const normalized = path.resolve(file);
  if (
    normalized !== file ||
    (process.platform === 'win32' && (!/^[A-Za-z]:\\/u.test(file) || file.slice(2).includes(':')))
  )
    throw new Error('Storage path namespace refused.');
  for (let current = normalized; ; current = path.dirname(current)) {
    const s = await info(current);
    const canonical = await realpath(current);
    if (
      s.isSymbolicLink() ||
      canonical.toLocaleLowerCase('en-US') !== current.toLocaleLowerCase('en-US')
    )
      throw new Error('Storage path alias refused.');
    if (path.dirname(current) === current) return;
  }
}

/** Fixed private root, single-leaf operations; no recursive deletion or discovery-based adoption. */
export class ManagedFiles {
  readonly root: string;
  #identity: string | undefined;
  constructor(root: string) {
    if (!path.isAbsolute(root) || path.resolve(root) !== root)
      throw new Error('Storage root must be canonical and absolute.');
    this.root = path.resolve(root);
  }
  async verifyRoot(): Promise<void> {
    await ordinaryPath(this.root);
    const stat = await info(this.root);
    if (!stat.isDirectory()) throw new Error('Storage root is not a directory.');
    const identity = identityOf(stat);
    if (this.#identity !== undefined && this.#identity !== identity)
      throw new Error('Storage root identity changed.');
    this.#identity = identity;
  }
  file(name: string): string {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9.-]{0,100}$/u.test(name) ||
      name.includes('..') ||
      /[ .]$/u.test(name)
    )
      throw new Error('Storage leaf refused.');
    return path.join(this.root, name);
  }
  async inspect(name: string): Promise<FileEvidence> {
    await this.verifyRoot();
    const file = this.file(name);
    await ordinaryPath(file);
    const before = await info(file);
    if (!before.isFile() || before.nlink !== 1n) throw new Error('Storage file type/link refused.');
    const handle = await open(file, 'r');
    try {
      const held = await handle.stat({ bigint: true });
      if (identityOf(held) !== identityOf(before))
        throw new Error('Storage file identity changed.');
      const hash = createHash('sha256');
      for await (const bytes of handle.createReadStream({ autoClose: false }))
        hash.update(bytes as Buffer);
      const after = await info(file);
      if (
        identityOf(after) !== identityOf(before) ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs
      )
        throw new Error('Storage file changed during verification.');
      return { identity: identityOf(held), bytes: Number(held.size), sha256: hash.digest('hex') };
    } finally {
      await handle.close();
    }
  }
  async remove(name: string, expected: FileEvidence): Promise<void> {
    const actual = await this.inspect(name);
    if (
      actual.identity !== expected.identity ||
      actual.sha256 !== expected.sha256 ||
      actual.bytes !== expected.bytes
    )
      throw new Error('Storage deletion evidence mismatch.');
    await this.verifyRoot();
    const before = await info(this.file(name));
    if (identityOf(before) !== actual.identity || before.nlink !== 1n || !before.isFile())
      throw new Error('Storage deletion identity changed.');
    await unlink(this.file(name));
  }
}

/** Account for *all* in-root ordinary bytes, including WAL/SHM, pinned/unknown backups and evidence. */
export async function measureStorage(
  root: string,
): Promise<{ dataBytes: number; freeBytes: number }> {
  await ordinaryPath(root);
  let entries = 0,
    dataBytes = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    if (dir === undefined) break;
    await ordinaryPath(dir);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (++entries > 100_000) throw new Error('Storage inventory limit exceeded.');
      const name = path.join(dir, item.name),
        s = await info(name);
      if (s.isSymbolicLink() || (!s.isFile() && !s.isDirectory()))
        throw new Error('Storage inventory link/type refused.');
      if (s.isDirectory()) pending.push(name);
      else {
        if (s.nlink !== 1n) throw new Error('Storage inventory hardlink refused.');
        dataBytes += Number(s.size);
      }
    }
  }
  const space = await statfs(root, { bigint: true });
  return { dataBytes, freeBytes: Number(space.bavail * space.bsize) };
}
