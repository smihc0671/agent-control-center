import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Public snapshots carry no private development-history pin. Deployment artifact
// CLI operations stay disabled until a separately reviewed baseline is selected.
const baseline = null;
const git = path.join(path.dirname(path.dirname(process.execPath)), 'Git/cmd/git.exe');
const tar = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32/tar.exe');
const links = new Map(
  [
    'server',
    'web',
    'adapter-opencode',
    'contracts',
    'core',
    'integration-omniroute',
    'platform-windows',
  ].map((name) => [
    `source/node_modules/@agent-control-center/${name}`,
    `source/${['server', 'web'].includes(name) ? 'apps' : 'packages'}/${name}`,
  ]),
);

export function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export async function ordinaryAncestors(filename) {
  for (let current = path.resolve(filename); ; current = path.dirname(current)) {
    if (
      (await lstat(current)).isSymbolicLink() ||
      (await realpath(current)).toLowerCase() !== current.toLowerCase()
    ) {
      throw new Error('Artifact paths must not traverse aliases or reparse points.');
    }
    if (path.dirname(current) === current) return;
  }
}

const hash = async (filename) =>
  createHash('sha256')
    .update(await readFile(filename))
    .digest('hex');

/** Exact inventory, including workspace links; external or unexpected links fail closed. */
export async function inventory(root, directory = root) {
  const result = Object.create(null);
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const filename = path.join(directory, entry.name);
    const relative = path.relative(root, filename).replaceAll('\\', '/');
    if (relative === 'artifact-manifest.json') continue;
    const stat = await lstat(filename);
    if (stat.isSymbolicLink()) {
      const expected = links.get(relative);
      const target = await realpath(filename);
      if (
        expected === undefined ||
        !inside(root, target) ||
        target.toLowerCase() !== path.join(root, expected).toLowerCase()
      ) {
        throw new Error('Unexpected artifact link.');
      }
      result[relative] = { link: expected };
    } else if (stat.isDirectory()) {
      Object.assign(result, await inventory(root, filename));
    } else if (stat.isFile()) {
      result[relative] = { sha256: await hash(filename) };
    } else throw new Error('Unexpected artifact file type.');
  }
  return result;
}

export async function verifyArtifact(root, commit, expectedManifestSha256) {
  await ordinaryAncestors(root);
  const manifestPath = path.join(root, 'artifact-manifest.json');
  if (!(await lstat(manifestPath)).isFile() || (await lstat(manifestPath)).isSymbolicLink())
    throw new Error('Invalid manifest file.');
  const manifestSha256 = await hash(manifestPath);
  if (expectedManifestSha256 !== undefined && manifestSha256 !== expectedManifestSha256)
    throw new Error('Manifest digest mismatch.');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.version !== 1 || manifest.commit !== commit || manifest.activationApproved !== false)
    throw new Error('Artifact pin mismatch.');
  const actual = await inventory(root);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files))
    throw new Error('Artifact inventory mismatch.');
  return {
    verified: true,
    commit,
    manifestSha256,
    fileCount: Object.keys(actual).length,
    activationApproved: false,
  };
}

async function run(executable, args, cwd, environment = process.env) {
  return exec(executable, args, {
    cwd,
    env: environment,
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 512 * 1024,
  });
}

async function main(mode, commit, manifestSha256) {
  if (baseline === null)
    throw new Error('Artifact CLI is unsupported in this public source snapshot.');
  if (!['--plan', '--build', '--verify'].includes(mode) || !/^[a-f0-9]{40}$/u.test(commit ?? ''))
    throw new Error('Use --plan, --build, or --verify with a full reviewed commit SHA.');
  const root = path.join(repository, '.tmp', 'h006a-artifacts', commit);
  await ordinaryAncestors(repository);
  await ordinaryAncestors(git);
  await ordinaryAncestors(tar);
  await run(git, ['merge-base', '--is-ancestor', baseline, commit], repository);
  const resolved = (await run(git, ['rev-parse', `${commit}^{commit}`], repository)).stdout.trim();
  if (resolved !== commit) throw new Error('Commit pin mismatch.');
  if (mode === '--plan') {
    console.log(
      JSON.stringify({ commit, baseline, root, mutation: false, activationApproved: false }),
    );
    return;
  }
  if (mode === '--verify') {
    if (!/^[a-f0-9]{64}$/u.test(manifestSha256 ?? ''))
      throw new Error('Verification requires the independently recorded manifest SHA-256.');
    console.log(JSON.stringify(await verifyArtifact(root, commit, manifestSha256)));
    return;
  }
  const temp = path.join(repository, '.tmp');
  await ordinaryAncestors(temp);
  const parent = path.dirname(root);
  await mkdir(parent, { recursive: true });
  await ordinaryAncestors(parent);
  await mkdir(root); // Never replace a prior release, even if a build was interrupted.
  const source = path.join(root, 'source');
  const archive = path.join(root, 'source.tar');
  const names = (await run(git, ['ls-tree', '-r', '--name-only', commit], repository)).stdout.split(
    /\r?\n/u,
  );
  if (
    names.some((name) =>
      /(?:^|\/)(?:\.env(?:\..*)?|auth\.json)$|\.(?:docx|sqlite(?:3)?|db|key|pem|pfx|dpapi)$/iu.test(
        name,
      ),
    )
  )
    throw new Error('Excluded source artifact present.');
  // Preserve committed LF bytes independently of the host's checkout conversion settings.
  await run(
    git,
    ['-c', 'core.autocrlf=false', 'archive', '--format=tar', `--output=${archive}`, commit],
    repository,
  );
  await mkdir(source);
  await run(tar, ['-xf', archive, '-C', source], repository);
  const runtime = path.join(root, 'runtime');
  await mkdir(runtime);
  await copyFile(process.execPath, path.join(runtime, 'node.exe'));
  const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  await ordinaryAncestors(npm);
  const environment = {};
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  // Neither user npm configuration nor a production OpenCode/OmniRoute profile is copied.
  const noConfig = path.join(root, 'empty-npm-config');
  await writeFile(noConfig, '', { flag: 'wx' });
  await run(
    process.execPath,
    [
      npm,
      'ci',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--userconfig',
      noConfig,
      '--globalconfig',
      path.join(root, 'absent-global-config'),
      '--cache',
      path.join(parent, 'npm-cache'),
    ],
    source,
    environment,
  );
  await run(process.execPath, [npm, 'run', 'build'], source, environment);
  for (const required of ['apps/server/dist/index.js', 'apps/web/dist/index.html']) {
    if (!(await lstat(path.join(source, required))).isFile())
      throw new Error('Independent build output missing.');
  }
  await writeFile(
    path.join(root, 'artifact-manifest.json'),
    JSON.stringify(
      {
        version: 1,
        commit,
        baseline,
        nodeVersion: process.version,
        activationApproved: false,
        files: await inventory(root),
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  console.log(JSON.stringify(await verifyArtifact(root, commit)));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.argv[3], process.argv[4]).catch(() => {
    // Do not emit package-manager diagnostics or inherited configuration into normal logs.
    console.error('Staging artifact operation failed; preserve the partial directory for review.');
    process.exitCode = 1;
  });
}
