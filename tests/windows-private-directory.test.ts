import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  lstat,
  rm,
  symlink,
  writeFile,
  access,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const shell = path.join(
  process.env['SystemRoot'] ?? 'C:\\Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);
const common = path.resolve('tools/windows-autostart/Maintenance.Common.ps1');
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
async function ps(root: string, command: string) {
  return exec(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop';. ${quote(common)};$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;${command}`,
    ],
    {
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      env: { ...process.env, TEMP: root, TMP: root },
    },
  );
}
async function fixture(run: (root: string, target: string) => Promise<void>) {
  const root = await mkdtemp(path.resolve('.tmp/private-directory-'));
  try {
    // Intentionally inherited broad READ access exposes a create-then-tighten implementation.
    // No production ACL is read or changed. All compilers/barriers/output stay inside this fixture.
    await ps(
      root,
      `$a=[Security.AccessControl.DirectorySecurity]::new();$a.SetOwner([Security.Principal.SecurityIdentifier]::new($sid));$a.SetAccessRuleProtection($true,$false);foreach($s in @($sid,'S-1-5-18','S-1-5-32-544')){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))};$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-11'),'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'));Set-Acl -LiteralPath ${quote(root)} -AclObject $a`,
    );
    await run(root, path.join(root, 'new-directory'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
}
const refuse = String.raw`try { New-AccPrivateDirectory $p $sid; throw 'fixture_unexpected_success' } catch { if ($_.Exception.ToString() -notmatch 'acc_private_directory_exists') { throw }; 'exists' };`;
const snapshot = String.raw`@{sddl=(Get-Acl -LiteralPath $p).Sddl;identity=[Acc.Windows.CanonicalPath]::Identity($p)}|ConvertTo-Json -Compress`;

describe.runIf(process.platform === 'win32')('exclusive private Windows directory creation', () => {
  it('creates an empty canonical owner-private directory with protected ACLs at first observation', async () => {
    await fixture(async (root, target) => {
      const result = await ps(
        root,
        `$p=${quote(target)};
        $original=(Get-Item Function:Assert-AccAcl).ScriptBlock;
        $script:first=$null;
        function Assert-AccAcl { param($Path,$OwnerSid,[switch]$Private)
          $a=Get-Acl -LiteralPath $Path;
          $script:first=@{protected=$a.AreAccessRulesProtected;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;rules=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object{@{sid=$_.IdentityReference.Value;rights=[int]$_.FileSystemRights;inherited=$_.IsInherited;inheritance=[int]$_.InheritanceFlags;propagation=[int]$_.PropagationFlags;type=$_.AccessControlType.ToString()}})};
          & $original $Path $OwnerSid -Private:$Private
        };
        function Set-Acl { throw 'fixture_forbidden_acl_repair' };
        New-AccPrivateDirectory $p $sid;
        @{sid=$sid;first=$script:first;canonical=[Acc.Windows.CanonicalPath]::Resolve($p);empty=(@(Get-ChildItem -LiteralPath $p -Force).Count -eq 0);reparse=(((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)}|ConvertTo-Json -Depth 6 -Compress`,
      );
      const resultJson = JSON.parse(result.stdout) as {
        sid: string;
        canonical: string;
        empty: boolean;
        reparse: boolean;
        first: { protected: boolean; owner: string; rules: unknown[] };
      };
      expect(resultJson).toMatchObject({ canonical: target, empty: true, reparse: false });
      expect(resultJson.first).toMatchObject({ protected: true, owner: resultJson.sid });
      expect(resultJson.first.rules).toHaveLength(3);
      expect(resultJson.first.rules).toEqual(
        expect.arrayContaining(
          [resultJson.sid, 'S-1-5-18', 'S-1-5-32-544'].map((sid) => ({
            sid,
            rights: 2032127,
            inherited: false,
            inheritance: 3,
            propagation: 0,
            type: 'Allow',
          })),
        ),
      );
    });
  }, 60000);

  it.each(['directory', 'file', 'junction', 'dangling-junction'])(
    'refuses an existing %s without changing its ACL, identity or content',
    async (kind) => {
      await fixture(async (root, target) => {
        const backing = path.join(root, 'backing');
        if (kind === 'file') await writeFile(target, 'competing-file');
        else if (kind === 'directory') await mkdir(target);
        else {
          await mkdir(backing);
          await symlink(backing, target, 'junction');
        }
        const actual = kind === 'file' || kind === 'directory' ? target : backing;
        const link = kind.includes('junction') ? await readlink(target) : undefined;
        if (kind !== 'file') await writeFile(path.join(actual, 'sentinel'), 'competing-directory');
        const before = (await ps(root, `$p=${quote(actual)};${snapshot}`)).stdout;
        if (kind === 'dangling-junction') await rm(backing, { recursive: true });
        expect((await ps(root, `$p=${quote(target)};${refuse}`)).stdout.trim()).toBe('exists');
        if (link !== undefined) {
          expect(await readlink(target)).toBe(link);
          expect((await lstat(target)).isSymbolicLink()).toBe(true);
        }
        if (kind !== 'dangling-junction') {
          expect((await ps(root, `$p=${quote(actual)};${snapshot}`)).stdout).toBe(before);
          expect(
            await readFile(kind === 'file' ? actual : path.join(actual, 'sentinel'), 'utf8'),
          ).toBe(kind === 'file' ? 'competing-file' : 'competing-directory');
        }
      });
    },
    60000,
  );

  it('refuses a creator arriving after parent validation without adopting or repairing its directory', async () => {
    await fixture(async (root, target) => {
      const result = await ps(
        root,
        `$p=${quote(target)};$script:before=$null;
        $original=(Get-Item Function:Assert-AccOrdinaryPath).ScriptBlock;
        function Assert-AccOrdinaryPath { param($Path)
          & $original $Path;
          [IO.Directory]::CreateDirectory($p)|Out-Null;
          [IO.File]::WriteAllText((Join-Path $p 'sentinel'),'competing');
          $script:before=(Get-Acl -LiteralPath $p).Sddl;
          $script:identity=[Acc.Windows.CanonicalPath]::Identity($p)
        };
        ${refuse}
        if ((Get-Acl -LiteralPath $p).Sddl -cne $script:before -or [Acc.Windows.CanonicalPath]::Identity($p) -cne $script:identity) { throw 'fixture_competitor_modified' };
        if ([IO.File]::ReadAllText((Join-Path $p 'sentinel')) -cne 'competing') { throw 'fixture_content_changed' }`,
      );
      expect(result.stdout.trim()).toBe('exists');
    });
  }, 60000);

  it('allows exactly one of two barrier-synchronized creators and preserves the winner', async () => {
    await fixture(async (root, target) => {
      const go = path.join(root, 'go');
      const creators = [0, 1].map((n) => {
        const ready = path.join(root, `ready-${String(n)}`);
        return ps(
          root,
          `$p=${quote(target)};[IO.File]::WriteAllText(${quote(ready)},'ready');
          $clock=[Diagnostics.Stopwatch]::StartNew();while(-not [IO.File]::Exists(${quote(go)})){if($clock.Elapsed.TotalSeconds -gt 15){throw 'fixture_barrier_timeout'};[Threading.Thread]::Sleep(10)};
          try { New-AccPrivateDirectory $p $sid; $status='created' } catch { if ($_.Exception.ToString() -notmatch 'acc_private_directory_exists') { throw };$status='exists' };
          @{status=$status;identity=[Acc.Windows.CanonicalPath]::Identity($p);sddl=(Get-Acl -LiteralPath $p).Sddl}|ConvertTo-Json -Compress`,
        );
      });
      // Attach rejection handlers before waiting for readiness so a failed compiler is not unhandled.
      const completed = Promise.allSettled(creators);
      try {
        const deadline = Date.now() + 20000;
        let allReady = false;
        while (!allReady) {
          const ready = await Promise.all(
            [0, 1].map((n) =>
              access(path.join(root, `ready-${String(n)}`)).then(
                () => true,
                () => false,
              ),
            ),
          );
          allReady = ready.every(Boolean);
          if (!allReady) {
            if (Date.now() > deadline) throw new Error('Fixture creators did not reach barrier');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      } finally {
        await writeFile(go, 'go');
        await completed;
      }
      const results = (await Promise.all(creators)).map(
        ({ stdout }) => JSON.parse(stdout) as { status: string; identity: string; sddl: string },
      );
      expect(results.map((r) => r.status).sort()).toEqual(['created', 'exists']);
      expect(results[0]?.identity).toBe(results[1]?.identity);
      expect(results[0]?.sddl).toBe(results[1]?.sddl);
      const current = JSON.parse(
        (await ps(root, `$p=${quote(target)};${snapshot}`)).stdout,
      ) as unknown;
      expect(current).toEqual({ identity: results[0]?.identity, sddl: results[0]?.sddl });
    });
  }, 60000);

  it.each(['verification-error', 'nonempty', 'acl-drift'])(
    'leaves the created fixture untouched after %s instead of repairing or deleting it',
    async (kind) => {
      await fixture(async (root, target) => {
        const injection =
          kind === 'verification-error'
            ? "throw 'fixture_verification_failure'"
            : kind === 'nonempty'
              ? "[IO.File]::WriteAllText((Join-Path $Path 'sentinel'),'preserve')"
              : '$a=[IO.Directory]::GetAccessControl($Path,[Security.AccessControl.AccessControlSections]::Access);$a.SetAccessRuleProtection($false,$true);[IO.Directory]::SetAccessControl($Path,$a)';
        const expected =
          kind === 'verification-error'
            ? 'fixture_verification_failure'
            : kind === 'nonempty'
              ? 'acc_private_directory_not_empty'
              : 'acc_private_directory_acl_mismatch';
        const result = await ps(
          root,
          `$p=${quote(target)};
          function Assert-AccAcl {param($Path,$OwnerSid,[switch]$Private);${injection}};
          try { New-AccPrivateDirectory $p $sid;throw 'fixture_unexpected_success' } catch {if($_.Exception.ToString() -notmatch '${expected}'){throw}};
          @{exists=[IO.Directory]::Exists($p);protected=(Get-Acl -LiteralPath $p).AreAccessRulesProtected;entries=@(Get-ChildItem -LiteralPath $p -Force).Count}|ConvertTo-Json -Compress`,
        );
        expect(JSON.parse(result.stdout)).toEqual({
          exists: true,
          protected: kind !== 'acl-drift',
          entries: kind === 'nonempty' ? 1 : 0,
        });
      });
    },
    60000,
  );

  it('fails closed on an unexpected native error without creating missing parents', async () => {
    await fixture(async (root) => {
      const missing = path.join(root, 'missing', 'child');
      const result = await ps(
        root,
        `$a=[Security.AccessControl.DirectorySecurity]::new();$a.SetAccessRuleProtection($true,$false);
        try { [Acc.Windows.CanonicalPath]::CreatePrivateDirectory(${quote(missing)},$a.GetSecurityDescriptorBinaryForm());throw 'fixture_unexpected_success' } catch {
          $e=$_.Exception;while($null -ne $e.InnerException){$e=$e.InnerException};if($e -isnot [ComponentModel.Win32Exception] -or $e.NativeErrorCode -ne 3 -or $e.Message -cne 'acc_private_directory_create_failed'){throw};'closed'
        }`,
      );
      expect(result.stdout.trim()).toBe('closed');
      await expect(access(path.dirname(missing))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }, 60000);

  it('rejects a different owner SID before creating a directory', async () => {
    await fixture(async (root, target) => {
      const result = await ps(
        root,
        `try { New-AccPrivateDirectory ${quote(target)} 'S-1-5-18';throw 'fixture_unexpected_success' } catch {if($_.Exception.ToString() -notmatch 'acc_private_directory_owner_mismatch'){throw};'closed'}`,
      );
      expect(result.stdout.trim()).toBe('closed');
      await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }, 60000);

  it('rejects a reparse parent without creating a child through it', async () => {
    await fixture(async (root, target) => {
      const backing = path.join(root, 'parent');
      const alias = path.join(root, 'alias');
      await mkdir(backing);
      await symlink(backing, alias, 'junction');
      const result = await ps(
        root,
        `try { New-AccPrivateDirectory ${quote(path.join(alias, path.basename(target)))} $sid;throw 'fixture_unexpected_success' } catch {if($_.Exception.ToString() -notmatch 'acc_path_reparse'){throw};'closed'}`,
      );
      expect(result.stdout.trim()).toBe('closed');
      await expect(access(path.join(backing, path.basename(target)))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  }, 60000);
});
