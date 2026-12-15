import assert from 'node:assert/strict';
import test from 'node:test';
import { examples } from '../src/assets/demo-functions.js';
import {
  invokeExample, parseEventInput, validateEvent, PlaygroundError,
  MAX_EVENT_BYTES, REQUEST_TIMEOUT_MS
} from '../src/assets/playground-client.js';

const cloudResponse = (overrides = {}) => ({
  source: 'cloud', statusCode: 200,
  body: { message: 'Hello, CloudFn!' }, invocationId: 'inv_test_platform',
  ...overrides
});

test('cloud execution uses a fixed same-origin endpoint without browser credentials', async (t) => {
  let request;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, options };
    return Response.json(cloudResponse());
  });
  const event = { body: { name: 'CloudFn' }, query: { language: 'zh', count: 2, enabled: true } };
  const result = await invokeExample('hello', event);
  assert.equal(request.url, '/api/playground/hello');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.cache, 'no-store');
  assert.deepEqual(JSON.parse(request.options.body), { event });
  assert.equal(result.invocationId, 'inv_test_platform');
  assert.equal(result.source, 'cloud');
});

test('function validation status is retained separately from gateway HTTP success', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(cloudResponse({
    statusCode: 422, body: { valid: false, errors: ['邮箱格式不正确'] }
  })));
  const result = await invokeExample('validate', { body: { name: 'Developer', email: 'invalid' } });
  assert.equal(result.statusCode, 422);
  assert.deepEqual(result.body, { valid: false, errors: ['邮箱格式不正确'] });
});

test('unconfigured cloud services return an error and never fall back to local success', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'DEMO_NOT_CONFIGURED', message: '请配置真实云函数网关。' }
  }, { status: 503 }));
  await assert.rejects(invokeExample('hello', { body: { name: 'Developer' } }), (error) => {
    assert.ok(error instanceof PlaygroundError);
    assert.equal(error.code, 'DEMO_NOT_CONFIGURED');
    assert.equal(error.kind, 'cloud');
    assert.equal(error.message, '请配置真实云函数网关。');
    return true;
  });
});

test('network failure and invalid JSON remain visible cloud errors', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network failed'); });
  await assert.rejects(invokeExample('hello', examples.hello.input), { code: 'CLOUD_UNREACHABLE' });
  mock.mock.mockImplementation(async () => new Response('<!doctype html><title>Not configured</title>'));
  await assert.rejects(invokeExample('hello', examples.hello.input), { code: 'INVALID_RESPONSE' });
});

test('cloud success requires a platform invocation ID and cloud source marker', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(cloudResponse({ invocationId: null })));
  for (const overrides of [
    { invocationId: null }, { invocationId: '' }, { invocationId: '   ' },
    { source: 'local' }, { statusCode: 0 }, { statusCode: '200' }
  ]) {
    mock.mock.mockImplementation(async () => Response.json(cloudResponse(overrides)));
    await assert.rejects(invokeExample('hello', examples.hello.input), { code: 'INVALID_RESPONSE' });
  }
});

test('explicit local mode executes the fixed examples without a request', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => assert.fail('Local mode must not send a request'));
  const hello = await invokeExample('hello', { body: { name: 'Local' } }, { mode: 'local' });
  assert.deepEqual(hello, { source: 'local', statusCode: 200, body: { message: 'Hello, Local!' }, invocationId: null });
  const transform = await invokeExample('transform', examples.transform.input, { mode: 'local' });
  assert.deepEqual(transform.body, { items: [{ id: 1, name: 'Coffee', price: 18 }, { id: 2, name: 'Book', price: 42 }], count: 2 });
  const validate = await invokeExample('validate', { body: { name: '', email: 'bad' } }, { mode: 'local' });
  assert.equal(validate.statusCode, 422);
  assert.equal(validate.body.errors.length, 2);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('event validation requires body/query and scalar query values', () => {
  for (const text of ['{', 'null', '[]', '{}', '{"name":"Developer"}', '{"body":{},"code":"handler()"}']) {
    assert.throws(() => parseEventInput(text), { code: 'INVALID_EVENT', kind: 'input' });
  }
  for (const query of [null, [], 'name', { nested: {} }, { values: [] }, { empty: null }, { infinite: Infinity }, { nan: NaN }]) {
    assert.throws(() => validateEvent({ query }), { code: 'INVALID_EVENT' });
  }
  assert.deepEqual(parseEventInput('{"query":{"name":"Developer","n":2,"enabled":true}}'), {
    query: { name: 'Developer', n: 2, enabled: true }
  });
});

test('the 16 KiB request budget includes the event envelope and UTF-8 bytes', () => {
  const overhead = Buffer.byteLength(JSON.stringify({ event: { body: { padding: '' } } }));
  const event = { body: { padding: 'a'.repeat(MAX_EVENT_BYTES - overhead) } };
  assert.equal(Buffer.byteLength(JSON.stringify({ event })), MAX_EVENT_BYTES);
  assert.equal(validateEvent(event), event);
  event.body.padding += 'a';
  assert.throws(() => validateEvent(event), { code: 'INVALID_EVENT' });
  assert.throws(() => parseEventInput(JSON.stringify({ body: { padding: '中'.repeat(MAX_EVENT_BYTES / 2) } })), { code: 'INVALID_EVENT' });
});

test('unknown example names and invalid input never initiate cloud requests', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => assert.fail('Rejected input must not reach fetch'));
  for (const key of ['custom', '../hello', '__proto__']) {
    await assert.rejects(invokeExample(key, examples.hello.input), { code: 'INVALID_EVENT' });
  }
  await assert.rejects(invokeExample('hello', { headers: { authorization: 'anything' } }), { code: 'INVALID_EVENT' });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('timed-out requests abort and return a distinct timeout error', async (t) => {
  const originalSetTimeout = globalThis.setTimeout;
  let deadline;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    deadline = delay;
    return originalSetTimeout(callback, 1);
  });
  let requestSignal;
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_resolve, reject) => {
    requestSignal = signal;
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  await assert.rejects(invokeExample('hello', examples.hello.input), { code: 'CLOUD_TIMEOUT' });
  assert.equal(deadline, REQUEST_TIMEOUT_MS);
  assert.equal(requestSignal.aborted, true);
});
