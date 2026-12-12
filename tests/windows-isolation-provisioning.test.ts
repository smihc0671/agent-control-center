import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const enabled = process.platform === 'win32';

describe.runIf(enabled)('Windows isolation provisioning safety', () => {
  it('loads System.Security and gates provisioning side effects on a CurrentUser DPAPI round trip', async () => {
    const script = await readFile(
      path.resolve('tools', 'windows-isolation', 'Provision-AccWorkerIsolation.ps1'),
      'utf8',
    );
    const preflightStart = script.indexOf('function Assert-CurrentUserDpapi');
    const planGate = script.indexOf("if ($Mode -eq 'Plan')");
    const administratorGate = script.indexOf('Assert-Administrator', planGate);
    const preflightCall = script.indexOf('Assert-CurrentUserDpapi', administratorGate);
    const backupCreation = script.indexOf(
      'New-Item -ItemType Directory -Path $directory',
      preflightCall,
    );
    const recoveryWrite = script.indexOf(
      'Write-AtomicJson $RecoveryPath $state -CreateNew',
      preflightCall,
    );
    const credentialGeneration = script.indexOf(
      '$passwordBytes = [byte[]]::new(48)',
      preflightCall,
    );
    const accountCreation = script.indexOf('$account = New-LocalUser', preflightCall);
    const aclWrite = script.indexOf('Set-Acl -LiteralPath $RepositoryPath', preflightCall);

    expect(preflightStart).toBeGreaterThan(-1);
    expect(script.slice(preflightStart, administratorGate)).toContain(
      'Add-Type -AssemblyName System.Security -ErrorAction Stop',
    );
    expect(script.slice(preflightStart, administratorGate)).toContain(
      '[Security.Cryptography.ProtectedData]::Protect(',
    );
    expect(script.slice(preflightStart, administratorGate)).toContain(
      '[Security.Cryptography.ProtectedData]::Unprotect(',
    );
    expect(script.slice(preflightStart, administratorGate)).toContain(
      '[Security.Cryptography.DataProtectionScope]::CurrentUser',
    );
    for (const sideEffect of [
      backupCreation,
      recoveryWrite,
      credentialGeneration,
      accountCreation,
      aclWrite,
    ]) {
      expect(sideEffect).toBeGreaterThan(preflightCall);
    }
  });

  it('validates the local account name before loading native code or any provisioning side effect', async () => {
    const scriptPath = path.resolve(
      'tools',
      'windows-isolation',
      'Provision-AccWorkerIsolation.ps1',
    );
    const script = await readFile(scriptPath, 'utf8');
    const validationCall = script.indexOf('Assert-ValidLocalAccountName $AccountName');
    const nativeLoad = script.indexOf('Add-Type -TypeDefinition $nativeSource');
    const recoveryWrite = script.indexOf('Write-AtomicJson $RecoveryPath $state -CreateNew');
    const credentialGeneration = script.indexOf('$passwordBytes = [byte[]]::new(48)');
    const accountCreation = script.indexOf('$account = New-LocalUser');
    const aclWrite = script.indexOf('Set-Acl -LiteralPath $RepositoryPath');
    const testRoot = path.resolve(
      '.tmp',
      `windows-isolation-invalid-account-${randomUUID().replaceAll('-', '')}`,
    );

    expect(validationCall).toBeGreaterThan(-1);
    for (const laterOperation of [
      nativeLoad,
      recoveryWrite,
      credentialGeneration,
      accountCreation,
      aclWrite,
    ]) {
      expect(laterOperation).toBeGreaterThan(validationCall);
    }

    const error = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Mode',
        'Test',
        '-TestRoot',
        testRoot,
        '-TestAccountName',
        'A'.repeat(21),
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as { stderr?: string },
    );
    expect(error).toBeDefined();
    expect(error?.stderr).toContain('Local account name must contain 1-20 ASCII');
    await expect(lstat(testRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses a verified LocalPrincipal for local Users group membership', async () => {
    const script = await readFile(
      path.resolve('tools', 'windows-isolation', 'Provision-AccWorkerIsolation.ps1'),
      'utf8',
    );
    const principalLookup = script.indexOf(
      '$workerPrincipal = Get-LocalUser -SID $workerSid -ErrorAction Stop',
    );
    const principalValidation = script.indexOf(
      "throw 'The worker LocalPrincipal does not match the newly created account SID and name.'",
      principalLookup,
    );
    const groupAddition = script.indexOf(
      "Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $workerPrincipal",
      principalValidation,
    );

    expect(principalLookup).toBeGreaterThan(-1);
    expect(principalValidation).toBeGreaterThan(principalLookup);
    expect(groupAddition).toBeGreaterThan(principalValidation);
    expect(script).not.toContain("Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $workerSid");
  });

  it('decrypts a compatible CurrentUser DPAPI credential in the unelevated owner process', async () => {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'acc-dpapi-owner-'));
    const credentialPath = path.join(fixtureRoot, 'worker-credential.dpapi');
    let decrypted: Buffer | undefined;

    try {
      const { stdout, stderr } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            "$ErrorActionPreference = 'Stop'",
            'Add-Type -AssemblyName System.Security -ErrorAction Stop',
            '$randomBytes = [byte[]]::new(48)',
            '$random = [Security.Cryptography.RandomNumberGenerator]::Create()',
            '$passwordText = $null',
            '$plaintext = $null',
            "$entropy = [Text.Encoding]::UTF8.GetBytes('AgentControlCenter:R4:WorkerCredential:v1')",
            '$protected = $null',
            'try {',
            '  $random.GetBytes($randomBytes)',
            '  $passwordText = [Convert]::ToBase64String($randomBytes)',
            '  $plaintext = [Text.Encoding]::Unicode.GetBytes($passwordText)',
            '  $protected = [Security.Cryptography.ProtectedData]::Protect($plaintext, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
            `  [IO.File]::WriteAllBytes('${credentialPath.replaceAll("'", "''")}', $protected)`,
            '  $sha = [Security.Cryptography.SHA256]::Create()',
            '  try { [Convert]::ToBase64String($sha.ComputeHash($plaintext)) } finally { $sha.Dispose() }',
            '} finally {',
            '  $random.Dispose()',
            '  if ($null -ne $protected) { [Array]::Clear($protected, 0, $protected.Length) }',
            '  if ($null -ne $plaintext) { [Array]::Clear($plaintext, 0, $plaintext.Length) }',
            '  [Array]::Clear($randomBytes, 0, $randomBytes.Length)',
            '  [Array]::Clear($entropy, 0, $entropy.Length)',
            '  $passwordText = $null',
            '}',
          ].join('; '),
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
          maxBuffer: 64 * 1024,
        },
      );

      expect(stderr).toBe('');
      const expectedHash = stdout.trim();
      expect(expectedHash).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
      const { unprotectWorkerPassword } =
        await import('../packages/platform-windows/src/win32-credential-native.js');
      decrypted = unprotectWorkerPassword(await readFile(credentialPath));
      const plaintext = decrypted.subarray(0, -2);
      expect(createHash('sha256').update(plaintext).digest('base64')).toBe(expectedHash);
    } finally {
      decrypted?.fill(0);
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 40_000);

  it('plans a clean first install without creating the missing backup directories', async () => {
    const script = path.resolve('tools', 'windows-isolation', 'Provision-AccWorkerIsolation.ps1');
    const fixtureRoot = await mkdtemp(path.resolve('.tmp', 'windows-isolation-plan-'));
    const repository = path.join(fixtureRoot, 'repository');
    const repositoryTemp = path.join(repository, '.tmp');
    const sourceRoot = path.join(fixtureRoot, 'sources');
    // A new owner-private profile child avoids assumptions about image-owned
    // AppData directories without changing an existing profile directory's ACL.
    const profileFixture = await mkdtemp(path.join(os.homedir(), 'ACC-Plan-Fixture-'));
    const backupParent = path.join(
      profileFixture,
      `ACC-Plan-Test-${randomUUID().replaceAll('-', '')}`,
    );
    const backupRoot = path.join(backupParent, 'R4IsolationAclBackup');

    try {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$a=[Security.AccessControl.DirectorySecurity]::new();$a.SetOwner([Security.Principal.SecurityIdentifier]::new($sid));$a.SetAccessRuleProtection($true,$false);foreach($s in @($sid,'S-1-5-18','S-1-5-32-544')){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))};Set-Acl -LiteralPath '${profileFixture.replaceAll("'", "''")}' -AclObject $a`,
        ],
        { timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 },
      );
      await mkdir(repositoryTemp, { recursive: true });
      await mkdir(sourceRoot);
      const sources = [
        'opencode.exe',
        'node.exe',
        'probe.mjs',
        'process-probe.cs',
        'controller-target.mjs',
      ].map((name) => path.join(sourceRoot, name)) as [string, string, string, string, string];
      await Promise.all(sources.map((source) => writeFile(source, 'disposable plan fixture')));

      const result = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-Mode',
          'Plan',
          '-RepositoryPath',
          repository,
          '-SandboxRoot',
          path.join(fixtureRoot, 'sandbox'),
          '-OwnerProfilePath',
          os.homedir(),
          '-OpenCodeSourcePath',
          sources[0],
          '-NodeSourcePath',
          sources[1],
          '-ProbeSourcePath',
          sources[2],
          '-ProcessProbeSourcePath',
          sources[3],
          '-ControllerTargetSourcePath',
          sources[4],
          '-BackupRoot',
          backupRoot,
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
          maxBuffer: 64 * 1024,
        },
      ).then(
        ({ stdout, stderr }) => ({ stdout, stderr, failed: false }),
        (reason: unknown) => {
          const error = reason as { stdout?: string; stderr?: string };
          return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true };
        },
      );

      if (result.failed) {
        expect(result.stderr).toMatch(
          /Local account already exists without this operation's recovery journal: ACCWorker|Backup existing parent ACL grants access outside owner, Administrators, and SYSTEM/u,
        );
      } else {
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('R4 LIVE-1-ISO provisioning plan (no changes made)');
        expect(result.stdout).toContain(backupParent);
        expect(result.stdout).toContain(backupRoot);
      }
      await expect(lstat(backupParent)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(profileFixture, { recursive: true, force: true });
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 40_000);

  it('closes validation enumeration handles before verified sandbox cleanup', async () => {
    const script = path.resolve('tools', 'windows-isolation', 'Provision-AccWorkerIsolation.ps1');
    const testRoot = path.resolve(
      '.tmp',
      `windows-isolation-provisioning-${randomUUID().replaceAll('-', '')}`,
    );
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-Mode',
        'Test',
        '-TestRoot',
        testRoot,
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );

    expect(stderr).toBe('');
    expect(stdout).toContain(
      'PASS: conflicting existing account is refused without adoption or account action',
    );
    expect(stdout).toContain(
      'PASS: interrupted account creation recovers the exact SID and completes verified SID-bound rollback',
    );
    expect(stdout).toContain(
      'PASS: PID 0, PID 4, and OS-verified protected system processes are handled without weakening ordinary-process checks',
    );
    expect(stdout).toContain(
      'PASS: ordinary processes without creation identities and inaccessible ordinary processes stop rollback',
    );
    expect(stdout).toContain(
      'PASS: nonzero GetOwnerSid results reconcile verified exits but refuse inaccessible live processes and PID reuse',
    );
    expect(stdout).toContain(
      'PASS: owner-query failures report PID, name, creation identity, outcome, and reconciliation result',
    );
    expect(stdout).toContain(
      'PASS: process exit between enumeration and ownership query preserves prior checks and requires an independent final snapshot',
    );
    expect(stdout).toContain(
      'PASS: typed CIM NotFound status and native error trigger verified-exit reconciliation without generic HResult matching',
    );
    expect(stdout).toContain(
      'INFO: Windows PowerShell 5.1 CIM NotFound properties: type=Microsoft.Management.Infrastructure.CimException, statusCode=6, nativeErrorCode=NotFound (6), hresult=-2146233088',
    );
    expect(stdout).toContain(
      'PASS: repeated late verified exits preserve prior checks and continuously unstable identities stop at bounded reconciliation limits',
    );
    expect(stdout).toContain(
      'PASS: worker-process reconciliation emits bounded snapshot, identity, exit, and elapsed-time diagnostics',
    );
    expect(stdout).toContain(
      'PASS: a worker process appearing after the baseline snapshot stops rollback',
    );
    expect(stdout).toContain(
      'PASS: PID reuse between snapshots is a new identity requiring full owner validation',
    );
    expect(stdout).toContain('PASS: PID reuse stops process reconciliation');
    expect(stdout).toContain('PASS: unverifiable process ownership stops rollback');
    expect(stdout).toContain('PASS: a still-running worker process stops rollback');
    expect(stdout).toContain(
      'PASS: account removal continues after typed CIM NotFound exits recur before an independent stable snapshot',
    );
    expect(stdout).toContain(
      'PASS: interrupted sandbox, directory, and partial-file recovery deletes only verified journaled artifacts',
    );
    expect(stdout).toContain(
      'PASS: version-5 staging journals source and target provenance and refuses changed sources or stale targets',
    );
    expect(stdout).toContain(
      'PASS: version-4 recovery journals remain readable while incomplete version-5 provisioning journals fail closed',
    );
    expect(stdout).toContain(
      'PASS: version-5 manifest and helper protocol versions reject incompatible values',
    );
    expect(stdout).toContain(
      'PASS: disposable ACL recovery, interruption, content refusal, complete cleanup, junction-target survival, and unrelated-file survival',
    );
    await expect(lstat(testRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 40_000);
});
