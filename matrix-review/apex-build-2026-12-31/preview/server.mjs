// Apex private preview server — LOCAL ONLY.
// Serves the redesigned website/app bundle (public/) and the real
// verified backend slices (auth, secure persistence in memory,
// dispatch, quotes, holds, outbox) under /api/ on loopback.
// Maps/ETA uses the labelled fixture provider: no live key, no spend,
// nothing sent to any customer, nothing published. Refuses to start
// in a production environment.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MemoryStore,
  MockRoutingProvider,
  createApexApplication,
  createEtaService,
} from '../backend/src/index.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function createPreviewServer({ now } = {}) {
  if ((process.env.NODE_ENV ?? '').toLowerCase().startsWith('prod')) {
    throw new Error('Preview server refuses to run in production.');
  }
  const store = new MemoryStore();
  const provider = new MockRoutingProvider({
    environment: 'development',
    ...(now ? { now } : {}),
  });
  const etaService = createEtaService({
    provider,
    environment: 'development',
    ...(now ? { now } : {}),
  });
  const app = createApexApplication({
    store,
    environment: 'development',
    allowPublicRegistration: true, // preview only; refused in production by the handler
    allowedOrigins: ['http://127.0.0.1:8765', 'http://localhost:8765'],
    etaService,
    ...(now ? { now } : {}),
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const response = await app.handle({
          method: req.method,
          url: url.pathname.slice('/api'.length) + url.search,
          headers: req.headers,
          body: Buffer.concat(chunks),
          ip: req.socket.remoteAddress,
        });
        res.writeHead(response.status, response.headers);
        res.end(response.body);
        return;
      }
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
      if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const body = await readFile(filePath);
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    }
  });
  server.apexPreview = { app, store, provider };
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8765);
  createPreviewServer().listen(port, '127.0.0.1', () => {
    console.log(`Apex private preview (fixture data, nothing live): http://127.0.0.1:${port}/`);
  });
}
