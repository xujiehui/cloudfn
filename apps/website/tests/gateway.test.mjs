import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readWebsiteConfig } from '../server/config.mjs';
import { createWebsiteServer } from '../server/index.mjs';

// These are gateway protocol/boundary tests against a local mock upstream.
// Real published CloudFn execution is verified separately by the platform E2E.
const PRIVATE_KEY = 'cfk_test_server_only_key_do_not_expose';
const BASE_ENV = {
  CLOUDFN_PLATFORM_URL: 'http://127.0.0.1:3000',
  CLOUDFN_DEMO_TENANT_SLUG: 'public-demo',
  CLOUDFN_DEMO_API_KEY: PRIVATE_KEY,
  WEBSITE_PUBLIC_ORIGIN: 'https://cloudfn.cn',
};

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function website(t, overrides = {}, dependencies = {}) {
  const config = { ...readWebsiteConfig(BASE_ENV), ...overrides };
  return listen(t, createWebsiteServer({ config, ...dependencies }));
}

function post(base, payload = { event: { body: { name: 'CloudFn' } } }, headers = {}, id = 'hello') {
  return fetch(`${base}/api/playground/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

function cloudResponse(body = { ok: true }, status = 200, extraHeaders = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-cloudfn-invocation-id': 'inv_boundary_001',
      'x-cloudfn-response-source': 'function',
      ...extraHeaders,
    },
  });
}

test('configuration supports operator secret file, validates origins and fails closed', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudfn-gateway-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = path.join(directory, 'demo-key');
  await writeFile(secret, `${PRIVATE_KEY}\n`, { mode: 0o600 });
  const config = readWebsiteConfig({ ...BASE_ENV, CLOUDFN_DEMO_API_KEY: '', CLOUDFN_DEMO_API_KEY_FILE: secret, PORT: '9010' });
  assert.equal(config.apiKey, PRIVATE_KEY);
  assert.equal(config.port, 9010);
  assert.equal(config.configured, true);
  await writeFile(secret, JSON.stringify({ format: 'cloudfn-website-demo-secret-v1', apiKey: PRIVATE_KEY, metadata: { privateTenant: 'never-public' } }));
  const envelopeConfig = readWebsiteConfig({ CLOUDFN_DEMO_API_KEY_FILE: secret });
  assert.equal(envelopeConfig.apiKey, PRIVATE_KEY);
  assert.equal(Object.hasOwn(envelopeConfig, 'metadata'), false);
  assert.equal(JSON.stringify(envelopeConfig).includes('never-public'), false);
  for (const invalid of [
    { format: 'unknown', apiKey: PRIVATE_KEY, metadata: {} },
    { format: 'cloudfn-website-demo-secret-v1', apiKey: 123, metadata: {} },
    { format: 'cloudfn-website-demo-secret-v1', apiKey: PRIVATE_KEY, metadata: [] },
    { format: 'cloudfn-website-demo-secret-v1', apiKey: PRIVATE_KEY, metadata: {}, extra: true },
    { format: 'cloudfn-website-demo-secret-v1', apiKey: PRIVATE_KEY },
  ]) {
    await writeFile(secret, JSON.stringify(invalid));
    assert.throws(() => readWebsiteConfig({ CLOUDFN_DEMO_API_KEY_FILE: secret }), /无法读取/);
  }
  await writeFile(secret, PRIVATE_KEY);
  assert.equal(readWebsiteConfig({ PORT: '9010', WEBSITE_PORT: '8081' }).port, 8081);
  assert.throws(() => readWebsiteConfig({ ...BASE_ENV, CLOUDFN_DEMO_API_KEY_FILE: secret }), /只能配置其中一项/);
  assert.throws(() => readWebsiteConfig({ CLOUDFN_DEMO_API_KEY_FILE: path.join(directory, 'missing') }), /无法读取/);
  await writeFile(secret, '');
  assert.throws(() => readWebsiteConfig({ CLOUDFN_DEMO_API_KEY_FILE: secret }), /无法读取/);
  for (const value of ['https://user:pass@example.com', 'https://example.com/api', 'file:///tmp/key', 'https://example.com?key=secret']) {
    assert.throws(() => readWebsiteConfig({ CLOUDFN_PLATFORM_URL: value }), /CLOUDFN_PLATFORM_URL/);
  }
  assert.throws(() => readWebsiteConfig({ WEBSITE_TRUSTED_PROXY_IPS: '*' }), /具体 IP/);
  assert.throws(() => readWebsiteConfig({ CLOUDFN_DEMO_HELLO_FUNCTION: '../arbitrary' }), /CLOUDFN_DEMO_HELLO_FUNCTION/);
});

test('status exposes only readiness and fixed IDs; missing config never simulates a cloud call', async t => {
  let invoked = false;
  const base = await website(t, readWebsiteConfig({}), { fetchImpl: async () => { invoked = true; return cloudResponse(); } });
  const status = await fetch(`${base}/api/playground/status`);
  assert.deepEqual(await status.json(), { configured: false, examples: ['hello', 'transform', 'validate'] });
  const response = await post(base);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'DEMO_NOT_CONFIGURED');
  assert.equal(invoked, false);
  assert.equal((await fetch(`${base}/api/playground/status`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${base}/api/playground/status`, { method: 'POST' })).status, 405);
});

