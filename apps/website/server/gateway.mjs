import { isIP } from 'node:net';
import { DEMO_IDS, DEFAULT_LIMITS, normalizeIp } from './config.mjs';

class GatewayError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function sendJson(response, status, data, { head = false, retryAfter } = {}) {
  if (response.destroyed || response.writableEnded) return;
  const bytes = Buffer.from(JSON.stringify(data));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
    ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}),
  });
  response.end(head ? undefined : bytes);
}

function reject(response, error) {
  sendJson(response, error.status || 502, {
    error: {
      code: error.code || 'UPSTREAM_UNAVAILABLE',
      message: error instanceof GatewayError ? error.message : '暂时无法连接云函数服务，请稍后重试。',
    },
  }, { retryAfter: error.retryAfter });
}

function clientIp(request, trustedProxies) {
  const peer = normalizeIp(request.socket.remoteAddress);
  // Only exact operator-configured peers are trusted. Walk a bounded proxy chain
  // from the closest peer; user-supplied leftmost entries cannot bypass limits.
  if (!trustedProxies.has(peer)) return peer || 'unknown';
  const raw = request.headers['x-forwarded-for'];
  if (typeof raw !== 'string' || raw.length > 1_024) return peer;
  const forwarded = raw.split(',').map(value => value.trim());
  if (forwarded.length > 16 || forwarded.some(value => !isIP(value))) return peer;
  let address = peer;
  for (let index = forwarded.length - 1; index >= 0 && trustedProxies.has(address); index--) {
    address = normalizeIp(forwarded[index]);
  }
  return address;
}

function allowedOrigin(request, config) {
  const origin = request.headers.origin;
  if (origin === undefined) return true; // CLI/server requests have no browser Origin.
  if (typeof origin !== 'string' || origin === 'null') return false;
  if (config.publicOrigin) return origin === config.publicOrigin;
  // For local development only. A public deployment must set its public origin;
  // forwarded Host/Proto headers never determine the browser origin policy.
  try {
    const host = request.headers.host;
    if (typeof host !== 'string' || /[\s,@/\\#?]/.test(host)) return false;
    const expected = new URL(`${request.socket.encrypted ? 'https' : 'http'}://${host}`);
    const hostname = expected.hostname.replace(/^\[|\]$/g, '');
    if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) return false;
    return origin === expected.origin;
  } catch { return false; }
}

function createRateLimiter(limits, now) {
  const clients = new Map();
  let total = { start: now(), count: 0 };
  return address => {
    const current = now();
    if (current - total.start >= limits.windowMs) {
      total = { start: current, count: 0 };
    }
    for (const [key, entry] of clients) {
      if (current - entry.start >= limits.windowMs) clients.delete(key);
    }
    let client = clients.get(address);
    const remaining = record => Math.max(1, Math.ceil((record.start + limits.windowMs - current) / 1_000));
    if (total.count >= limits.total) return remaining(total);
    if (!client && clients.size >= limits.trackedIps) return 60;
    if (!client) {
      client = { start: current, count: 0 };
      clients.set(address, client);
    }
    if (client.count >= limits.perIp) return remaining(client);
    total.count++;
    client.count++;
    return 0;
  };
}

function readJson(request, maximum, timeoutMs) {
  const contentType = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json' ||
      (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity')) {
    request.resume();
    throw new GatewayError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用未压缩的 application/json 请求。');
  }
  if (Number(request.headers['content-length'] || 0) > maximum) {
    request.resume();
    throw new GatewayError(413, 'REQUEST_TOO_LARGE', '示例请求不能超过 16 KiB。');
  }
  return new Promise((resolve, rejectPromise) => {
    let size = 0;
    const chunks = [];
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('aborted', onAborted);
      request.off('error', onAborted);
    };
    const fail = error => { cleanup(); request.resume(); rejectPromise(error); };
    const onData = chunk => {
      size += chunk.length;
      if (size > maximum) {
        fail(new GatewayError(413, 'REQUEST_TOO_LARGE', '示例请求不能超过 16 KiB。'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        resolve(JSON.parse(text));
      } catch {
        rejectPromise(new GatewayError(400, 'INVALID_JSON', '请求正文必须是有效的 UTF-8 JSON。'));
      }
    };
    const onAborted = () => fail(new GatewayError(400, 'REQUEST_ABORTED', '请求已中断。'));
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('aborted', onAborted);
    request.once('error', onAborted);
    timer = setTimeout(() => fail(new GatewayError(408, 'REQUEST_TIMEOUT', '请求正文接收超时。')), timeoutMs);
    timer.unref?.();
  });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateEvent(payload) {
  const invalid = () => new GatewayError(400, 'INVALID_EVENT', '请求格式应为 {"event":{"body":JSON,"query":{...}}}，query 值仅支持字符串、数字和布尔值。');
  if (!isRecord(payload) || Object.keys(payload).some(key => key !== 'event') ||
      !isRecord(payload.event) || Object.keys(payload.event).some(key => !['body', 'query'].includes(key))) {
    throw invalid();
  }
  const query = Object.hasOwn(payload.event, 'query') ? payload.event.query : {};
  if (!isRecord(query) || Object.keys(query).length > 64) throw invalid();
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key.length > 128 || !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value)) || String(value).length > 2_048) throw invalid();
    parameters.set(key, String(value));
  }
  if (parameters.toString().length > 4_096) throw invalid();
  return { body: payload.event.body ?? {}, parameters };
}

