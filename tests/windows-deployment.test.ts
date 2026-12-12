import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, readFile, copyFile, rename } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { validateIsolatedManual } from '../apps/server/src/manual/manual-composition-support.js';
import { assertProductionLaunch } from '../apps/server/src/manual/production-launch-preflight.js';

const exec = promisify(execFile);
const shell = path.join(
  process.env['SystemRoot'] ?? 'C:\\Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);
const common = path.resolve('tools/windows-autostart/Deployment.Common.ps1');
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
async function ps(command: string) {
  return exec(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop';. ${quote(common)};${command}`,
    ],
    { timeout: 30000, windowsHide: true, maxBuffer: 64 * 1024 },
  );
}
async function fixture() {
  const root = await mkdtemp(path.resolve('.tmp/deployment-'));
  const release = path.join(root, 'release');
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  // Batch only fixture setup, retaining all real DACL/identity operations and assertions.
  // This avoids three separate PowerShell/compiler startups in each 5-second unit case.
  const setup = JSON.parse(
    (
      await ps(
        `$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$p=${quote(root)};$a=[Security.AccessControl.DirectorySecurity]::new();$a.SetAccessRuleProtection($true,$false);$a.SetOwner([Security.Principal.SecurityIdentifier]::new($sid));foreach($s in @($sid,'S-1-5-18','S-1-5-32-544')){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))};Set-Acl -LiteralPath $p -AclObject $a;foreach($p in @(${quote(release)},${quote(data)},${quote(project)})){[IO.Directory]::CreateDirectory($p)|Out-Null};@{ownerSid=$sid;dataIdentity=[Acc.Windows.CanonicalPath]::Identity(${quote(data)})}|ConvertTo-Json -Compress`,
      )
    ).stdout,
  ) as { ownerSid: string; dataIdentity: string };
  const sid = setup.ownerSid;
  const files: Record<string, { sha256: string }> = {};
  for (const name of [
    'runtime/node.exe',
    'source/apps/server/dist/index.js',
    'source/apps/web/dist/index.html',
    ...[
      'Start-AccManual.ps1',
      'Deployment.Common.ps1',
      'TaskIdentity.Common.ps1',
      'AccProcessNative.cs',
      'AccLifecycleHost.cs',
      'AccPathNative.cs',
      'Test-AccDeployment.ps1',
    ].map((n) => `source/tools/windows-autostart/${n}`),
  ]) {
    await mkdir(path.dirname(path.join(release, name)), { recursive: true });
    await writeFile(path.join(release, name), 'disposable inert fixture');
    files[name] = { sha256: hash('disposable inert fixture') };
  }
  const artifact = JSON.stringify({
    version: 1,
    commit: 'a'.repeat(40),
    activationApproved: false,
    files,
  });
  await writeFile(path.join(release, 'artifact-manifest.json'), artifact);
  const password = path.join(root, 'fixture-password.txt');
  await writeFile(password, 'fixture-password-not-a-real-secret');
  const file = path.join(root, 'deployment.json');
  const deployment = {
    version: 1,
    kind: 'isolated-test',
    ownerSid: sid,
    taskName: `ACC fixture ${String(process.pid)} ${String(Date.now())}`,
    trigger: 'OnDemand',
    artifactRoot: release,
    commit: 'a'.repeat(40),
    artifactSha256: hash(artifact),
    dataDirectory: data,
    dataIdentity: setup.dataIdentity,
    projectPath: project,
    projectName: 'Fixture',
    ownerPasswordFile: password,
    publicOrigin: 'https://fixture.test.ts.net',
    openCodeExecutable: path.join(release, 'runtime/node.exe'),
    openCodeSha256: hash('disposable inert fixture'),
    model: 'acc-strong',
    port: 43137,
  };
  const save = async () => {
    const text = JSON.stringify(deployment);
    await writeFile(file, text);
    return hash(text);
  };
  const digest = await save();
  return {
    root,
    data,
    release,
    file,
    deployment,
    digest,
    save,
    check: () =>
      ps(
        `$d=Get-AccDeployment ${quote(file)} '${digest}';Assert-AccProductionPreflight $d;'verified'`,
      ),
  };
}

