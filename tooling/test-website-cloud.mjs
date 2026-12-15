// Real HTTP integration: Node platform + SQLite + QuickJS, no mocked upstream.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer as createProbe } from 'node:net';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { initWebsiteDemo } from './init-website-demo.mjs';
import { createWebsiteServer } from '../apps/website/server/index.mjs';
import { readWebsiteConfig } from '../apps/website/server/config.mjs';
import { examples } from '../apps/website/src/assets/demo-functions.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const platformDir = path.join(root, 'apps/platform');
const directory = await mkdtemp(path.join(tmpdir(), 'cloudfn-website-e2e-'));
const admin = randomBytes(32).toString('hex');
const checks = [];
let child, website;
async function freePort() {
  const probe = createProbe();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
const platformPort = await freePort();
const websitePort = await freePort();
const platformUrl = 'http://127.0.0.1:' + platformPort;
const websiteUrl = 'http://127.0.0.1:' + websitePort;
const envFile = path.join(directory, 'website.env');
const initOptions = { platformUrl, publicOrigin: websiteUrl, adminToken: admin, envFile };
async function api(route, { method = 'GET', body, token = admin } = {}) {
  return fetch(platformUrl + route, { method, redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function jsonApi(route, options = {}, expected = 200) {
  const response = await api(route, options);
  assert.equal(response.status, expected, route);
  return response.json();
}
async function invoke(id, event) {
  const response = await fetch(websiteUrl + '/api/playground/' + id, { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', origin: websiteUrl }, body: JSON.stringify({ event }) });
  assert.equal(response.status, 200, 'website gateway HTTP status');
  const result = await response.json();
  assert.equal(result.source, 'cloud');
  assert.match(result.invocationId, /^[a-f0-9-]{36}$/);
  return result;
}
async function stop() {
  if (website) {
    website.closeAllConnections();
    await new Promise(resolve => website.close(resolve));
    website = null;
  }
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
    await exited;
    clearTimeout(timer);
  }
  await rm(directory, { recursive: true, force: true });
}

try {
  await stat(path.join(platformDir, 'selfhost-dist/index.html'));
  await stat(path.join(platformDir, 'sandbox-dist/sandbox-worker.mjs')).catch(async () => {
    // Different platform bundler versions keep .js rather than .mjs.
    await stat(path.join(platformDir, 'sandbox-dist'));
  });
  child = spawn(process.execPath, ['--import', 'tsx', 'deploy/server.ts'], {
    cwd: platformDir, env: { ...process.env, NODE_ENV: 'production', ADMIN_TOKEN: admin, HOST: '127.0.0.1', PORT: String(platformPort),
      PUBLIC_ORIGIN: platformUrl, DB_PATH: path.join(directory, 'platform.sqlite'), FILES_DIR: path.join(directory, 'files') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Platform readiness timeout')), 25000);
    child.stdout.on('data', value => { output = (output + String(value)).slice(-6000); if (output.includes('is listening')) { clearTimeout(timeout); resolve(); } });
    child.stderr.on('data', value => { output = (output + String(value)).slice(-6000); });
    child.once('exit', code => { clearTimeout(timeout); reject(new Error('Platform exited: ' + code + '\n' + output)); });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
  });
  const first = await initWebsiteDemo(initOptions);
  assert.equal(first.reused, false);
  assert.equal(first.functionIds.length, 3);
  assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  const tenantRoot = '/api/tenants/' + first.tenantId;
  const initialKey = parseEnv(await readFile(envFile, 'utf8')).CLOUDFN_DEMO_API_KEY;
  const again = await initWebsiteDemo(initOptions);
  assert.equal(again.reused, true);
  assert.equal(again.keyId, first.keyId);
  assert.equal((await jsonApi(tenantRoot + '/keys')).keys.length, 1);
  checks.push('initializer publishes three fixed functions, stores mode 0600, and reuses one restricted key');

  // A replaced secret must never pass using metadata for a different, narrow key.
  const validFile = await readFile(envFile, 'utf8');
  await writeFile(envFile, validFile.replace(initialKey, admin));
  await assert.rejects(initWebsiteDemo(initOptions), /密钥与元数据不一致/);
  await writeFile(envFile, validFile.replace('WEBSITE_PORT="8080"', 'WEBSITE_PORT="8181"'));
  const rotated = await initWebsiteDemo({ ...initOptions, rotateKey: true });
  assert.notEqual(rotated.keyId, first.keyId);
  assert.equal(parseEnv(await readFile(envFile, 'utf8')).WEBSITE_PORT, '8181');
  assert.equal((await api('/t/website-demo/f/website-demo-hello', { token: initialKey })).status, 401);
  await jsonApi(tenantRoot + '/keys/' + rotated.keyId, { method: 'DELETE' });
  await initWebsiteDemo({ ...initOptions, rotateKey: true });
  checks.push('rotation rejects secret tampering, keeps custom listener settings and recovers a revoked old key');

  const environment = parseEnv(await readFile(envFile, 'utf8'));
  const invocationKey = environment.CLOUDFN_DEMO_API_KEY;
  assert.equal((await api('/t/website-demo/f/website-demo-hello', { token: '' })).status, 401);
  assert.equal((await api(tenantRoot + '/keys', { token: invocationKey })).status, 403);
  assert.equal((await api(tenantRoot + '/functions/' + first.functionIds[0] + '/invoke?environment=test', { token: invocationKey })).status, 403);
  const outsider = (await jsonApi(tenantRoot + '/functions', { method: 'POST', body: { name: 'unlisted-demo', template: 'hello' } }, 201)).function;
  await jsonApi(tenantRoot + '/functions/' + outsider.id + '/publish', { method: 'POST', body: {} }, 201);
  assert.equal((await api('/t/website-demo/f/unlisted-demo', { token: invocationKey })).status, 404);
  checks.push('anonymous invocation, key administration, test environment and unlisted functions are denied');

  const keyFile = path.join(directory, 'api-key');
  const keyFileOptions = { platformUrl, publicOrigin: websiteUrl, adminToken: admin, keyFile };
  await initWebsiteDemo(keyFileOptions);
  assert.equal((await initWebsiteDemo(keyFileOptions)).reused, true);
  const fileConfig = readWebsiteConfig({ CLOUDFN_PLATFORM_URL: platformUrl, CLOUDFN_DEMO_TENANT_SLUG: 'website-demo',
    CLOUDFN_DEMO_API_KEY_FILE: keyFile, WEBSITE_PUBLIC_ORIGIN: websiteUrl });
  assert.equal(fileConfig.configured, true);
  checks.push('atomic JSON secret file from the Compose initializer is accepted and reusable');

  const config = readWebsiteConfig({ ...environment, WEBSITE_PORT: String(websitePort), WEBSITE_PUBLIC_ORIGIN: websiteUrl });
  website = createWebsiteServer({ config });
  await new Promise((resolve, reject) => { website.once('error', reject); website.listen(websitePort, '127.0.0.1', resolve); });
  const home = await fetch(websiteUrl);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /connect-src 'self'/);
  const html = await home.text();
  assert.ok(html.includes('hero-form') && html.includes('execution-mode'));
  assert.ok(!html.includes(invocationKey) && !html.includes(admin));
  const status = await (await fetch(websiteUrl + '/api/playground/status')).json();
  assert.deepEqual(status, { configured: true, examples: ['hello', 'transform', 'validate'] });
  const results = [];
  for (const id of ['hello', 'transform', 'validate']) {
    const result = await invoke(id, examples[id].input);
    const expected = await examples[id].handler(examples[id].input);
    assert.equal(result.statusCode, expected.statusCode);
    assert.deepEqual(result.body, expected.body);
    results.push({ example: id, statusCode: result.statusCode, invocationId: result.invocationId });
  }
  const query = await invoke('hello', { body: { name: 'Body' }, query: { name: 'Query' } });
  assert.equal(query.body.message, 'Hello, Query!');
  const invalid = await invoke('validate', { body: { name: '', email: 'invalid' } });
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.body.valid, false);
  const logs = (await jsonApi(tenantRoot + '/logs')).logs;
  for (const result of results) assert.ok(logs.some(log => log.id === result.invocationId && log.trigger === 'http' && log.status === 'success'));
  checks.push('homepage gateway executes all three published QuickJS functions and their IDs match persisted platform logs');
  checks.push('query parameters and actual function HTTP 422 survive the complete gateway path');
  for (const resource of ['/deployment/.env', '/site.config.json', '/server/index.mjs', '/missing-page']) {
    assert.equal((await fetch(websiteUrl + resource)).status, 404);
  }
  const crossOrigin = await fetch(websiteUrl + '/api/playground/hello', { method: 'POST',
    headers: { origin: 'https://unrelated.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ event: { body: {} } }) });
  assert.equal(crossOrigin.status, 403);
  checks.push('private files are inaccessible and foreign browser origins are rejected');
  console.log(JSON.stringify({ result: 'PASS', backend: 'real selfhost platform / SQLite / QuickJS', checks, calls: results }, null, 2));

  if (process.argv.includes('--serve')) {
    // Browser QA must use the managed preview server; keep only its backend here.
    website.closeAllConnections();
    await new Promise(resolve => website.close(resolve));
    website = null;
    const qaIndex = process.argv.indexOf('--qa-env-file');
    if (qaIndex !== -1 && process.argv[qaIndex + 1]) {
      const qaPath = path.resolve(process.argv[qaIndex + 1]);
      await writeFile(qaPath, await readFile(envFile), { mode: 0o600, flag: 'wx' });
      console.log('Private QA environment saved; not part of the deployment archive.');
    }
    console.log('QA backend ready at ' + platformUrl + '. Use managed preview for the website. Stop with SIGTERM/SIGINT.');
    await new Promise(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
  }
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
} finally { await stop(); }
