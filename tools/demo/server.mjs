import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import { fixtures } from './fixtures.mjs';

// Separate static fixture server: no imports from the control backend, no DB,
// upstream requests, process control, account enrollment or filesystem mutations.
const root = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
const port = 4317;
const assets = new Map();
async function inventory(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Demo build must not contain links.');
    if (entry.isDirectory()) await inventory(file);
    else if (entry.isFile())
      assets.set('/' + path.relative(root, file).replaceAll('\\', '/'), file);
  }
}
await inventory(root);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (
    req.headers.host !== `127.0.0.1:${port}` ||
    (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`)
  )
    return json(403, { error: { code: 'demo_origin_refused' } });
  if (req.method !== 'GET')
    return json(409, {
      error: {
        code: 'synthetic_demo_read_only',
        message: 'Synthetic read-only demo: control actions are disabled.',
      },
    });
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const { reads, events } = fixtures(req.headers.cookie === 'demo_scenario=locked');
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.write(': synthetic fixture stream\n\n');
    const timer = setTimeout(() => {
      for (const event of events)
        res.write(
          `id: ${event.globalSequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
    }, 250);
    req.on('close', () => clearTimeout(timer));
    return;
  }
  if (Object.hasOwn(reads, url.pathname)) return json(200, reads[url.pathname]);
  if (url.pathname.startsWith('/api/'))
    return json(404, { error: { code: 'demo_route_not_found' } });
  const file = assets.get(url.pathname === '/' ? '/index.html' : url.pathname);
  if (!file) return json(404, { error: { code: 'demo_asset_not_found' } });
  try {
    let content = await fs.readFile(file);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      content = content
        .toString()
        .replace(
          '<body>',
          '<body><aside style="padding:10px 20px;background:#d7ebdf;color:#14392c;font:600 14px system-ui;text-align:center">SYNTHETIC DEMO · Read-only fixtures · No agents or providers connected</aside>',
        );
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(content);
  } catch {
    json(500, { error: { code: 'demo_asset_unavailable' } });
  }
});
server.listen(port, '127.0.0.1', () =>
  console.log(`Synthetic read-only demo: http://127.0.0.1:${port}`),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    server.closeAllConnections();
    server.close();
  });
