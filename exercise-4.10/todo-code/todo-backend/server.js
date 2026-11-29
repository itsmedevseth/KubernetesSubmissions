'use strict';

const http = require('node:http');
const { Pool } = require('pg');
const { connect, JSONCodec } = require('nats');

const SEVERITY = { info: 'INFO', warn: 'WARNING', error: 'ERROR' };

function log(level, message, fields = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    severity: SEVERITY[level],
    level,
    message,
    ...fields,
  });
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    log('error', 'Missing required environment variable', { name });
    process.exit(1);
  }
  return value.trim();
}

function requirePositiveInt(name) {
  const value = Number(requireEnv(name));
  if (!Number.isInteger(value) || value <= 0) {
    log('error', 'Environment variable must be a positive integer', { name });
    process.exit(1);
  }
  return value;
}

const PORT = requirePositiveInt('PORT');
const MAX_BODY_BYTES = requirePositiveInt('MAX_BODY_BYTES');
const MAX_TEXT_LENGTH = requirePositiveInt('TODO_MAX_LENGTH');
const LOG_TEXT_PREVIEW_LENGTH = requirePositiveInt('LOG_TEXT_PREVIEW_LENGTH');
const TODOS_PATH = requireEnv('TODOS_API_PATH');
const NATS_URL = requireEnv('NATS_URL');
const NATS_SUBJECT = requireEnv('NATS_SUBJECT');
const DB_RETRY_DELAY_MS = requirePositiveInt('DB_RETRY_DELAY_MS');

const pool = new Pool({
  host: requireEnv('PGHOST'),
  port: requirePositiveInt('PGPORT'),
  database: requireEnv('PGDATABASE'),
  user: requireEnv('PGUSER'),
  password: requireEnv('PGPASSWORD'),
  max: 5,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  log('error', 'Unexpected database error', { error: err.message });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const jsonCodec = JSONCodec();
let natsConnection = null;

async function connectNats() {
  try {
    natsConnection = await connect({
      servers: NATS_URL,
      name: 'todo-backend',
      reconnect: true,
      maxReconnectAttempts: -1,
      waitOnFirstConnect: true,
    });
    log('info', 'Connected to NATS', { server: NATS_URL });
    natsConnection.closed().then((err) => {
      log('warn', 'NATS connection closed', { error: err ? err.message : null });
      natsConnection = null;
    });
  } catch (err) {
    log('error', 'Could not connect to NATS', { error: err.message });
  }
}

function publishTodoEvent(event, todo) {
  if (!natsConnection || natsConnection.isClosed()) {
    log('warn', 'NATS not connected, todo event not published', { event, id: todo.id });
    return;
  }
  try {
    natsConnection.publish(NATS_SUBJECT, jsonCodec.encode({ event, todo, time: new Date().toISOString() }));
    log('info', 'Todo event published', { event, id: todo.id, subject: NATS_SUBJECT });
  } catch (err) {
    log('warn', 'Todo event publish failed', { event, id: todo.id, error: err.message });
  }
}

let databaseInitialized = false;

async function initDatabase() {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS todos (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          text TEXT NOT NULL,
          done BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      databaseInitialized = true;
      log('info', 'Database ready');
      return;
    } catch (err) {
      log('warn', 'Database not ready', { attempt, error: err.message });
      await sleep(DB_RETRY_DELAY_MS);
    }
  }
}

async function databaseIsReachable() {
  if (!databaseInitialized) return false;
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    log('warn', 'Readiness check failed', { error: err.message });
    return false;
  }
}

const TODO_COLUMNS = 'id, text, done, created_at AS "createdAt"';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function setTodoDone(id, done) {
  const result = await pool.query(
    `UPDATE todos SET done = $1 WHERE id = $2 RETURNING ${TODO_COLUMNS}`,
    [done, id],
  );
  return result.rows[0];
}

async function listTodos() {
  const result = await pool.query(`SELECT ${TODO_COLUMNS} FROM todos ORDER BY created_at`);
  return result.rows;
}

async function createTodo(text) {
  const result = await pool.query(
    `INSERT INTO todos (text) VALUES ($1) RETURNING ${TODO_COLUMNS}`,
    [text],
  );
  return result.rows[0];
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        log('warn', 'Todo rejected', { reason: 'payload too large', maxBytes: MAX_BODY_BYTES });
        req.removeAllListeners('data');
        req.resume();
        reject(new HttpError(413, 'Payload too large'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        log('warn', 'Todo rejected', { reason: 'invalid JSON' });
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });

    req.on('error', reject);
  });
}

function preview(text) {
  return text.length > LOG_TEXT_PREVIEW_LENGTH ? `${text.slice(0, LOG_TEXT_PREVIEW_LENGTH)}...` : text;
}

function validateText(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    log('warn', 'Todo rejected', { reason: 'empty or not a string', received: typeof text });
    throw new HttpError(400, 'Todo text must be a non-empty string');
  }
  const trimmed = text.trim();
  if (trimmed.length > MAX_TEXT_LENGTH) {
    log('warn', 'Todo rejected', {
      reason: 'too long',
      length: trimmed.length,
      maxLength: MAX_TEXT_LENGTH,
      text: preview(trimmed),
    });
    throw new HttpError(400, `Todo text must be at most ${MAX_TEXT_LENGTH} characters`);
  }
  return trimmed;
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { status: 'ok' });
  }

  if (req.method === 'GET' && pathname === '/ready') {
    return (await databaseIsReachable())
      ? sendJson(res, 200, { status: 'ready' })
      : sendJson(res, 503, { status: 'database not reachable' });
  }

  if (pathname === TODOS_PATH) {
    if (req.method === 'GET') {
      return sendJson(res, 200, await listTodos());
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body.text === 'string') {
        log('info', 'Todo received', { length: body.text.length, text: preview(body.text) });
      }
      const todo = await createTodo(validateText(body.text));
      log('info', 'Todo created', { id: todo.id, length: todo.text.length, text: todo.text });
      publishTodoEvent('created', todo);
      return sendJson(res, 201, todo);
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (pathname.startsWith(`${TODOS_PATH}/`)) {
    const id = pathname.slice(TODOS_PATH.length + 1);
    if (!UUID_PATTERN.test(id)) {
      throw new HttpError(404, 'Todo not found');
    }
    if (req.method !== 'PUT') {
      throw new HttpError(405, 'Method not allowed');
    }
    const body = await readJsonBody(req);
    if (typeof body.done !== 'boolean') {
      log('warn', 'Todo update rejected', { id, reason: 'done must be a boolean' });
      throw new HttpError(400, '"done" must be a boolean');
    }
    const todo = await setTodoDone(id, body.done);
    if (!todo) {
      throw new HttpError(404, 'Todo not found');
    }
    log('info', 'Todo updated', { id: todo.id, done: todo.done, text: todo.text });
    publishTodoEvent('updated', todo);
    return sendJson(res, 200, todo);
  }

  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  const startedAt = process.hrtime.bigint();
  try {
    await handle(req, res);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) log('error', 'Request failed', { error: err.message, stack: err.stack });
    sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
  } finally {
    if (req.url !== '/healthz' && req.url !== '/ready') {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      log(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', 'Request', {
        method: req.method,
        path: req.url,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        userAgent: req.headers['user-agent'],
      });
    }
  }
});

function start() {
  server.listen(PORT, '0.0.0.0', () => {
    log('info', 'todo-backend listening', { port: PORT });
  });
  initDatabase();
  connectNats();
}

function shutdown(signal) {
  log('info', 'Shutting down', { signal });
  server.close(async () => {
    if (natsConnection) await natsConnection.drain().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
