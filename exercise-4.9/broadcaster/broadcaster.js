'use strict';

const http = require('node:http');
const os = require('node:os');
const { connect, JSONCodec } = require('nats');

const SEVERITY = { info: 'INFO', warn: 'WARNING', error: 'ERROR' };

function log(level, message, fields = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    severity: SEVERITY[level],
    level,
    message,
    replica: os.hostname(),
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

const PORT = Number(requireEnv('PORT'));
const NATS_URL = requireEnv('NATS_URL');
const NATS_SUBJECT = requireEnv('NATS_SUBJECT');
const NATS_QUEUE_GROUP = requireEnv('NATS_QUEUE_GROUP');
const BROADCAST_TARGET = requireEnv('BROADCAST_TARGET');
const HTTP_TIMEOUT_MS = Number(requireEnv('HTTP_TIMEOUT_MS'));
const WEBHOOK_URL = (process.env.WEBHOOK_URL || '').trim();

if (!['discord', 'generic', 'log'].includes(BROADCAST_TARGET)) {
  log('error', 'BROADCAST_TARGET must be "discord", "generic" or "log"', { value: BROADCAST_TARGET });
  process.exit(1);
}

const jsonCodec = JSONCodec();
let natsConnection = null;

function describeEvent({ event, todo }) {
  if (event === 'created') {
    return `A todo was created: ${todo.text}`;
  }
  if (event === 'updated') {
    return todo.done ? `A todo was marked as done: ${todo.text}` : `A todo was marked as not done: ${todo.text}`;
  }
  return `A todo event (${event}): ${todo.text}`;
}

function buildPayload(message) {
  if (BROADCAST_TARGET === 'discord') {
    return {
      username: 'Todo broadcaster',
      content: message.slice(0, 2000),
      allowed_mentions: { parse: [] },
    };
  }
  return { user: 'bot', message };
}

async function sendToTarget(message) {
  if (BROADCAST_TARGET === 'log') {
    log('info', 'Broadcast target is log, message not forwarded', { text: message });
    return;
  }
  if (!WEBHOOK_URL) {
    log('info', 'No WEBHOOK_URL set, message only logged', { target: BROADCAST_TARGET, text: message });
    return;
  }
  const response = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildPayload(message)),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${BROADCAST_TARGET} responded with HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
}

async function handleMessage(msg) {
  let data;
  try {
    data = jsonCodec.decode(msg.data);
  } catch (err) {
    log('warn', 'Ignoring message that is not valid JSON', { error: err.message });
    return;
  }
  if (!data || !data.todo || typeof data.todo.text !== 'string') {
    log('warn', 'Ignoring message without a todo');
    return;
  }
  const text = describeEvent(data);
  try {
    await sendToTarget(text);
    log('info', 'Message broadcast', { event: data.event, id: data.todo.id, target: BROADCAST_TARGET });
  } catch (err) {
    log('error', 'Broadcast failed', { event: data.event, id: data.todo.id, error: err.message });
  }
}

async function run() {
  natsConnection = await connect({
    servers: NATS_URL,
    name: `broadcaster-${os.hostname()}`,
    reconnect: true,
    maxReconnectAttempts: -1,
    waitOnFirstConnect: true,
  });
  log('info', 'Connected to NATS', { server: NATS_URL, subject: NATS_SUBJECT, queue: NATS_QUEUE_GROUP });

  const subscription = natsConnection.subscribe(NATS_SUBJECT, { queue: NATS_QUEUE_GROUP });
  for await (const msg of subscription) {
    await handleMessage(msg);
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok\n');
  }
  if (pathname === '/ready') {
    const ready = natsConnection !== null && !natsConnection.isClosed();
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'text/plain' });
    return res.end(ready ? 'ready\n' : 'not connected to NATS\n');
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('Not found\n');
});

server.listen(PORT, '0.0.0.0', () => {
  log('info', 'broadcaster listening', { port: PORT, target: BROADCAST_TARGET, webhookConfigured: Boolean(WEBHOOK_URL) });
});

run().catch((err) => {
  log('error', 'Broadcaster stopped', { error: err.message });
  process.exit(1);
});

function shutdown(signal) {
  log('info', 'Shutting down', { signal });
  server.close();
  const done = natsConnection ? natsConnection.drain() : Promise.resolve();
  done.catch(() => {}).finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
