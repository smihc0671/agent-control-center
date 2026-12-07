/* global fetch */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { URL } from 'node:url';

let child;
const origin = 'http://127.0.0.1:4317';
before(async () => {
  child = spawn(process.execPath, ['tools/demo/server.mjs'], {
    cwd: new URL('../../', import.meta.url),
    env: { SystemRoot: process.env.SystemRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => {
      throw new Error('Synthetic demo failed to start.');
    }),
  ]);
});
after(async () => {
  if (child?.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
});
test('serves the actual built app with an explicit synthetic-data label', async () => {
  const response = await fetch(origin);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /SYNTHETIC DEMO/);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
});
test('control mutations are always refused', async () => {
  for (const route of [
    '/api/sessions',
    '/api/emergency-stop',
    '/api/execution-gate/unlock',
    '/api/approvals/demo_approval/decision',
  ]) {
    const response = await fetch(origin + route, { method: 'POST', body: '{}' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'synthetic_demo_read_only');
  }
});
test('untrusted origin is rejected', async () => {
  assert.equal(
    (await fetch(origin, { headers: { Origin: 'https://untrusted.example' } })).status,
    403,
  );
});
test('private files and unknown API paths are not served', async () => {
  for (const route of [
    '/package.json',
    '/.git/config',
    '/api/arbitrary',
    '/tools/demo/fixtures.mjs',
  ])
    assert.equal((await fetch(origin + route)).status, 404);
});
test('locked scenario contains only synthetic identity and no recent authentication', async () => {
  const headers = { Cookie: 'demo_scenario=locked' };
  assert.equal(
    (await (await fetch(origin + '/api/execution-gate', { headers })).json()).status,
    'locked',
  );
  assert.equal(
    (await (await fetch(origin + '/api/auth/session', { headers })).json()).recentPassword,
    false,
  );
});