test('real HTTP proxy sends only its own credentials and passes actual invocation/status/body', async t => {
  const seen = [];
  const upstream = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ url: request.url, headers: request.headers, method: request.method, body: JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(201, { 'content-type': 'application/json', 'x-cloudfn-invocation-id': 'inv_actual_http', 'x-cloudfn-response-source': 'function' });
    response.end(JSON.stringify({ greeting: '你好，CloudFn' }));
  }));
  const base = await website(t, { platformOrigin: upstream });
  const response = await post(base, { event: { body: { name: 'CloudFn' }, query: { count: 3, active: false, q: 'hello world' } } }, {
    origin: 'https://cloudfn.cn', cookie: 'session=browser-secret', authorization: 'Bearer browser-token',
    'x-forwarded-host': 'evil.example', 'x-client-secret': 'must-not-forward',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { source: 'cloud', statusCode: 201, body: { greeting: '你好，CloudFn' }, invocationId: 'inv_actual_http' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/t/public-demo/f/website-demo-hello?count=3&active=false&q=hello+world');
  assert.equal(seen[0].method, 'POST');
  assert.deepEqual(seen[0].body, { name: 'CloudFn' });
  assert.equal(seen[0].headers.authorization, `Bearer ${PRIVATE_KEY}`);
  for (const header of ['cookie', 'origin', 'x-forwarded-host', 'x-client-secret']) assert.equal(seen[0].headers[header], undefined);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
});

test('fixed IDs, strict event shape, method and browser-origin checks reject unsafe input', async t => {
  let calls = 0;
  const base = await website(t, {}, { fetchImpl: async () => { calls++; return cloudResponse(); } });
  assert.equal((await post(base, { event: {} }, {}, 'anything')).status, 404);
  assert.equal((await fetch(`${base}/api/playground/hello`)).status, 405);
  for (const origin of ['https://evil.example', 'null', 'https://cloudfn.cn.evil.example', 'http://cloudfn.cn']) {
    const response = await post(base, { event: {} }, { origin });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'ORIGIN_NOT_ALLOWED');
  }
  for (const payload of [null, [], {}, { event: [] }, { event: {}, url: 'http://evil.example' },
    { event: { code: 'danger()' } }, { event: { headers: { authorization: 'anything' } } },
    { event: { query: { nested: {} } } }, { event: { query: [] } }, { event: { query: null } }, { event: { query: { nil: null } } }]) {
    const response = await post(base, payload);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_EVENT');
  }
  assert.equal(calls, 0);
});

test('local development accepts only the exact local origin when public origin is unset', async t => {
  const base = await website(t, { publicOrigin: '' }, { fetchImpl: async () => cloudResponse() });
  assert.equal((await post(base, { event: {} }, { origin: base })).status, 200);
  assert.equal((await post(base, { event: {} }, { origin: 'https://cloudfn.cn', 'x-forwarded-host': 'cloudfn.cn', 'x-forwarded-proto': 'https' })).status, 403);
  assert.equal((await post(base)).status, 200); // No-Origin CLI requests are supported.
});