describe.runIf(process.platform === 'win32')(
  'pinned Windows deployment fail-closed contract',
  { timeout: 30_000 },
  () => {
    it('rejects rename-capable untrusted production ancestors without inspecting or changing production ACLs', async () => {
      const fixturePath = path.resolve('.tmp/namespace-policy/child');
      const setup = String.raw`$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;function Get-Acl {[CmdletBinding()]param($LiteralPath);$a=[Security.AccessControl.DirectorySecurity]::new();$a.SetOwner([Security.Principal.SecurityIdentifier]::new($sid));if($LiteralPath -eq $script:badParent){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-11'),'Delete','Allow'))};return $a};`;
      await expect(
        ps(
          setup +
            `$script:badParent=${quote(path.dirname(fixturePath))};Assert-AccProductionNamespace ${quote(fixturePath)} $sid`,
        ),
      ).rejects.toMatchObject({ code: 1 });
      await expect(
        ps(setup + `$script:badParent='';Assert-AccProductionNamespace ${quote(fixturePath)} $sid`),
      ).resolves.toBeDefined();
      await expect(
        ps(
          setup +
            `$script:badParent=${quote(path.parse(fixturePath).root)};Assert-AccProductionNamespace ${quote(fixturePath)} $sid`,
        ),
      ).resolves.toBeDefined();
    }, 30000);
    it('refuses an ordinary replacement directory at the same data path', async () => {
      const f = await fixture();
      try {
        await rename(f.data, f.data + '-previous');
        await mkdir(f.data);
        await expect(f.check()).rejects.toThrow();
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    });
    it('creates fresh stopped-backup directories exclusively and refuses a repeat without changing the first backup', async () => {
      const f = await fixture();
      try {
        const evidence = path.join(f.root, 'evidence');
        await mkdir(evidence);
        await mkdir(path.join(f.data, 'database'));
        await writeFile(path.join(f.data, 'gate-sentinel'), 'locked');
        const source = path.join(f.data, 'database/control-center.sqlite');
        const db = new DatabaseSync(source);
        try {
          db.exec('CREATE TABLE fixture(n); INSERT INTO fixture VALUES(7)');
        } finally {
          db.close();
        }
        const before = await readFile(source);
        // This inert release fixture needs only Node for the backup helper, never an ACC backend.
        await copyFile(process.execPath, f.deployment.openCodeExecutable);
        await writeFile(f.file + '.hold', f.digest);
        const cmd = `& ${quote(path.resolve('tools/windows-autostart/Invoke-AccMaintenance.ps1'))} -Mode BackupStopped -DeploymentFile ${quote(f.file)} -DeploymentSha256 '${f.digest}' -EvidenceDirectory ${quote(evidence)} -Execute -Confirm:$false`;
        await expect(ps(cmd)).resolves.toBeDefined();
        const backup = path.join(evidence, 'data-backup/database/control-center.sqlite');
        const first = await readFile(backup);
        const restored = new DatabaseSync(backup, { readOnly: true });
        try {
          expect(restored.prepare('SELECT n FROM fixture').get()).toMatchObject({ n: 7 });
        } finally {
          restored.close();
        }
        expect(await readFile(path.join(evidence, 'data-backup/gate-sentinel'), 'utf8')).toBe(
          'locked',
        );
        const dirs = ['data-backup', 'data-backup/database', '.sqlite-recovery-copy'];
        await expect(
          ps(
            `foreach($p in @(${dirs.map((p) => quote(path.join(evidence, p))).join(',')})){Assert-AccAcl $p '${f.deployment.ownerSid}' -Private;if(-not (Get-Acl -LiteralPath $p).AreAccessRulesProtected){throw 'fixture_unprotected_backup'}}`,
          ),
        ).resolves.toBeDefined();
        await expect(ps(cmd)).rejects.toMatchObject({ code: 1 });
        expect(await readFile(source)).toEqual(before);
        expect(await readFile(backup)).toEqual(first);
        expect(await readFile(f.file + '.hold', 'utf8')).toBe(f.digest);
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 30000);
    it('restores a verified disposable database while preserving old bytes and forcing held next-start admission', async () => {
      const f = await fixture();
      try {
        const evidence = path.join(f.root, 'evidence');
        await mkdir(evidence);
        await mkdir(path.join(f.data, 'database'));
        const database = path.join(f.data, 'database/control-center.sqlite');
        const backup = path.join(evidence, 'approved.sqlite');
        for (const [file, value] of [
          [database, 1],
          [backup, 7],
        ] as const) {
          const db = new DatabaseSync(file);
          try {
            db.exec(`CREATE TABLE fixture(n); INSERT INTO fixture VALUES(${String(value)})`);
          } finally {
            db.close();
          }
        }
        const previous = await readFile(database);
        const expectedBackup = createHash('sha256')
          .update(await readFile(backup))
          .digest('hex');
        await copyFile(process.execPath, f.deployment.openCodeExecutable);
        const runtimeHash = createHash('sha256')
          .update(await readFile(process.execPath))
          .digest('hex');
        const manifestPath = path.join(f.release, 'artifact-manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
          files: Record<string, { sha256: string }>;
        };
        manifest.files['runtime/node.exe'] = { sha256: runtimeHash };
        const text = JSON.stringify(manifest);
        await writeFile(manifestPath, text);
        f.deployment.artifactSha256 = hash(text);
        f.deployment.openCodeSha256 = runtimeHash;
        const digest = await f.save();
        await writeFile(f.file + '.hold', digest);
        await writeFile(
          f.file + '.restart-required.json',
          JSON.stringify({
            deploymentSha256: digest,
            bootUtc: '2026-10-20T00:00:00Z',
            bootEventRecordId: 1,
            admissionReleased: true,
          }),
        );
        const cmd = `& ${quote(path.resolve('tools/windows-autostart/Invoke-AccMaintenance.ps1'))} -Mode RestoreDatabase -DeploymentFile ${quote(f.file)} -DeploymentSha256 '${digest}' -EvidenceDirectory ${quote(evidence)} -BackupFile ${quote(backup)} -BackupSha256 '${expectedBackup}' -Execute -Confirm:$false`;
        await expect(ps(cmd)).rejects.toThrow();
        expect(await readFile(database)).toEqual(previous);
        await expect(ps(cmd + ' -AcceptDiscardLaterDatabaseWrites')).resolves.toBeDefined();
        const restored = new DatabaseSync(database, { readOnly: true });
        try {
          expect(restored.prepare('SELECT n FROM fixture').get()).toMatchObject({ n: 7 });
        } finally {
          restored.close();
        }
        expect(await readFile(database + '.before-restore')).toEqual(previous);
        expect(JSON.parse(await readFile(f.file + '.restart-required.json', 'utf8'))).toMatchObject(
          { admissionReleased: false },
        );
        expect(await readFile(f.file + '.admission-hold', 'utf8')).toBe('');
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 30000);
    it('refuses standalone production startup before reading any credential or database', async () => {
      await expect(assertProductionLaunch({}, false)).rejects.toThrow('pinned owned deployment');
    });
    it('requires a bound cross-boot ticket; listener absence alone is not restart or ownership proof', async () => {
      const f = await fixture();
      try {
        const maintenance = quote(path.resolve('tools/windows-autostart/Maintenance.Common.ps1'));
        const setup = String.raw`. ${maintenance};$d=Get-AccDeployment ${quote(f.file)} '${f.digest}';$d.kind='production';[IO.File]::WriteAllText(${quote(f.file + '.hold')},'${f.digest}');function Assert-AccLegacyDisabled {};function Get-ScheduledTask {[CmdletBinding()]param($TaskName,$TaskPath);return $null};`;
        const check = `Assert-AccStopped $d ${quote(f.file)} '${f.digest}'`;
        await expect(ps(setup + check)).rejects.toThrow();
        const ticket = `@{deploymentSha256='${f.digest}';bootUtc='2026-10-20T00:00:00Z';bootEventRecordId=100}|ConvertTo-Json|ForEach-Object{[IO.File]::WriteAllText(${quote(f.file + '.restart-required.json')},$_)};`;
        for (const boot of [
          "@{bootUtc='2026-10-21T00:00:00Z';bootEventRecordId=100}",
          "@{bootUtc='2026-10-20T00:00:00Z';bootEventRecordId=101}",
        ])
          await expect(
            ps(setup + ticket + `function Get-AccBootIdentity {${boot}};` + check),
          ).rejects.toThrow();
        await expect(
          ps(
            setup +
              ticket +
              "function Get-AccBootIdentity {@{bootUtc='2026-10-21T00:00:00Z';bootEventRecordId=101}};" +
              check,
          ),
        ).resolves.toBeDefined();
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 30000);
    it('remediates only disposable fixture ACLs, retains the launch hold, and never unlocks durable state', async () => {
      const f = await fixture();
      try {
        const evidence = path.join(f.root, 'evidence');
        await mkdir(evidence);
        await writeFile(f.file + '.hold', f.digest);
        await writeFile(path.join(f.data, 'gate-sentinel'), 'locked');
        const mutate = `$a=[IO.Directory]::GetAccessControl(${quote(f.data)},[Security.AccessControl.AccessControlSections]::Access);$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-11'),'Modify','Allow'));[IO.Directory]::SetAccessControl(${quote(f.data)},$a);`;
        await ps(mutate);
        await expect(f.check()).rejects.toThrow();
        const cmd = `& ${quote(path.resolve('tools/windows-autostart/Invoke-AccMaintenance.ps1'))} -DeploymentFile ${quote(f.file)} -DeploymentSha256 '${f.digest}' -EvidenceDirectory ${quote(evidence)} -Confirm:$false`;
        expect(JSON.parse((await ps(cmd + ' -Mode ProtectData')).stdout)).toMatchObject({
          Mutated: false,
        });
        await expect(f.check()).rejects.toThrow();
        await expect(ps(cmd + ' -Mode ProtectData -Execute')).resolves.toBeDefined();
        expect((await f.check()).stdout.trim()).toBe('verified');
        expect(
          await (
            await import('node:fs/promises')
          ).readFile(path.join(f.data, 'gate-sentinel'), 'utf8'),
        ).toBe('locked');
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 30000);
    it('verifies private state and complete release inventory and plans repeatedly without installation', async () => {
      const f = await fixture();
      try {
        expect((await f.check()).stdout.trim()).toBe('verified');
        const cmd = `& ${quote(path.resolve('tools/windows-autostart/Install-AccManualAutostart.ps1'))} -DeploymentFile ${quote(f.file)} -DeploymentSha256 '${f.digest}'`;
        const first = (await ps(cmd)).stdout;
        expect((await ps(cmd)).stdout).toBe(first);
        expect(JSON.parse(first)).toMatchObject({
          Mutated: false,
          Installable: false,
          Trigger: 'OnDemand',
          LogonType: 'S4U',
          MultipleInstances: 'IgnoreNew',
          RestartCount: 3,
        });
        await expect(ps(`${cmd} -Mode Install`)).rejects.toThrow();
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 30000);
    it.each(['read', 'modify', 'ancestor'])(
      'refuses untrusted %s ACLs without repairing them',
      async (kind) => {
        const f = await fixture();
        try {
          const target = kind === 'ancestor' ? f.root : f.data;
          const rights =
            kind === 'read' ? 'Read' : kind === 'modify' ? 'Modify' : 'ChangePermissions';
          await ps(
            `$a=[IO.Directory]::GetAccessControl(${quote(target)},[Security.AccessControl.AccessControlSections]::Access);$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-11'),'${rights}','Allow'));[IO.Directory]::SetAccessControl(${quote(target)},$a)`,
          );
          const failure: unknown = await f.check().catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: 1 });
          if (
            !(failure instanceof Error) ||
            !('stderr' in failure) ||
            typeof failure.stderr !== 'string'
          ) {
            throw new Error('Expected a closed-code ACL refusal, not a timeout.');
          }
          expect(failure.stderr).toMatch(/acc_acl_(untrusted_allow|ancestor_replaceable)/u);
        } finally {
          await rm(f.root, { recursive: true, force: true });
        }
      },
      30000,
    );
    it.each(['tamper', 'extra', 'missing'])('refuses release %s', async (kind) => {
      const f = await fixture();
      try {
        if (kind === 'extra') await writeFile(path.join(f.release, 'extra.js'), 'unexpected');
        else if (kind === 'missing') await rm(path.join(f.release, 'runtime/node.exe'));
        else await writeFile(path.join(f.release, 'runtime/node.exe'), 'changed');
        await expect(f.check()).rejects.toThrow();
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    });
    it.each(['port', 'data', 'digest'])(
      'refuses isolated production %s misbinding',
      async (kind) => {
        const f = await fixture();
        try {
          if (kind === 'port') f.deployment.port = 43127;
          if (kind === 'data') f.deployment.dataDirectory = 'F:\\AgentControlCenterData';
          if (kind !== 'digest') {
            const digest = await f.save();
            await expect(ps(`Get-AccDeployment ${quote(f.file)} '${digest}'`)).rejects.toThrow();
          } else
            await expect(
              ps(`Get-AccDeployment ${quote(f.file)} '${'0'.repeat(64)}'`),
            ).rejects.toThrow();
        } finally {
          await rm(f.root, { recursive: true, force: true });
        }
      },
    );
    it('requires exact task SID/action/port digest/root and rejects extra actions, elevation and triggers', async () => {
      const f = await fixture();
      try {
        const setup = String.raw`$d=Get-AccDeployment ${quote(f.file)} '${f.digest}';$t=[pscustomobject]@{TaskName=$d.taskName;TaskPath='\';Principal=[pscustomobject]@{UserId=$d.ownerSid;RunLevel='Limited';LogonType='S4U'};Actions=@([pscustomobject]@{Execute="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe";WorkingDirectory=(Join-Path $d.artifactRoot 'source');Arguments=(Get-AccTaskArguments (Join-Path $d.artifactRoot 'source\tools\windows-autostart\Start-AccManual.ps1') ${quote(f.file)} '${f.digest}')});Settings=[pscustomobject]@{MultipleInstances='IgnoreNew';RestartCount=3};Triggers=@()};`;
        const check = `function Export-ScheduledTask {param($TaskName,$TaskPath);return '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal><UserId>'+ $d.ownerSid +'</UserId></Principal></Principals></Task>'};function Get-ScheduledTask {param($TaskName,$TaskPath);return $t};Assert-AccTaskBinding $t $d ${quote(f.file)} '${f.digest}'`;
        await expect(ps(setup + check)).resolves.toBeDefined();
        for (const mutation of [
          "$t.Principal.UserId='S-1-5-18';",
          "$t.Principal.UserId='ACC-does-not-exist';",
          "$t.Principal.RunLevel='Highest';",
          "$t.Actions[0].Arguments+=' -Port 43127';",
          "$t.Actions[0].WorkingDirectory='C:\\';",
          '$t.Actions+= $t.Actions[0];',
          '$t.Triggers=@([pscustomobject]@{});',
        ])
          await expect(ps(setup + mutation + check)).rejects.toThrow();
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }, 60000);
    it('blocks a second backend while a loopback port is occupied', async () => {
      const { createServer } = await import('node:net');
      const f = await fixture();
      const listener = createServer();
      try {
        await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
        const address = listener.address();
        if (address === null || typeof address === 'string')
          throw new Error('Fixture port missing');
        f.deployment.port = address.port;
        const digest = await f.save();
        await expect(
          ps(`$d=Get-AccDeployment ${quote(f.file)} '${digest}';Assert-AccProductionPreflight $d`),
        ).rejects.toThrow();
        expect(listener.listening).toBe(true);
      } finally {
        await new Promise<void>((resolve) =>
          listener.close(() => {
            resolve();
          }),
        );
        await rm(f.root, { recursive: true, force: true });
      }
    });
    it('does not allow a real agent or a production data root in fixture composition', async () => {
      const root = await mkdtemp(path.resolve('.tmp/manual-scope-'));
      try {
        const file = path.join(root, 'fixture.txt');
        await writeFile(file, 'fixture');
        const env = {
          ACC_ISOLATED_TEST_ROOT: root,
          ACC_DATA_DIR: root,
          ACC_MANUAL_PROJECT_PATH: root,
          ACC_OWNER_PASSWORD_FILE: file,
          ACC_OPENCODE_EXECUTABLE: process.execPath,
          ACC_PORT: '43137',
        };
        expect(await validateIsolatedManual(env)).toBe(true);
        await expect(
          validateIsolatedManual({ ...env, ACC_DATA_DIR: 'F:\\AgentControlCenterData' }),
        ).rejects.toThrow();
        await expect(validateIsolatedManual({ ...env, ACC_PORT: '43127' })).rejects.toThrow();
        await expect(
          validateIsolatedManual({ ...env, ACC_OPENCODE_EXECUTABLE: file }),
        ).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
