'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const API_HOST = process.env.KUBERNETES_SERVICE_HOST;
const API_PORT = process.env.KUBERNETES_SERVICE_PORT;
const CA = fs.readFileSync(`${SA_DIR}/ca.crt`);

const PORT = Number(process.env.PORT);
const SITE_IMAGE = process.env.SITE_IMAGE;
const SITE_SERVICE_TYPE = process.env.SITE_SERVICE_TYPE;
const MAX_HTML_BYTES = Number(process.env.MAX_HTML_BYTES);
const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS);
const FIELD_MANAGER = 'dummysite-controller';
const GROUP_PATH = '/apis/stable.dwk/v1';

function log(level, message, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  return fs.readFileSync(`${SA_DIR}/token`, 'utf8').trim();
}

function requestOptions(method, path, contentType) {
  const headers = { Authorization: `Bearer ${token()}`, Accept: 'application/json' };
  if (contentType) headers['Content-Type'] = contentType;
  return { host: API_HOST, port: API_PORT, method, path, headers, ca: CA };
}

function api(method, path, body, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(requestOptions(method, path, payload && contentType), (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const data = text ? JSON.parse(text) : {};
        if (res.statusCode >= 400) {
          const err = new Error(`${method} ${path} -> ${res.statusCode}: ${data.message || text}`);
          err.status = res.statusCode;
          return reject(err);
        }
        return resolve(data);
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function apply(path, object) {
  const query = `?fieldManager=${FIELD_MANAGER}&force=true`;
  return api('PATCH', path + query, object, 'application/apply-patch+yaml');
}

function escapeAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function addBaseTag(html, url) {
  const base = `<base href="${escapeAttribute(url)}">`;
  const head = html.match(/<head[^>]*>/i);
  if (head) {
    const index = head.index + head[0].length;
    return html.slice(0, index) + base + html.slice(index);
  }
  return base + html;
}

async function downloadWebsite(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'dummysite-controller/1.0 (DevOps with Kubernetes exercise)' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Website responded with HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_HTML_BYTES) {
    throw new Error(`Website is ${buffer.length} bytes, the limit is ${MAX_HTML_BYTES}`);
  }
  return addBaseTag(buffer.toString('utf8'), response.url || url);
}

function ownerReference(site) {
  return {
    apiVersion: 'stable.dwk/v1',
    kind: 'DummySite',
    name: site.metadata.name,
    uid: site.metadata.uid,
    controller: true,
  };
}

function childResources(site, html) {
  const namespace = site.metadata.namespace;
  const name = `${site.metadata.name}-dummysite`;
  const labels = { app: name, 'app.kubernetes.io/managed-by': FIELD_MANAGER, 'stable.dwk/dummysite': site.metadata.name };
  const ownerReferences = [ownerReference(site)];
  const checksum = crypto.createHash('sha256').update(html).digest('hex');

  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name, namespace, labels, ownerReferences },
    data: { 'index.html': html },
  };

  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, namespace, labels, ownerReferences },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels, annotations: { 'stable.dwk/html-sha256': checksum } },
        spec: {
          containers: [
            {
              name: 'web',
              image: SITE_IMAGE,
              ports: [{ name: 'http', containerPort: 80 }],
              volumeMounts: [{ name: 'html', mountPath: '/usr/share/nginx/html', readOnly: true }],
              readinessProbe: { httpGet: { path: '/', port: 'http' }, periodSeconds: 10 },
              resources: {
                requests: { cpu: '10m', memory: '16Mi' },
                limits: { cpu: '100m', memory: '64Mi' },
              },
            },
          ],
          volumes: [{ name: 'html', configMap: { name } }],
        },
      },
    },
  };

  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name, namespace, labels, ownerReferences },
    spec: {
      type: SITE_SERVICE_TYPE,
      selector: { app: name },
      ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }],
    },
  };

  return { name, namespace, configMap, deployment, service };
}

async function setStatus(site, status) {
  const path = `${GROUP_PATH}/namespaces/${site.metadata.namespace}/dummysites/${site.metadata.name}/status`;
  await api('PATCH', path, { status: { ...status, observedGeneration: site.metadata.generation } }, 'application/merge-patch+json');
}

function isUpToDate(site) {
  const status = site.status || {};
  return status.observedGeneration === site.metadata.generation && ['Ready', 'Failed'].includes(status.phase);
}

async function reconcile(site) {
  const { namespace, name: siteName } = site.metadata;
  if (site.metadata.deletionTimestamp || isUpToDate(site)) return;

  const url = site.spec.website_url;
  log('info', 'Reconciling DummySite', { namespace, name: siteName, url });

  try {
    const html = await downloadWebsite(url);
    const child = childResources(site, html);
    await apply(`/api/v1/namespaces/${namespace}/configmaps/${child.name}`, child.configMap);
    await apply(`/apis/apps/v1/namespaces/${namespace}/deployments/${child.name}`, child.deployment);
    await apply(`/api/v1/namespaces/${namespace}/services/${child.name}`, child.service);
    await setStatus(site, { phase: 'Ready', message: `Copied ${html.length} characters`, service: child.name });
    log('info', 'DummySite ready', { namespace, name: siteName, service: child.name });
  } catch (err) {
    log('error', 'DummySite failed', { namespace, name: siteName, error: err.message });
    await setStatus(site, { phase: 'Failed', message: err.message.slice(0, 500), service: '' }).catch((statusErr) =>
      log('error', 'Could not update status', { namespace, name: siteName, error: statusErr.message }),
    );
  }
}

let queue = Promise.resolve();

function enqueue(site) {
  queue = queue.then(() => reconcile(site)).catch((err) => log('error', 'Reconcile crashed', { error: err.message }));
}

function watch(resourceVersion) {
  return new Promise((resolve, reject) => {
    const path = `${GROUP_PATH}/dummysites?watch=true&allowWatchBookmarks=true&resourceVersion=${resourceVersion}`;
    const req = https.request(requestOptions('GET', path), (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Watch failed with HTTP ${res.statusCode}`));
      }
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type === 'ERROR') {
            req.destroy();
            return reject(new Error(`Watch error: ${event.object && event.object.message}`));
          }
          if (event.type === 'ADDED' || event.type === 'MODIFIED') {
            enqueue(event.object);
          } else if (event.type === 'DELETED') {
            log('info', 'DummySite deleted, Kubernetes removes its resources', {
              namespace: event.object.metadata.namespace,
              name: event.object.metadata.name,
            });
          }
        }
      });
      res.on('end', resolve);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

let watching = false;

async function run() {
  for (;;) {
    try {
      const list = await api('GET', `${GROUP_PATH}/dummysites`);
      log('info', 'Listed DummySites', { count: list.items.length });
      list.items.forEach(enqueue);
      watching = true;
      await watch(list.metadata.resourceVersion);
      log('info', 'Watch ended, restarting');
    } catch (err) {
      log('error', 'Watch loop error', { error: err.message });
      await sleep(5000);
    } finally {
      watching = false;
    }
  }
}

http
  .createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(watching ? 'watching\n' : 'starting\n');
    }
    res.writeHead(404);
    return res.end();
  })
  .listen(PORT, '0.0.0.0', () => log('info', 'dummysite-controller started', { port: PORT }));

run();

process.on('SIGTERM', () => process.exit(0));
