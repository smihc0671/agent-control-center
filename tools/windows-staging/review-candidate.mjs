import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inventory, ordinaryAncestors } from './staging-artifact.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const git = 'C:\\Program Files\\Git\\cmd\\git.exe';
const exec = promisify(execFile);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const textExtension = /\.(?:[cm]?js|[cm]?ts|tsx|json|md|ps1|cs|css|html|ya?ml|svg)$/iu;
export function candidateSourceAllowed(name) {
  return !/(?:^|\/)(?:\.git|\.tmp|node_modules|dist|coverage|\.opencode)(?:\/|$)|(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|auth\.json)$|\.(?:docx|sqlite(?:3)?|db|key|pem|pfx|dpapi|log)$/iu.test(
    name,
  );
}
function sourceBytes(name, bytes) {
  return textExtension.test(name) || /(?:^|\/)\.[\w-]+$/u.test(name)
    ? Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'))
    : bytes;
}
async function run(executable, args, cwd, env = process.env) {
  return exec(executable, args, {
    cwd,
    env,
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 1024 * 1024,
  });
}
export async function worktreePin() {
  await ordinaryAncestors(repository);
  const tracked = (await run(git, ['ls-files', '-z'], repository)).stdout
    .split('\0')
    .filter(Boolean);
  const added = (
    await run(git, ['ls-files', '--others', '--exclude-standard', '-z'], repository)
  ).stdout
    .split('\0')
    .filter(Boolean)
    .filter(
      (name) =>
        /^(?:apps|packages|tests|tools|docs)\//u.test(name) &&
        textExtension.test(name) &&
        !/\.(?:json|ya?ml)$/iu.test(name),
    );
  if (tracked.some((name) => !candidateSourceAllowed(name)))
    throw new Error('Excluded tracked source file refuses candidate creation.');
  const files = {};
  for (const name of [...new Set([...tracked, ...added])].sort()) {
    if (!candidateSourceAllowed(name))
      throw new Error('Excluded untracked source file refuses candidate creation.');
    if (path.isAbsolute(name) || name.split('/').includes('..'))
      throw new Error('Invalid source inventory name.');
    const file = path.join(repository, name);
    await ordinaryAncestors(path.dirname(file));
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error('Nonordinary candidate source file.');
    files[name] = hash(sourceBytes(name, await readFile(file)));
  }
  return {
    baselineCommit: (await run(git, ['rev-parse', 'HEAD'], repository)).stdout.trim(),
    sourceSha256: hash(JSON.stringify(files)),
    files,
  };
}
export async function verifyReviewCandidate(root, sourceSha256, expectedManifestSha256) {
  await ordinaryAncestors(root);
  const bytes = await readFile(path.join(root, 'artifact-manifest.json'));
  if (hash(bytes) !== expectedManifestSha256)
    throw new Error('Review candidate manifest mismatch.');
  const manifest = JSON.parse(bytes);
  if (
    manifest.version !== 'review-candidate-v1' ||
    manifest.sourceSha256 !== sourceSha256 ||
    manifest.commitPinned !== false ||
    manifest.activationApproved !== false ||
    manifest.publicationApproved !== false
  )
    throw new Error('Review candidate scope mismatch.');
  const actual = await inventory(root);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files))
    throw new Error('Review candidate inventory mismatch.');
  const pin = JSON.parse(await readFile(path.join(root, 'source-pin.json'), 'utf8'));
  if (hash(JSON.stringify(pin.files)) !== sourceSha256 || pin.sourceSha256 !== sourceSha256)
    throw new Error('Review candidate source pin mismatch.');
  for (const [name, digest] of Object.entries(pin.files)) {
    if (!candidateSourceAllowed(name) || actual[`source/${name}`]?.sha256 !== digest)
      throw new Error('Review source differs from content pin.');
  }
  return {
    verified: true,
    root,
    sourceSha256,
    manifestSha256: expectedManifestSha256,
    inventoryEntries: Object.keys(actual).length,
    sourceFiles: Object.keys(pin.files).length,
    commitPinned: false,
    publicationApproved: false,
    activationApproved: false,
  };
}
async function build(expectedPin) {
  const pin = await worktreePin();
  if (pin.sourceSha256 !== expectedPin)
    throw new Error('Worktree changed since the reviewed content pin.');
  const parent = path.join(repository, '.tmp', 'review-candidates');
  await ordinaryAncestors(path.dirname(parent));
  await mkdir(parent, { recursive: true });
  await ordinaryAncestors(parent);
  const root = path.join(parent, expectedPin);
  await mkdir(root); // Preserve every previous candidate/partial build.
  const source = path.join(root, 'source');
  await mkdir(source);
  for (const [name, digest] of Object.entries(pin.files)) {
    const bytes = sourceBytes(name, await readFile(path.join(repository, name)));
    if (hash(bytes) !== digest) throw new Error('Source changed during snapshot.');
    const target = path.join(source, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }
  await writeFile(path.join(root, 'source-pin.json'), JSON.stringify(pin, null, 2), { flag: 'wx' });
  await mkdir(path.join(root, 'runtime'));
  await copyFile(process.execPath, path.join(root, 'runtime', 'node.exe'));
  const noConfig = path.join(root, 'empty-npm-config');
  await writeFile(noConfig, '', { flag: 'wx' });
  const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const cache = path.join(repository, '.tmp', 'h006a-artifacts', 'npm-cache');
  await ordinaryAncestors(cache);
  console.log(
    (
      await run(
        process.execPath,
        [
          npm,
          'ci',
          '--offline',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--userconfig',
          noConfig,
          '--globalconfig',
          path.join(root, 'absent-global-config'),
          '--cache',
          cache,
        ],
        source,
        env,
      )
    ).stdout,
  );
  console.log((await run(process.execPath, [npm, 'run', 'build'], source, env)).stdout);
  if ((await worktreePin()).sourceSha256 !== expectedPin)
    throw new Error('Worktree changed during candidate validation.');
  const manifest = JSON.stringify(
    {
      version: 'review-candidate-v1',
      ...pin,
      commitPinned: false,
      publicationApproved: false,
      activationApproved: false,
      nodeVersion: process.version,
      files: await inventory(root),
    },
    null,
    2,
  );
  await writeFile(path.join(root, 'artifact-manifest.json'), manifest, { flag: 'wx' });
  return verifyReviewCandidate(root, expectedPin, hash(manifest));
}
async function main() {
  const [mode, pin, digest] = process.argv.slice(2);
  if (mode === '--plan') {
    const result = await worktreePin();
    console.log(
      JSON.stringify({
        baselineCommit: result.baselineCommit,
        sourceSha256: result.sourceSha256,
        sourceFiles: Object.keys(result.files).length,
        commitPinned: false,
        productionMutation: false,
      }),
    );
  } else if (mode === '--build' && /^[a-f0-9]{64}$/u.test(pin ?? ''))
    console.log(JSON.stringify(await build(pin)));
  else if (
    mode === '--verify' &&
    /^[a-f0-9]{64}$/u.test(pin ?? '') &&
    /^[a-f0-9]{64}$/u.test(digest ?? '')
  ) {
    console.log(
      JSON.stringify(
        await verifyReviewCandidate(
          path.join(repository, '.tmp', 'review-candidates', pin),
          pin,
          digest,
        ),
      ),
    );
  } else
    throw new Error(
      'Use --plan, --build <source-sha256>, or --verify <source-sha256> <manifest-sha256>.',
    );
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(
      'Review candidate preparation failed; preserve evidence and inspect the failed gate.',
    );
    process.exitCode = 1;
  });
}
