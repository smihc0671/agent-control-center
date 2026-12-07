import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isolationLaunchArguments } from './windows-worker-isolation-live.test.js';

const documentedCreateProcessWithLogonLimit = 1_024;
const originalLivePayloadCharacters = 1_964;

describe.runIf(process.platform === 'win32')('Windows isolation launch bridge', () => {
  it('keeps the native launch command bounded and passes the input through a file', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acc-isolation-launch-'));
    try {
      const probePath = path.join(root, 'probe.cjs');
      const inputFile = path.join(root, 'input.json');
      const expected = JSON.stringify({ payload: 'x'.repeat(4_096) });
      writeFileSync(
        probePath,
        "const b=require('node:buffer').Buffer;process.stdout.write(b.from(process.argv[2],'base64url'))",
      );
      writeFileSync(inputFile, expected);
      const arguments_ = isolationLaunchArguments(probePath, inputFile);
      const commandLineCharacters =
        quoteArgument(process.execPath).length +
        arguments_.reduce((length, argument) => length + quoteArgument(argument).length + 1, 0) +
        1;

      expect(commandLineCharacters).toBeLessThanOrEqual(documentedCreateProcessWithLogonLimit);
      expect(Buffer.byteLength(expected)).toBeGreaterThan(1_024);
      expect(
        execFileSync(process.execPath, arguments_, { encoding: 'utf8', windowsHide: true }),
      ).toBe(expected);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('rejects the former inline live-test payload shape as over the documented limit', () => {
    const nodePath = String.raw`F:\ACC-WorkerSandbox\Runtime\node.exe`;
    const probePath = String.raw`F:\ACC-WorkerSandbox\Runtime\windows-isolation-probe.mjs`;
    const originalEncodedPayload = 'x'.repeat(originalLivePayloadCharacters);
    const originalCharacters =
      quoteArgument(nodePath).length +
      quoteArgument(probePath).length +
      quoteArgument(originalEncodedPayload).length +
      3;

    expect(originalCharacters).toBe(2_060);
    expect(originalCharacters).toBeGreaterThan(documentedCreateProcessWithLogonLimit);
  });
});

function quoteArgument(argument: string): string {
  if (argument.length > 0 && !/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
    } else if (character === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      quoted += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}