async function limitedResponse(upstream, maximum) {
  if (Number(upstream.headers.get('content-length') || 0) > maximum) {
    await upstream.body?.cancel();
    throw new GatewayError(502, 'UPSTREAM_RESPONSE_TOO_LARGE', '云函数返回内容超过演示上限。');
  }
  const chunks = [];
  let size = 0;
  if (upstream.body) {
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximum) {
          await reader.cancel();
          throw new GatewayError(502, 'UPSTREAM_RESPONSE_TOO_LARGE', '云函数返回内容超过演示上限。');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  const text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
  if (!text) return null;
  try { return JSON.parse(text); }
  catch {
    // Returned only as JSON text; it is never interpreted as markup by the server.
    return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  }
}

/** Fixed demo routes. Options exist for deterministic in-process boundary tests. */
export function createPlaygroundGateway(config, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const rateLimit = createRateLimiter(limits, now);
  let active = 0;
  return async (request, response, pathname) => {
    if (!pathname.startsWith('/api/playground/')) return false;
    if (pathname === '/api/playground/status') {
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.setHeader('allow', 'GET, HEAD');
        reject(response, new GatewayError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 GET。'));
      } else {
        sendJson(response, 200, { configured: config.configured, examples: DEMO_IDS }, { head: request.method === 'HEAD' });
      }
      return true;
    }
    const demoId = pathname.slice('/api/playground/'.length);
    if (!DEMO_IDS.includes(demoId)) {
      reject(response, new GatewayError(404, 'DEMO_NOT_FOUND', '没有这个演示函数。'));
      return true;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      reject(response, new GatewayError(405, 'METHOD_NOT_ALLOWED', '调用示例请使用 POST。'));
      return true;
    }
    let acquired = false;
    let timer;
    let controller;
    let timedOut = false;
    const disconnected = () => { if (!response.writableEnded) controller?.abort(); };
    try {
      if (!allowedOrigin(request, config)) throw new GatewayError(403, 'ORIGIN_NOT_ALLOWED', '此来源不能调用官网示例。');
      if (!config.configured) throw new GatewayError(503, 'DEMO_NOT_CONFIGURED', '官网真实云函数尚未配置，请联系站点维护者。');
      const retryAfter = rateLimit(clientIp(request, config.trustedProxies));
      if (retryAfter) throw new GatewayError(429, 'DEMO_RATE_LIMITED', '演示调用较频繁，请稍后重试。', retryAfter);
      if (active >= limits.concurrent) throw new GatewayError(503, 'DEMO_BUSY', '当前演示请求较多，请稍后重试。', 1);
      active++;
      acquired = true;
      const event = validateEvent(await readJson(request, limits.requestBytes, limits.timeoutMs));
      const upstreamUrl = new URL(`/t/${encodeURIComponent(config.tenantSlug)}/f/${encodeURIComponent(config.functions[demoId])}`, config.platformOrigin);
      upstreamUrl.search = event.parameters.toString();
      controller = new AbortController();
      response.once('close', disconnected);
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, limits.timeoutMs);
      timer.unref?.();
      const upstream = await fetchImpl(upstreamUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'authorization': `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
          'accept': 'application/json, text/plain;q=0.8',
        },
        body: JSON.stringify(event.body),
        signal: controller.signal,
      });
      if ([401, 403].includes(upstream.status)) {
        await upstream.body?.cancel();
        throw new GatewayError(502, 'UPSTREAM_AUTH_FAILED', '演示函数的服务端授权配置不可用，请联系站点维护者。');
      }
      if (upstream.status >= 300 && upstream.status <= 399) {
        await upstream.body?.cancel();
        throw new GatewayError(502, 'UPSTREAM_REDIRECT', '云函数服务返回了重定向，请检查服务端地址。');
      }
      const invocationId = upstream.headers.get('x-cloudfn-invocation-id');
      if (!invocationId || !/^[a-zA-Z0-9._:-]{1,200}$/.test(invocationId)) {
        await upstream.body?.cancel();
        throw new GatewayError(502, 'UPSTREAM_NOT_EXECUTED', '云函数服务没有返回可验证的调用编号。');
      }
      if (upstream.headers.get('x-cloudfn-response-source') === 'platform' ||
          upstream.headers.get('x-cloudfn-execution-state') === 'not_started') {
        await upstream.body?.cancel();
        throw new GatewayError(502, 'UPSTREAM_EXECUTION_FAILED', '云函数执行失败，请在控制台查看调用记录。');
      }
      const body = await limitedResponse(upstream, limits.responseBytes);
      const result = { source: 'cloud', statusCode: upstream.status, body, invocationId };
      // JSON encoding can expand text, so bound the actual gateway response too.
      if (Buffer.byteLength(JSON.stringify(result)) > limits.responseBytes) {
        throw new GatewayError(502, 'UPSTREAM_RESPONSE_TOO_LARGE', '云函数返回内容超过演示上限。');
      }
      sendJson(response, 200, result);
    } catch (error) {
      reject(response, timedOut ? new GatewayError(504, 'UPSTREAM_TIMEOUT', '云函数调用超时，请稍后重试。') : error);
    } finally {
      clearTimeout(timer);
      response.off('close', disconnected);
      if (acquired) active--;
      // Resume rejected bodies without retaining them. The HTTP server also has
      // request/header deadlines to prevent incomplete uploads holding a socket.
      if (!request.complete) request.resume();
    }
    return true;
  };
}
