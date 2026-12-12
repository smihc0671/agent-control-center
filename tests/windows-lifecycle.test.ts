import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';
import { connectLocalLifecycle } from '../apps/server/src/manual/local-lifecycle.js';

const exec = promisify(execFile);
const shell = path.join(
  process.env['SystemRoot'] ?? 'C:\\Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);
const root = path.resolve('tools/windows-autostart');
const ps = (value: string) => `'${value.replaceAll("'", "''")}'`;
async function command(text: string) {
  return exec(shell, ['-NoProfile', '-NonInteractive', '-Command', text], {
    timeout: 15_000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
}
async function request(port: number, operation = 'status') {
  const result = await command(
    `Add-Type -Path @(${ps(path.join(root, 'AccProcessNative.cs'))},${ps(path.join(root, 'AccLifecycleHost.cs'))});[Acc.Windows.LifecycleHost]::Request(${String(port)},${ps(operation)})`,
  );
  return result.stdout.trim();
}
async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No fixture port');
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  return address.port;
}
async function until<T>(
  operation: () => Promise<T>,
  accept: (result: T) => boolean,
  timeout = 25_000,
) {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      last = result;
      if (accept(result)) return result;
    } catch (error) {
      last = error;
    }
    await delay(150);
  }
  throw new Error(`Fixture deadline exceeded: ${String(last)}`);
}
function exit(child: ChildProcess) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number | null>((resolve) => child.once('exit', resolve));
}
function launch(arguments_: string[]) {
  const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-File', ...arguments_], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString();
  });
  child.stderr.on('data', (data: Buffer) => {
    output += data.toString();
  });
  return { child, output: () => output };
}

