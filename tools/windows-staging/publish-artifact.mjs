import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ordinaryAncestors, verifyArtifact, inside } from './staging-artifact.mjs';

/** Destination parent ACL is checked by the owner procedure before calling this closed publisher. */
export async function publishArtifact(source, destination, commit, digest) {
  if (!/^[a-f0-9]{40}$/u.test(commit) || !/^[a-f0-9]{64}$/u.test(digest))
    throw new Error('Invalid release pin.');
  if (
    !path.isAbsolute(source) ||
    !path.isAbsolute(destination) ||
    source.toLowerCase() === destination.toLowerCase() ||
    inside(source, destination) ||
    inside(destination, source)
  )
    throw new Error('Publication paths overlap.');
  await verifyArtifact(source, commit, digest);
  await ordinaryAncestors(path.dirname(destination));
  await mkdir(destination); // Never overwrite, merge or adopt an existing release.
  const manifest = JSON.parse(await readFile(path.join(source, 'artifact-manifest.json'), 'utf8'));
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (entry.link !== undefined) continue;
    await mkdir(path.dirname(path.join(destination, name)), { recursive: true });
    await copyFile(path.join(source, name), path.join(destination, name), constants.COPYFILE_EXCL);
  }
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (entry.link === undefined) continue;
    await mkdir(path.dirname(path.join(destination, name)), { recursive: true });
    await symlink(path.join(destination, entry.link), path.join(destination, name), 'junction');
  }
  await copyFile(
    path.join(source, 'artifact-manifest.json'),
    path.join(destination, 'artifact-manifest.json'),
    constants.COPYFILE_EXCL,
  );
  return verifyArtifact(destination, commit, digest);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publishArtifact(...process.argv.slice(2))
    .then((result) => console.log(JSON.stringify(result)))
    .catch(() => {
      console.error(
        'Release publication failed; preserve partial destination and do not launch it.',
      );
      process.exitCode = 1;
    });
}
