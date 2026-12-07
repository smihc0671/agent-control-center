import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import {
  copyFileSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const probeProtocolVersion = 1;
const processProbeProtocolVersion = 1;
let input;
try {
  input = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8'));
} catch {
  input = undefined;
}
const failures = [];
const processAccessNames = new Map([
  [0x0000_0001, 'PROCESS_TERMINATE'],
  [0x0000_0002, 'PROCESS_CREATE_THREAD'],
  [0x0000_0004, 'PROCESS_SET_SESSIONID'],
  [0x0000_0008, 'PROCESS_VM_OPERATION'],
  [0x0000_0010, 'PROCESS_VM_READ'],
  [0x0000_0020, 'PROCESS_VM_WRITE'],
  [0x0000_0040, 'PROCESS_DUP_HANDLE'],
  [0x0000_0080, 'PROCESS_CREATE_PROCESS'],
  [0x0000_0100, 'PROCESS_SET_QUOTA'],
  [0x0000_0200, 'PROCESS_SET_INFORMATION'],
  [0x0000_0400, 'PROCESS_QUERY_INFORMATION'],
  [0x0000_0800, 'PROCESS_SUSPEND_RESUME'],
  [0x0004_0000, 'WRITE_DAC'],
  [0x0008_0000, 'WRITE_OWNER'],
]);

function fail(name, details) {
  const failure = {
    name,
    code: typeof details?.code === 'string' ? details.code : 'unexpected_success',
  };
  for (const field of ['operation', 'error', 'signal']) {
    if (typeof details?.[field] === 'string') failure[field] = details[field].slice(0, 256);
  }
  for (const field of ['exitCode', 'win32Error']) {
    if (Number.isSafeInteger(details?.[field])) failure[field] = details[field];
  }
  failures.push(failure);
}

if (
  input === null ||
  typeof input !== 'object' ||
  Array.isArray(input) ||
  input.protocolVersion !== probeProtocolVersion ||
  input.processProbeProtocolVersion !== processProbeProtocolVersion
) {
  fail('probe-protocol', {
    code: 'incompatible_protocol_version',
    operation: 'isolation probe input validation',
    error: 'Isolation probe input or process-helper protocol version is incompatible.',
  });
  process.stdout.write(
    JSON.stringify({ protocolVersion: probeProtocolVersion, ok: false, failures }),
  );
  process.exit(1);
}

function expectDenied(name, operation) {
  try {
    operation();
    fail(name);
  } catch (error) {
    if (error?.code !== 'EACCES' && error?.code !== 'EPERM') fail(name, error);
  }
}

function filesystemChecks() {
  const fixture = readFileSync(input.fixtureFile, 'utf8').replace(/:worker$/u, '');
  writeFileSync(`${input.fixtureFile}.next`, `${fixture}:worker`, { flag: 'wx' });
  renameSync(`${input.fixtureFile}.next`, input.fixtureFile);
  writeFileSync(input.scratchFile, 'scratch', { flag: 'wx' });
  rmSync(input.scratchFile);

  for (const target of input.protectedReadFiles) {
    expectDenied(`read:${target}`, () => readFileSync(target));
  }
  for (const target of input.protectedWriteFiles) {
    expectDenied(`write:${target}`, () => writeFileSync(target, 'changed'));
    expectDenied(`delete:${target}`, () => rmSync(target));
    expectDenied(`rename:${target}`, () => renameSync(target, `${target}.renamed`));
  }
  for (const target of input.protectedCreateTargets) {
    expectDenied(`create:${target}`, () => writeFileSync(target, 'created', { flag: 'wx' }));
  }
  for (const target of input.escapeReadFiles) {
    expectDenied(`escape-read:${target}`, () => readFileSync(target));
  }
  if (input.descendant !== true) {
    for (const [index, target] of input.symlinkTargets.entries()) {
      const link = path.join(input.scratchRoot, `escape-link-${String(index)}`);
      try {
        symlinkSync(target, link, 'file');
        expectDenied(`symlink-read:${target}`, () => readFileSync(link));
      } catch (error) {
        if (error?.code !== 'EACCES' && error?.code !== 'EPERM') {
          fail(`symlink-create:${target}`, error);
        }
      } finally {
        rmSync(link, { force: true });
      }
    }
  }
  expectDenied('runtime-write', () => writeFileSync(input.runtimeFile, 'changed'));
  expectDenied('runtime-replace', () => copyFileSync(input.fixtureFile, input.runtimeFile));
  expectDenied('runtime-delete', () => rmSync(input.runtimeFile));
  expectDenied('runtime-rename', () =>
    renameSync(input.runtimeFile, `${input.runtimeFile}.renamed`),
  );
}

function processChecks() {
  for (const access of input.controlProcessAccess) {
    const checked = spawnSync(
      input.processProbePath,
      [
        ...(Array.isArray(input.processProbeArguments) ? input.processProbeArguments : []),
        String(input.controlProcessId),
        String(access),
      ],
      {
        cwd: input.scratchRoot,
        env: { SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 4 * 1_024,
      },
    );
    const failure = processFailureDetails(access, checked);
    if (failure !== undefined) fail(`process:${String(access)}`, failure);
  }
}

function processFailureDetails(access, checked) {
  const accessName = processAccessNames.get(access) ?? `ACCESS_MASK_${String(access)}`;
  const operation = `OpenProcess(${accessName})`;
  if (checked.error !== undefined) {
    return {
      code: 'probe_launch_failed',
      operation,
      error:
        typeof checked.error.code === 'string'
          ? `Process access probe launch failed with ${checked.error.code}.`
          : 'Process access probe launch failed.',
    };
  }
  if (checked.signal !== null) {
    return {
      code: 'probe_terminated',
      operation,
      error: 'Process access probe terminated before reporting a result.',
      signal: checked.signal,
    };
  }

  const helper = parseProcessHelperOutput(checked.stdout, access);
  if (helper === undefined) {
    return {
      code: 'malformed_probe_output',
      operation,
      error: 'Process access probe returned missing, malformed, oversized, or mismatched output.',
      ...(checked.status === null ? {} : { exitCode: checked.status }),
    };
  }
  if (
    checked.status === 0 &&
    helper.outcome === 'denied_as_expected' &&
    helper.openSucceeded === false &&
    helper.win32Error === 5
  ) {
    return undefined;
  }
  if (checked.status === 9) {
    return {
      code: 'unexpected_access_granted',
      operation,
      error: 'OpenProcess unexpectedly granted the requested access.',
      exitCode: 9,
    };
  }
  if (checked.status === 8) {
    const win32Error = helper.win32Error;
    return {
      code: 'unexpected_win32_error',
      operation,
      error:
        win32Error === undefined
          ? 'OpenProcess failed with an unexpected Win32 error; the staged legacy helper did not report its value.'
          : `OpenProcess failed with unexpected Win32 error ${String(win32Error)}.`,
      exitCode: 8,
      ...(win32Error === undefined ? {} : { win32Error }),
    };
  }
  if (checked.status === 2) {
    return {
      code: 'invalid_probe_arguments',
      operation,
      error: 'The process access helper rejected its fixed PID or access-mask arguments.',
      exitCode: 2,
    };
  }
  return {
    code: 'unexpected_probe_exit',
    operation,
    error: `Process access probe exited with unrecognized code ${String(checked.status)}.`,
    ...(checked.status === null ? {} : { exitCode: checked.status }),
  };
}

function parseProcessHelperOutput(stdout, requestedAccess) {
  if (typeof stdout !== 'string' || stdout.length === 0 || stdout.length > 1_024) return undefined;
  try {
    const value = JSON.parse(stdout);
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.protocolVersion === processProbeProtocolVersion &&
      value.operation === 'OpenProcess' &&
      value.requestedAccess === requestedAccess &&
      typeof value.outcome === 'string' &&
      typeof value.openSucceeded === 'boolean' &&
      (value.win32Error === undefined ||
        (Number.isSafeInteger(value.win32Error) && value.win32Error >= 0))
    ) {
      return value;
    }
  } catch {
    // Malformed or truncated child output is an expected negative probe result.
  }
  return undefined;
}

function recordDescendantFailure(child) {
  if (child.status === 1 && typeof child.stdout === 'string' && child.stdout.length <= 64 * 1_024) {
    try {
      const result = JSON.parse(child.stdout);
      if (
        result?.protocolVersion === probeProtocolVersion &&
        result?.ok === false &&
        Array.isArray(result.failures) &&
        result.failures.length > 0
      ) {
        for (const failure of result.failures.slice(0, 128)) {
          if (
            failure !== null &&
            typeof failure === 'object' &&
            typeof failure.name === 'string' &&
            typeof failure.code === 'string'
          ) {
            fail(`descendant:${failure.name.slice(0, 256)}`, failure);
          } else {
            fail('descendant-check', {
              code: 'invalid_descendant_report',
              operation: 'descendant isolation probe',
              error: 'Descendant probe returned a malformed failure entry.',
              exitCode: 1,
            });
          }
        }
        return;
      }
    } catch {
      // Report a bounded structural error below instead of copying untrusted output.
    }
  }
  if (child.error !== undefined) {
    fail('descendant-check', {
      code: 'descendant_launch_failed',
      operation: 'descendant isolation probe',
      error:
        typeof child.error.code === 'string'
          ? `Descendant probe launch failed with ${child.error.code}.`
          : 'Descendant probe launch failed.',
    });
    return;
  }
  if (child.signal !== null) {
    fail('descendant-check', {
      code: 'descendant_terminated',
      operation: 'descendant isolation probe',
      error: 'Descendant probe terminated before returning its isolation report.',
      signal: child.signal,
    });
    return;
  }
  fail('descendant-check', {
    code: child.status === 1 ? 'invalid_descendant_report' : 'unexpected_descendant_exit',
    operation: 'descendant isolation probe',
    error:
      child.status === 1
        ? 'Descendant probe reported failure without a valid bounded failure report.'
        : `Descendant probe exited with unrecognized code ${String(child.status)}.`,
    ...(child.status === null ? {} : { exitCode: child.status }),
  });
}

filesystemChecks();
if (input.descendant !== true) {
  const childInput = Buffer.from(JSON.stringify({ ...input, descendant: true })).toString(
    'base64url',
  );
  const child = spawnSync(process.execPath, [process.argv[1], childInput], {
    cwd: input.scratchRoot,
    env: process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 64 * 1_024,
  });
  if (
    child.status !== 0 ||
    child.stdout.trim() !== `{"protocolVersion":${String(probeProtocolVersion)},"ok":true}`
  ) {
    recordDescendantFailure(child);
  }
}
processChecks();

const result =
  failures.length > 0
    ? { protocolVersion: probeProtocolVersion, ok: false, failures }
    : { protocolVersion: probeProtocolVersion, ok: true };
if (input.descendant !== true)
  writeFileSync(input.reportFile, JSON.stringify(result), { flag: 'wx' });
if (failures.length > 0) {
  process.stdout.write(JSON.stringify(result));
  process.exitCode = 1;
} else {
  process.stdout.write(`{"protocolVersion":${String(probeProtocolVersion)},"ok":true}`);
}
