import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const enabled = process.platform === 'win32';
const toolRoot = path.resolve('tools', 'windows-autostart');
const launcherPath = path.join(toolRoot, 'Start-AccManual.ps1');
const installPath = path.join(toolRoot, 'Install-AccManualAutostart.ps1');
const removePath = path.join(toolRoot, 'Remove-AccManualAutostart.ps1');
const statusPath = path.join(toolRoot, 'Get-AccManualAutostart.ps1');

async function runPowerShell(script: string, arguments_: readonly string[]) {
  return execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...arguments_],
    {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    },
  );
}

describe.runIf(enabled)('Windows manual backend autostart', () => {
  it('parses every script under Windows PowerShell 5.1', async () => {
    const scripts = [
      launcherPath,
      installPath,
      removePath,
      statusPath,
      ...[
        'Show-AccControl.ps1',
        'Install-AccControlShortcut.ps1',
        'Inspect-AccOrphan.ps1',
        'Deployment.Common.ps1',
        'Maintenance.Common.ps1',
        'Invoke-AccMaintenance.ps1',
        'New-AccDeployment.ps1',
        'Test-AccDeployment.ps1',
        'Measure-AccIdle.ps1',
      ].map((name) => path.join(toolRoot, name)),
      path.resolve('tests/fixtures/windows-tcp-owner.ps1'),
    ];
    const paths = scripts.map((script) => `'${script.replaceAll("'", "''")}'`).join(',');
    const command = `$count=0;foreach($script in @(${paths})){$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseFile($script,[ref]$tokens,[ref]$errors);if($errors.Count){throw 'PowerShell parser refused a deployment script'};$count++};$count`;
    const result = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );
    expect(Number(result.stdout.trim())).toBe(scripts.length);
  });

  it('launches only the built manual backend with reviewed environment and duplicate mutex', async () => {
    const source = await readFile(launcherPath, 'utf8');
    const command = `$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${launcherPath.replaceAll("'", "''")}',[ref]$tokens,[ref]$errors);$assignment=$ast.FindAll({param($node)$node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$arguments'},$true)|Select-Object -First 1;if($null -eq $assignment){exit 1};$elements=@($assignment.Right.Expression.SubExpression.Statements[0].PipelineElements[0].Expression.Elements|ForEach-Object{$_.Extent.Text});$elements|ConvertTo-Json -Compress`;
    const parsedArguments = JSON.parse(
      (
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', command],
          {
            encoding: 'utf8',
            timeout: 10_000,
            windowsHide: true,
            maxBuffer: 64 * 1024,
          },
        )
      ).stdout.trim(),
    ) as unknown;

    expect(parsedArguments).toEqual(['$ServerEntrypoint', "'--manual'"]);
    expect(source).toContain('[Acc.Windows.LifecycleHost]::Run(');
    expect(source).toContain('$NodeExecutable, $arguments, $RepositoryPath, $block');
    expect(source).not.toContain('[Diagnostics.ProcessStartInfo]');
    expect(source).toContain("$LockName = 'Local\\AgentControlCenter.ManualBackend'");
    expect(source).toContain("'ACC_HOST' = '127.0.0.1'");
    expect(source).toContain("'NODE_ENV' = 'production'");
    expect(source).toContain(String.raw`$env:SystemRoot\System32;$env:SystemRoot`);
    expect(source).not.toContain('WindowsPowerShell\\v1.0');
    expect(source).not.toContain("'ACC_OMNIROUTE_MANAGEMENT_TOKEN'");
    expect(source).not.toMatch(/start:unattended|runUnattendedSupervisor|ACCWorker/u);
  });

  it('defines owner-only S4U boot startup, bounded restart, and no parallel task instances', async () => {
    const source = await readFile(installPath, 'utf8');

    expect(source).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(source).toContain('-LogonType S4U -RunLevel Limited');
    expect(source).toContain('-MultipleInstances IgnoreNew');
    expect(source).toContain('-RestartCount 3');
    expect(source).toContain('-RestartInterval (New-TimeSpan -Minutes 1)');
    expect(source).not.toMatch(/SYSTEM|ServiceAccount|AtStartup.*ACCWorker/u);
  });

  it('refuses legacy unpinned installer input without registering a task', async () => {
    await expect(
      runPowerShell(installPath, ['-Mode', 'Plan', '-OwnerPasswordFile', 'fixture']),
    ).rejects.toMatchObject({ code: 1 });
    const taskName = `ACC missing fixture ${String(process.pid)}`;
    expect(
      JSON.parse((await runPowerShell(statusPath, ['-TaskName', taskName])).stdout),
    ).toMatchObject({ Installed: false });
    const result = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$first=& '${removePath}' -TaskName '${taskName}'|ConvertFrom-Json;$second=& '${removePath}' -TaskName '${taskName}'|ConvertFrom-Json;@{First=$first;Second=$second}|ConvertTo-Json -Compress`,
      ],
      { timeout: 30000, windowsHide: true, maxBuffer: 64 * 1024 },
    );
    const removed = JSON.parse(result.stdout) as { First: unknown; Second: unknown };
    expect(removed.First).toMatchObject({ Removed: false, Reason: 'not_found' });
    expect(removed.Second).toEqual(removed.First);
  }, 30000);

  it('returns a bounded non-secret duplicate diagnostic', async () => {
    const source = await readFile(launcherPath, 'utf8');
    const secret = 'seeded-owner-password-value';

    expect(source).not.toContain(secret);
    expect(source).toContain('Another ACC manual backend launcher is already running.');
    expect(source).not.toMatch(/Get-Content|type\s+\$OwnerPasswordFile/u);
  });

  it('rejects missing required launcher paths without starting ACC', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'acc-autostart-missing-'));
    try {
      await expect(
        runPowerShell(launcherPath, [
          '-Mode',
          'Preflight',
          '-OwnerPasswordFile',
          path.join(root, 'missing-password.txt'),
          '-ManualProjectPath',
          root,
          '-PublicOrigin',
          'https://acc-test.tail000000.ts.net',
          '-DataDirectory',
          root,
          '-StartupWaitSeconds',
          '0',
        ]),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces the launcher mutex before path validation', async () => {
    const holder = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$created=$false;$mutex=[Threading.Mutex]::new($true,'Local\\AgentControlCenter.ManualBackend',[ref]$created);if(-not $created){exit 2};'ready';[Console]::Out.Flush();Start-Sleep -Seconds 15",
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('Mutex holder did not start.'));
        }, 5_000);
        holder.once('error', (error) => {
          reject(error);
        });
        holder.stdout.once('data', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
      try {
        await runPowerShell(launcherPath, [
          '-Mode',
          'Preflight',
          '-OwnerPasswordFile',
          String.raw`C:\missing-password.txt`,
          '-ManualProjectPath',
          String.raw`C:\missing-project`,
          '-PublicOrigin',
          'https://acc-test.tail000000.ts.net',
          '-DataDirectory',
          path.resolve('.tmp'),
          '-StartupWaitSeconds',
          '0',
        ]);
        throw new Error('The second launcher unexpectedly acquired the mutex.');
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(Error);
        const failure = error as Error & { code?: number; stderr?: string };
        expect(failure.code).toBe(1);
        // PowerShell wraps diagnostics according to the rendered script-path width.
        expect(failure.stderr?.replace(/\s+/gu, ' ')).toContain(
          'Another ACC manual backend launcher is',
        );
        expect(failure.stderr).toContain('already running.');
      }
    } finally {
      holder.kill();
    }
  });

  it('removes only a task carrying the expected owner marker', async () => {
    const source = await readFile(removePath, 'utf8');

    expect(source).toContain('$task.Description -ne $ExpectedDescription');
    expect(source).toContain('will not be removed');
    expect(source).toContain('Disable-ScheduledTask');
    expect(source).toContain("Reason = 'restart_required'");
    expect(source).toContain('Unregister-ScheduledTask');
    expect(source).not.toMatch(/Stop-ScheduledTask|Stop-Process|taskkill|Get-Process/u);
  });

  it('does not expose ACCWorker or unattended execution through any autostart script', async () => {
    for (const script of [launcherPath, installPath, removePath, statusPath]) {
      const source = await readFile(script, 'utf8');
      expect(source).not.toMatch(/ACCWorker|start:unattended|runUnattendedSupervisor/u);
    }
  });
});
