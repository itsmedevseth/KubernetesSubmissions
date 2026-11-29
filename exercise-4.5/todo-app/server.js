'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return value.trim();
}

function requirePositiveNumber(name, { integer = false } = {}) {
  const value = Number(requireEnv(name));
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    console.error(`Environment variable ${name} must be a positive ${integer ? 'integer' : 'number'}`);
    process.exit(1);
  }
  return value;
}

const PORT = requirePositiveNumber('PORT', { integer: true });
const IMAGE_DIR = requireEnv('IMAGE_DIR');
const IMAGE_URL = requireEnv('IMAGE_URL');
const CACHE_MS = requirePositiveNumber('IMAGE_CACHE_MINUTES') * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = requirePositiveNumber('IMAGE_DOWNLOAD_TIMEOUT_MS', { integer: true });
const TODO_MAX_LENGTH = requirePositiveNumber('TODO_MAX_LENGTH', { integer: true });
const TODOS_API_PATH = requireEnv('TODOS_API_PATH');

const IMAGE_PATH = path.join(IMAGE_DIR, 'image.jpg');

let refreshInFlight = null;

async function downloadImage() {
  const response = await fetch(IMAGE_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Image download failed with HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  await fs.mkdir(IMAGE_DIR, { recursive: true });
  const tmpPath = `${IMAGE_PATH}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, buffer);
  await fs.rename(tmpPath, IMAGE_PATH);
  console.log(`Downloaded new image (${buffer.length} bytes)`);
}

function refreshImage() {
  if (!refreshInFlight) {
    refreshInFlight = downloadImage().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function imageAgeMs() {
  try {
    const stats = await fs.stat(IMAGE_PATH);
    return Date.now() - stats.mtimeMs;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function getImage() {
  const age = await imageAgeMs();
  if (age === null) {
    await refreshImage();
  } else if (age > CACHE_MS) {
    refreshImage().catch((err) => console.error(`Background image refresh failed: ${err.message}`));
  }
  return fs.readFile(IMAGE_PATH);
}

function scriptSafeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>The project App</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; }
    img { width: 100%; height: auto; border-radius: 8px; }
    form { display: flex; gap: 0.5rem; margin: 1rem 0; }
    input { flex: 1; padding: 0.5rem; }
    button { padding: 0.5rem 1rem; }
    .error { color: #b00020; }
    .counter { font-size: 0.85rem; color: #666; }
    li { margin: 0.35rem 0; }
    .done-button { margin-left: 0.5rem; font-size: 0.8rem; padding: 0.15rem 0.5rem; }
    .done { color: #666; text-decoration: line-through; }
    .danger { background: #b00020; color: #fff; border: none; border-radius: 4px; cursor: pointer; }
  </style>
</head>
<body>
  <h1>The project App</h1>
  <img src="/image" alt="Random picture">
  <form id="todo-form">
    <input id="todo-input" type="text" maxlength="${TODO_MAX_LENGTH}" placeholder="New todo" required>
    <button type="submit">Create todo</button>
  </form>
  <div class="counter"><span id="char-count">0</span>/${TODO_MAX_LENGTH}</div>
  <p id="error" class="error" role="alert"></p>
  <h2>Todo</h2>
  <ul id="todo-list"></ul>
  <h2>Done</h2>
  <ul id="done-list"></ul>
  <hr>
  <button id="break-button" type="button" class="danger">Break the app</button>
  <script>
    const TODOS_API_PATH = ${scriptSafeJson(TODOS_API_PATH)};
    const form = document.getElementById('todo-form');
    const input = document.getElementById('todo-input');
    const list = document.getElementById('todo-list');
    const errorBox = document.getElementById('error');
    const charCount = document.getElementById('char-count');

    const doneList = document.getElementById('done-list');

    async function markDone(id) {
      try {
        const response = await fetch(TODOS_API_PATH + '/' + encodeURIComponent(id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ done: true }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || 'Could not update todo');
        }
        await loadTodos();
      } catch (err) {
        errorBox.textContent = err.message;
      }
    }

    function renderTodos(todos) {
      list.replaceChildren(...todos.filter((todo) => !todo.done).map((todo) => {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = todo.text;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'done-button';
        button.textContent = 'Mark as done';
        button.addEventListener('click', () => markDone(todo.id));
        li.append(text, button);
        return li;
      }));
      doneList.replaceChildren(...todos.filter((todo) => todo.done).map((todo) => {
        const li = document.createElement('li');
        li.className = 'done';
        li.textContent = todo.text;
        return li;
      }));
    }

    async function loadTodos() {
      try {
        const response = await fetch(TODOS_API_PATH);
        if (!response.ok) throw new Error('Could not load todos');
        renderTodos(await response.json());
        errorBox.textContent = '';
      } catch (err) {
        errorBox.textContent = err.message;
      }
    }

    input.addEventListener('input', () => {
      charCount.textContent = input.value.length;
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      try {
        const response = await fetch(TODOS_API_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || 'Could not create todo');
        }
        input.value = '';
        charCount.textContent = '0';
        await loadTodos();
      } catch (err) {
        errorBox.textContent = err.message;
      }
    });

    document.getElementById('break-button').addEventListener('click', async () => {
      await fetch('/break', { method: 'POST' });
      window.location.reload();
    });

    loadTodos();
  </script>
</body>
</html>
`;

function send(res, status, body, contentType) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

let isHealthy = true;

const BROKEN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>The project App</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem;">
  <h1>The project App</h1>
  <p>The app is broken. Kubernetes should restart it in a moment.</p>
</body>
</html>
`;

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (req.method === 'POST' && pathname === '/break') {
    isHealthy = false;
    console.log('App broken on purpose with the break button');
    return send(res, 200, JSON.stringify({ status: 'broken' }), 'application/json');
  }

  if (pathname === '/healthz') {
    return isHealthy
      ? send(res, 200, JSON.stringify({ status: 'ok' }), 'application/json')
      : send(res, 500, JSON.stringify({ status: 'unhealthy' }), 'application/json');
  }

  if (!isHealthy) {
    return send(res, 500, BROKEN_PAGE, 'text/html; charset=utf-8');
  }

  if (req.method !== 'GET') {
    return send(res, 405, 'Method not allowed\n', 'text/plain; charset=utf-8');
  }

  if (pathname === '/') {
    return send(res, 200, PAGE, 'text/html; charset=utf-8');
  }

  if (pathname === '/image') {
    try {
      const image = await getImage();
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': image.length,
        'Cache-Control': 'no-store',
      });
      return res.end(image);
    } catch (err) {
      console.error(`Could not serve image: ${err.message}`);
      return send(res, 503, 'Image unavailable\n', 'text/plain; charset=utf-8');
    }
  }

  return send(res, 404, 'Not found\n', 'text/plain; charset=utf-8');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`todo-app listening on port ${PORT}, image dir ${IMAGE_DIR}`);
});

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
