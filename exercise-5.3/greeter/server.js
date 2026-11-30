'use strict';

const http = require('node:http');

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return value.trim();
}

const PORT = Number(requireEnv('PORT'));
const GREETING = requireEnv('GREETING');
const VERSION = requireEnv('VERSION');

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    return res.end('Method not allowed\n');
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok\n');
  }
  if (pathname === '/') {
    console.log(`GET / -> ${GREETING} from ${VERSION}`);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`${GREETING} from ${VERSION}\n`);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('Not found\n');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`greeter ${VERSION} listening on port ${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
