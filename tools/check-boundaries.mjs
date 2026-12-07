import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { classifySourceFileSize } from './check-boundary-policy.mjs';

const root = process.cwd();
const workspaces = {
  '@agent-control-center/contracts': {
    path: 'packages/contracts',
    allowed: [],
  },
  '@agent-control-center/core': {
    path: 'packages/core',
    allowed: ['@agent-control-center/contracts'],
  },
  '@agent-control-center/platform-windows': {
    path: 'packages/platform-windows',
    allowed: ['@agent-control-center/contracts', '@agent-control-center/core'],
  },
  '@agent-control-center/adapter-opencode': {
    path: 'packages/adapter-opencode',
    allowed: [
      '@agent-control-center/contracts',
      '@agent-control-center/core',
      '@agent-control-center/platform-windows',
    ],
  },
  '@agent-control-center/integration-omniroute': {
    path: 'packages/integration-omniroute',
    allowed: ['@agent-control-center/contracts', '@agent-control-center/core'],
  },
  '@agent-control-center/server': {
    path: 'apps/server',
    allowed: [
      '@agent-control-center/contracts',
      '@agent-control-center/core',
      '@agent-control-center/platform-windows',
      '@agent-control-center/adapter-opencode',
      '@agent-control-center/integration-omniroute',
    ],
  },
  '@agent-control-center/web': {
    path: 'apps/web',
    allowed: ['@agent-control-center/contracts'],
  },
};

const internalNames = new Set(Object.keys(workspaces));
const errors = [];
const warnings = [];

for (const [name, workspace] of Object.entries(workspaces)) {
  const workspaceRoot = path.join(root, workspace.path);
  const manifest = JSON.parse(await readFile(path.join(workspaceRoot, 'package.json'), 'utf8'));
  const declared = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
  };

  for (const dependency of Object.keys(declared)) {
    if (internalNames.has(dependency) && !workspace.allowed.includes(dependency)) {
      errors.push(`${name} may not declare a dependency on ${dependency}`);
    }
  }

  for (const file of await sourceFiles(workspaceRoot)) {
    const relativeFile = path.relative(root, file).replaceAll('\\', '/');
    const source = await readFile(file, 'utf8');
    const lineCount = source.split(/\r?\n/u).length;
    const sizeFinding = classifySourceFileSize(relativeFile, lineCount);

    if (sizeFinding?.level === 'error') errors.push(sizeFinding.message);
    else if (sizeFinding) warnings.push(sizeFinding.message);

    for (const specifier of importSpecifiers(source)) {
      if (specifier.includes('/src/') || specifier.includes('/dist/')) {
        if (!specifier.startsWith('../') && !specifier.startsWith('./')) {
          errors.push(`${relativeFile} imports a package implementation path: ${specifier}`);
        }
      }

      if (specifier.startsWith('../') && crossesWorkspace(relativeFile, specifier)) {
        errors.push(`${relativeFile} uses a cross-workspace relative import: ${specifier}`);
      }

      const internalPackage = [...internalNames].find(
        (candidate) => specifier === candidate || specifier.startsWith(`${candidate}/`),
      );
      if (internalPackage && !workspace.allowed.includes(internalPackage)) {
        errors.push(`${name} may not import ${internalPackage} from ${relativeFile}`);
      }
    }
  }
}

if (warnings.length > 0) console.warn(warnings.join('\n'));

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Package boundaries passed for ${Object.keys(workspaces).length} workspaces.`);
}

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(entryPath)));
    else if (/\.(?:ts|tsx)$/u.test(entry.name)) files.push(entryPath);
  }
  return files;
}

function importSpecifiers(source) {
  const results = [];
  const pattern = /(?:from\s+|import\s*\(|require\s*\()\s*["']([^"']+)["']/gu;
  for (const match of source.matchAll(pattern)) results.push(match[1]);
  return results;
}

function crossesWorkspace(relativeFile, specifier) {
  const sourceSegments = relativeFile.split('/');
  const sourceWorkspace = sourceSegments.slice(0, 2).join('/');
  const resolved = path
    .normalize(path.join(path.dirname(relativeFile), specifier))
    .replaceAll('\\', '/');
  return !resolved.startsWith(`${sourceWorkspace}/`);
}