test('function business errors retain execution evidence, platform/auth/redirect failures do not', async t => {
  let upstream = cloudResponse({ error: '参数不正确' }, 400);
  const base = await website(t, {}, { fetchImpl: async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return upstream;
  } });
  const business = await post(base);
  assert.equal(business.status, 200);
  assert.deepEqual(await business.json(), { source: 'cloud', statusCode: 400, body: { error: '参数不正确' }, invocationId: 'inv_boundary_001' });
  const cases = [
    [cloudResponse({ secret: PRIVATE_KEY }, 401), 'UPSTREAM_AUTH_FAILED'],
    [cloudResponse({ secret: PRIVATE_KEY }, 403), 'UPSTREAM_AUTH_FAILED'],
    [cloudResponse('redirect', 302, { location: 'https://evil.example' }), 'UPSTREAM_REDIRECT'],
    [new Response(JSON.stringify({ secret: PRIVATE_KEY }), { status: 200 }), 'UPSTREAM_NOT_EXECUTED'],
    [cloudResponse({ secret: PRIVATE_KEY }, 500, { 'x-cloudfn-response-source': 'platform' }), 'UPSTREAM_EXECUTION_FAILED'],
    [cloudResponse({ secret: PRIVATE_KEY }, 503, { 'x-cloudfn-execution-state': 'not_started' }), 'UPSTREAM_EXECUTION_FAILED'],
  ];
  for (const [fixture, code] of cases) {
    upstream = fixture;
    const response = await post(base);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.equal(JSON.parse(text).error.code, code);
    assert.equal(text.includes(PRIVATE_KEY), false);
    assert.equal(text.includes('"source":"cloud"'), false);
  }
});

test('JSON syntax, encoding, Content-Type and both known/chunked request-size bounds', async t => {
  let calls = 0;
  const base = await website(t, {}, { fetchImpl: async () => { calls++; return cloudResponse(); } });
  for (const [body, headers, status, code] of [
    ['{bad', { 'content-type': 'application/json' }, 400, 'INVALID_JSON'],
    [Buffer.from([0xff]), { 'content-type': 'application/json' }, 400, 'INVALID_JSON'],
    ['{}', { 'content-type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['{}', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['x'.repeat(16 * 1024 + 1), { 'content-type': 'application/json' }, 413, 'REQUEST_TOO_LARGE'],
  ]) {
    const response = await fetch(`${base}/api/playground/hello`, { method: 'POST', headers, body });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  const chunked = await new Promise((resolve, reject) => {
    const request = httpRequest(`${base}/api/playground/hello`, { method: 'POST', headers: { 'content-type': 'application/json' } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks)) }));
    });
    request.on('error', reject);
    request.write('x'.repeat(9 * 1024));
    request.end('x'.repeat(9 * 1024));
  });
  assert.equal(chunked.status, 413);
  assert.equal(chunked.data.error.code, 'REQUEST_TOO_LARGE');
  assert.equal(calls, 0);
});

test('upstream body limits cover content-length, streamed bytes and JSON envelope growth', async t => {
  let upstream;
  const base = await website(t, { limits: { responseBytes: 256 } }, { fetchImpl: async () => upstream });
  for (const fixture of [
    cloudResponse('x', 200, { 'content-length': '999' }),
    cloudResponse('x'.repeat(257)),
    cloudResponse('"'.repeat(130), 200, { 'content-type': 'text/plain' }),
  ]) {
    upstream = fixture;
    const response = await post(base);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'UPSTREAM_RESPONSE_TOO_LARGE');
  }
  upstream = cloudResponse('safe\x00 text', 200, { 'content-type': 'text/plain' });
  assert.equal((await (await post(base)).json()).body, 'safe text');
});

test('timeout aborts the request and connection errors expose no credentials or upstream URL', async t => {
  let aborted = false;
  const base = await website(t, { limits: { timeoutMs: 30 } }, { fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error(PRIVATE_KEY)); }, { once: true });
  }) });
  const response = await post(base);
  assert.equal(response.status, 504);
  const text = await response.text();
  assert.equal(JSON.parse(text).error.code, 'UPSTREAM_TIMEOUT');
  assert.equal(text.includes(PRIVATE_KEY), false);
  assert.equal(aborted, true);
  const broken = await website(t, {}, { fetchImpl: async () => { throw new Error(`failed http://127.0.0.1:3000 ${PRIVATE_KEY}`); } });
  const unavailable = await post(broken);
  assert.equal(unavailable.status, 502);
  const unavailableText = await unavailable.text();
  assert.equal(JSON.parse(unavailableText).error.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(unavailableText.includes(PRIVATE_KEY), false);
  assert.equal(unavailableText.includes('127.0.0.1:3000'), false);
});