describe.runIf(process.platform === 'win32')('owner-local Windows lifecycle', () => {
  it('proves exact listener ownership and rejects bound-only sockets and a foreign listener', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/tcp-owner-'));
    const foreign = createServer();
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    const foreignAddress = foreign.address();
    if (foreignAddress === null || typeof foreignAddress === 'string')
      throw new Error('Fixture port unavailable');
    try {
      for (const mode of ['bound', 'listener']) {
        const port = await availablePort();
        const record = path.join(directory, `${mode}.txt`);
        const script = path.resolve('tests/fixtures/windows-tcp-owner.ps1');
        const result = await command(
          `Add-Type -Path ${ps(path.join(root, 'AccProcessNative.cs'))};$envBlock='SystemRoot='+$env:SystemRoot+[char]0+[char]0;$owned=[Acc.Windows.OwnedBackend]::Launch(${ps(shell)},@('-NoProfile','-NonInteractive','-File',${ps(script)},'-Port','${String(port)}','-Record',${ps(record)},'-Mode','${mode}'),${ps(directory)},$envBlock);try{$deadline=[DateTime]::UtcNow.AddSeconds(10);while(-not(Test-Path -LiteralPath ${ps(record)})){if([DateTime]::UtcNow -gt $deadline){throw 'fixture_start_timeout'};Start-Sleep -Milliseconds 50};@{Own=$owned.OwnsListener(${String(port)});Foreign=$owned.OwnsListener(${String(foreignAddress.port)})}|ConvertTo-Json -Compress}finally{$owned.Terminate();if(-not $owned.WaitTree(5000)){throw 'fixture_cleanup_unproven'};$owned.Dispose()}`,
        );
        expect(JSON.parse(result.stdout)).toEqual({ Own: mode === 'listener', Foreign: false });
        expect(foreign.listening).toBe(true);
      }
    } finally {
      await new Promise<void>((resolve) =>
        foreign.close(() => {
          resolve();
        }),
      );
      await rm(directory, { recursive: true, force: true });
    }
  }, 60000);
  it('rejects stale/unbound generation controls without stopping the current bound tree', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/bound-lifecycle-'));
    const port = await availablePort();
    const binding = 'd'.repeat(64);
    const host = launch([
      path.resolve('tests/fixtures/windows-lifecycle-host.ps1'),
      '-Node',
      process.execPath,
      '-Fixture',
      path.resolve('tests/fixtures/windows-lifecycle-backend.mjs'),
      '-Record',
      path.join(directory, 'identity.json'),
      '-Port',
      String(port),
      '-Binding',
      binding,
    ]);
    const bound = (digest: string, operation = 'status') =>
      command(
        `Add-Type -Path @(${ps(path.join(root, 'AccProcessNative.cs'))},${ps(path.join(root, 'AccLifecycleHost.cs'))});[Acc.Windows.LifecycleHost]::RequestBound(${String(port)},${ps(operation)},${ps(digest)})`,
      );
    try {
      await until(
        async () => (await bound(binding)).stdout.trim(),
        (state) => state === 'Running local-ready',
      );
      await expect(bound('e'.repeat(64), 'stop')).rejects.toThrow();
      await expect(request(port, 'stop')).rejects.toThrow();
      expect(host.child.exitCode).toBeNull();
      expect((await bound(binding, 'stop')).stdout.trim()).toBe('Stopping requested');
      expect(await exit(host.child)).toBe(0);
    } finally {
      if (host.child.exitCode === null) {
        host.child.kill();
        await exit(host.child);
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 60000);
  it('refuses stale orphan identity in an isolated listener without terminating it', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No fixture port');
    try {
      const result = await exec(
        shell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          path.join(root, 'Inspect-AccOrphan.ps1'),
          '-Port',
          String(address.port),
          '-ExpectedCreationFileTime',
          '0',
          '-LauncherEvidenceFile',
          path.resolve('.tmp/missing-evidence.json'),
          '-DatabaseFile',
          path.resolve('.tmp/missing-orphan.sqlite'),
        ],
        { timeout: 15_000, windowsHide: true },
      ).catch((error: unknown) => error as { stdout: string });
      expect(JSON.parse(result.stdout)).toMatchObject({ CanTerminate: false });
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
  it('rejects wrong backend capabilities and an endpoint without the exact owner-only pipe ACL', async () => {
    const token = 'a'.repeat(64);
    const name = `acc-backend-${'b'.repeat(48)}`;
    let peer: Socket | undefined;
    const server = createServer((socket) => {
      peer = socket;
    });
    await new Promise<void>((resolve) => server.listen(`\\\\.\\pipe\\${name}`, resolve));
    let stopCalled = false;
    const close = await connectLocalLifecycle(
      { ACC_LIFECYCLE_PIPE: name, ACC_LIFECYCLE_TOKEN: token },
      () => {
        stopCalled = true;
      },
    );
    try {
      const socket = await until(
        () => Promise.resolve(peer),
        (value) => value !== undefined,
      );
      if (socket === undefined) throw new Error('No backend fixture connection');
      const disconnected = new Promise<void>((resolve) =>
        socket.once('close', () => {
          resolve();
        }),
      );
      socket.write(`${'c'.repeat(64)} stop\n`);
      await disconnected;
      expect(stopCalled).toBe(false);
    } finally {
      await close?.();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }

    const port = await availablePort();
    const result = await command(
      `Add-Type -Path @(${ps(path.join(root, 'AccProcessNative.cs'))},${ps(path.join(root, 'AccLifecycleHost.cs'))});[Acc.Windows.LifecycleHost]::PipeName(${String(port)})`,
    );
    const spoof = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('Running local-ready\n');
    });
    await new Promise<void>((resolve) =>
      spoof.listen(`\\\\.\\pipe\\${result.stdout.trim()}`, resolve),
    );
    try {
      await expect(request(port)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) =>
        spoof.close(() => {
          resolve();
        }),
      );
    }
  });

  it.each(['graceful', 'ignore', 'host-crash', 'backend-crash'])(
    'owns the exact tree and preserves an unrelated process: %s',
    async (behavior) => {
      const directory = await mkdtemp(path.resolve('.tmp/lifecycle-'));
      const port = await availablePort();
      const record = path.join(directory, 'identity.json');
      const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const args = [
        path.resolve('tests/fixtures/windows-lifecycle-host.ps1'),
        '-Node',
        process.execPath,
        '-Fixture',
        path.resolve('tests/fixtures/windows-lifecycle-backend.mjs'),
        '-Record',
        record,
        '-Port',
        String(port),
        '-Behavior',
        behavior,
      ];
      const host = launch(args);
      try {
        const identity = await until(
          async () => JSON.parse(await readFile(record, 'utf8')) as { pid: number; child: number },
          () => true,
        );
        expect(
          await until(
            () => request(port),
            (state) => state.startsWith('Running'),
          ),
        ).toBe('Running local-ready');
        // The transient client has exited; the host and backend must remain healthy.
        expect(await request(port)).toBe('Running local-ready');
        const duplicate = launch(args);
        expect(await exit(duplicate.child)).toBe(1);
        if (behavior === 'graceful') {
          const changedPort = [...args];
          changedPort[changedPort.indexOf('-Port') + 1] = String(await availablePort());
          const duplicateData = launch(changedPort);
          expect(await exit(duplicateData.child)).toBe(1);
        }
        expect(await request(port)).toBe('Running local-ready');
        if (behavior === 'host-crash') host.child.kill();
        else if (behavior === 'backend-crash') {
          // Open an exact fixture process handle before killing it; never production discovery.
          await command(
            `$p=[Diagnostics.Process]::GetProcessById(${String(identity.pid)});$h=$p.Handle;try{$p.Kill();$p.WaitForExit(5000)|Out-Null}finally{$p.Dispose()}`,
          );
        } else expect(await request(port, 'stop')).toBe('Stopping requested');
        await until(
          () => Promise.resolve(host.child.exitCode ?? -1),
          (code) => code !== -1 || host.child.signalCode !== null,
        );
        await until(
          async () => {
            const result = await command(
              `@(Get-Process -Id ${String(identity.pid)},${String(identity.child)} -ErrorAction SilentlyContinue).Count`,
            );
            return result.stdout.trim();
          },
          (count) => count === '0',
        );
        expect(unrelated.exitCode).toBeNull();
        if (behavior === 'ignore') expect(host.output()).toContain('stop_escalated');
        if (behavior === 'graceful') expect(host.output()).toContain('backend_stopped');
      } catch (error) {
        throw new Error(`${String(error)}; host: ${host.output()}`, { cause: error });
      } finally {
        if (host.child.exitCode === null) host.child.kill();
        unrelated.kill();
        await exit(unrelated);
        await rm(directory, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('rejects malformed lifecycle configuration and removes capabilities from the environment', async () => {
    const environment = { ACC_LIFECYCLE_PIPE: 'invalid', ACC_LIFECYCLE_TOKEN: 'secret' };
    await expect(connectLocalLifecycle(environment, () => undefined)).rejects.toThrow(
      'Invalid local lifecycle capability',
    );
    expect(environment).toEqual({});
  });

  it('starts and cleanly stops the real manual composition against disposable data without an agent', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/manual-lifecycle-'));
    const data = path.join(directory, 'data');
    const logs = path.join(data, 'logs', 'autostart');
    const project = path.join(directory, 'project');
    const password = path.join(directory, 'fixture-password.txt');
    await mkdir(logs, { recursive: true });
    await mkdir(project);
    await writeFile(password, 'isolated-fixture-password-1234');
    // Elevated hosted accounts can create files owned by Administrators. Set
    // the required owner only on these freshly created disposable fixture paths.
    await command(
      `$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;foreach($p in @(${[directory, data, path.dirname(logs), logs, project, password].map(ps).join(',')})){$a=Get-Acl -LiteralPath $p;$a.SetOwner([Security.Principal.SecurityIdentifier]::new($sid));Set-Acl -LiteralPath $p -AclObject $a}`,
    );
    const port = await availablePort();
    const started = Date.now();
    // The standalone isolated launcher uses this explicit installation, which
    // need not be the setup-node/toolcache executable running Vitest.
    const launcherNode = path.join(
      process.env['ProgramFiles'] ?? 'C:\\Program Files',
      'nodejs/node.exe',
    );
    const launcherArguments = [
      path.join(root, 'Start-AccManual.ps1'),
      '-IsolatedTest',
      '-OwnerPasswordFile',
      password,
      '-ManualProjectPath',
      project,
      '-PublicOrigin',
      'https://acc-fixture.test.ts.net',
      '-OpenCodeExecutable',
      launcherNode,
      '-DataDirectory',
      data,
      '-Port',
      String(port),
    ];
    const host = launch(launcherArguments);
    try {
      expect(
        await until(
          () => request(port),
          (state) => state.startsWith('Running'),
          45_000,
        ),
      ).toBe('Running local-ready');
      const duration = Date.now() - started;
      if (process.env['ACC_LIFECYCLE_MEASURE'] === '1') {
        const sample = await exec(
          shell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-File',
            path.join(root, 'Measure-AccIdle.ps1'),
            '-Port',
            String(port),
            '-Seconds',
            '60',
            '-WarmupSeconds',
            '5',
          ],
          { timeout: 80_000, windowsHide: true, maxBuffer: 64 * 1024 },
        );
        const metrics = JSON.parse(sample.stdout) as Record<string, unknown>;
        const native = `${ps(path.join(root, 'AccProcessNative.cs'))},${ps(path.join(root, 'AccLifecycleHost.cs'))}`;
        const hostMetrics = await command(
          `Add-Type -Path @(${native});$p=[Acc.Windows.ObservedProcess]::new(${String(host.child.pid)});try{@{WorkingSetMiB=$p.WorkingSetMiB;Handles=$p.Handles}|ConvertTo-Json -Compress}finally{$p.Dispose()}`,
        );
        await writeFile(
          path.resolve('.tmp/acc-lifecycle-measurement.json'),
          JSON.stringify({
            startupObservedMs: duration,
            backend: metrics,
            host: JSON.parse(hostMetrics.stdout) as unknown,
            persistentApplicationProcesses: 2,
          }),
        );
      }
      expect(await request(port, 'stop')).toBe('Stopping requested');
      expect(await exit(host.child)).toBe(0);
      const db = new DatabaseSync(path.join(data, 'database/control-center.sqlite'), {
        readOnly: true,
      });
      try {
        expect(db.prepare('SELECT dirty FROM execution_runtime_guard').get()).toMatchObject({
          dirty: 0,
        });
        expect(db.prepare('SELECT count(*) n FROM managed_sessions').get()).toMatchObject({ n: 0 });
        expect(db.prepare('SELECT count(*) n FROM work_leases').get()).toMatchObject({ n: 0 });
      } finally {
        db.close();
      }
      const restarted = launch(launcherArguments);
      try {
        expect(
          await until(
            () => request(port),
            (state) => state === 'Running local-ready',
          ),
        ).toBe('Running local-ready');
        expect(await request(port, 'stop')).toBe('Stopping requested');
        expect(await exit(restarted.child)).toBe(0);
      } finally {
        if (restarted.child.exitCode === null) {
          restarted.child.kill();
          await exit(restarted.child);
        }
      }
      console.info(
        `Isolated manual startup (includes PowerShell compilation/client probe): ${String(duration)} ms`,
      );
    } catch (error) {
      if (host.child.exitCode === null && host.child.signalCode === null) {
        host.child.kill();
        await exit(host.child);
      }
      const audit = await Promise.all(
        (await readdir(logs))
          .filter((name) => /^manual-backend-.*\.log$/u.test(name))
          .map((name) => readFile(path.join(logs, name), 'utf8')),
      );
      // OwnedBackend intentionally does not inherit stdout/stderr. Diagnose a
      // failed bootstrap with captured output, using only this same synthetic
      // fixture. Emit whitelisted error metadata, never messages or environment.
      const diagnostic = await exec(
        launcherNode,
        [
          '--input-type=module',
          '-e',
          `import { runManualControlCenter } from ${JSON.stringify(pathToFileURL(path.resolve('apps/server/dist/manual/run-manual-control-center.js')).href)};
const describe = (error, depth = 0) => error && depth < 4 ? {
  name: error.name, code: error.code, classification: error.classification,
  helper: error.helper, systemCode: error.systemCode, killed: error.killed,
  frames: typeof error.stack === 'string' ? error.stack.split('\\n').filter(line => line.trimStart().startsWith('at ')).slice(0, 10) : [],
  cause: describe(error.cause, depth + 1),
} : undefined;
runManualControlCenter().catch(error => {
  process.stderr.write(JSON.stringify(describe(error)) + '\\n');
  process.exitCode = 1;
});`,
        ],
        {
          env: {
            SystemRoot: process.env['SystemRoot'],
            WINDIR: process.env['WINDIR'],
            ComSpec: process.env['ComSpec'],
            PATH: `${path.dirname(launcherNode)};${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32`,
            NODE_ENV: 'production',
            ACC_HOST: '127.0.0.1',
            ACC_PORT: String(port),
            ACC_DATA_DIR: data,
            ACC_ISOLATED_TEST_ROOT: data,
            ACC_OWNER_PASSWORD_FILE: password,
            ACC_MANUAL_PROJECT_PATH: project,
            ACC_PUBLIC_ORIGIN: 'https://acc-fixture.test.ts.net',
            ACC_OPENCODE_EXECUTABLE: launcherNode,
            ACC_OPENCODE_MODEL: 'acc-strong',
            ACC_WEB_ROOT: path.resolve('apps/web/dist'),
            USERPROFILE: data,
            APPDATA: data,
            LOCALAPPDATA: data,
            TEMP: data,
            TMP: data,
          },
          timeout: 30_000,
          windowsHide: true,
          maxBuffer: 64 * 1024,
        },
      ).then(
        ({ stdout, stderr }) => stdout + stderr,
        (reason: unknown) => {
          const failure = reason as Error & {
            code?: number | string;
            killed?: boolean;
            signal?: string;
            stdout?: string;
            stderr?: string;
          };
          return JSON.stringify({
            message: failure.message,
            code: failure.code,
            killed: failure.killed,
            signal: failure.signal,
            stdout: failure.stdout,
            stderr: failure.stderr,
          });
        },
      );
      throw new Error(
        `${String(error)}; launcher: ${host.output()}; fixture audit: ${audit.join('\n')}; bootstrap diagnostic: ${diagnostic}`,
        { cause: error },
      );
    } finally {
      if (host.child.exitCode === null && host.child.signalCode === null) {
        host.child.kill();
        await exit(host.child);
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