test('concurrency cap returns retryable busy and releases its slot after completion', async t => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const base = await website(t, { limits: { concurrent: 1 } }, { fetchImpl: async () => {
    entered();
    return new Promise(resolve => { release = () => resolve(cloudResponse()); });
  } });
  const pending = post(base);
  await started;
  const busy = await post(base);
  assert.equal(busy.status, 503);
  assert.equal((await busy.json()).error.code, 'DEMO_BUSY');
  assert.equal(busy.headers.get('retry-after'), '1');
  release();
  assert.equal((await pending).status, 200);
});

test('IP limits ignore spoofed forwarded headers, reset, and have bounded tracking', async t => {
  let currentTime = 1_000;
  const base = await website(t, { limits: { perIp: 2 } }, { fetchImpl: async () => cloudResponse(), now: () => currentTime });
  assert.equal((await post(base, { event: {} }, { 'x-forwarded-for': '198.51.100.1' })).status, 200);
  assert.equal((await post(base, { event: {} }, { 'x-forwarded-for': '198.51.100.2' })).status, 200);
  const limited = await post(base, { event: {} }, { 'x-forwarded-for': '198.51.100.3' });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'DEMO_RATE_LIMITED');
  assert.equal(limited.headers.get('retry-after'), '60');
  currentTime += 60_001;
  assert.equal((await post(base)).status, 200);

  const trusted = await website(t, { trustedProxies: new Set(['127.0.0.1']), limits: { perIp: 10, total: 2, trackedIps: 2 } }, { fetchImpl: async () => cloudResponse() });
  for (const ip of ['198.51.100.1', '198.51.100.2']) assert.equal((await post(trusted, { event: {} }, { 'x-forwarded-for': ip })).status, 200);
  assert.equal((await post(trusted, { event: {} }, { 'x-forwarded-for': '198.51.100.3' })).status, 429);
  const bounded = await website(t, { trustedProxies: new Set(['127.0.0.1']), limits: { trackedIps: 1 } }, { fetchImpl: async () => cloudResponse() });
  assert.equal((await post(bounded, { event: {} }, { 'x-forwarded-for': '198.51.100.1' })).status, 200);
  assert.equal((await post(bounded, { event: {} }, { 'x-forwarded-for': '198.51.100.2' })).status, 429);
});

test('static serving has true 404s, correct HEAD/MIME, CSP, and no source/secret/symlink escape', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudfn-gateway-static-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'dist');
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'index.html'), '<h1>CloudFn</h1>');
  await writeFile(path.join(root, '404.html'), '<h1>Missing</h1>');
  await writeFile(path.join(root, 'assets', 'app.js'), 'export const demo = true;');
  await writeFile(path.join(root, '.env'), PRIVATE_KEY);
  await writeFile(path.join(root, 'site.config.json'), PRIVATE_KEY);
  await writeFile(path.join(root, 'src', 'secret.js'), PRIVATE_KEY);
  await writeFile(path.join(directory, 'private.js'), PRIVATE_KEY);
  await symlink(path.join(directory, 'private.js'), path.join(root, 'assets', 'outside.js'));
  await symlink(path.join(root, '.env'), path.join(root, 'assets', 'hidden.js'));
  const base = await website(t, { staticRoot: root });
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.equal(await home.text(), '<h1>CloudFn</h1>');
  const head = await fetch(`${base}/assets/app.js`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /^text\/javascript/);
  assert.equal(await head.text(), '');
  assert.match(head.headers.get('content-security-policy'), /connect-src 'self'/);
  for (const suffix of ['/missing', '/.env', '/site.config.json', '/src/secret.js', '/assets/outside.js', '/assets/hidden.js', '/%2eenv', '/assets/app.js.map', '/server/index.mjs', '/api/unknown']) {
    const response = await fetch(base + suffix);
    assert.equal(response.status, 404, suffix);
    assert.equal((await response.text()).includes(PRIVATE_KEY), false);
  }
  assert.equal((await fetch(`${base}/%00`)).status, 400);
  assert.equal((await fetch(`${base}/`, { method: 'POST', body: 'x' })).status, 405);
});
