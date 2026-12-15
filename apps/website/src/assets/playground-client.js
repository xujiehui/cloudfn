import { examples } from './demo-functions.js';

const endpoints = Object.freeze({
  hello: '/api/playground/hello',
  transform: '/api/playground/transform',
  validate: '/api/playground/validate'
});
export const REQUEST_TIMEOUT_MS = 15000;
export const MAX_EVENT_BYTES = 16 * 1024;

export class PlaygroundError extends Error {
  constructor(message, code = 'CLOUD_ERROR', kind = 'cloud') {
    super(message);
    this.name = 'PlaygroundError';
    this.code = code;
    this.kind = kind;
  }
}

function inputError(message) {
  return new PlaygroundError(message, 'INVALID_EVENT', 'input');
}

export function validateEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw inputError('请求输入必须是 JSON 对象，例如 { "body": { "name": "Developer" } }。');
  }
  if (!Object.hasOwn(event, 'body') && !Object.hasOwn(event, 'query')) {
    throw inputError('请使用 body 或 query 包装函数输入，例如 { "body": { "name": "Developer" } }。');
  }
  if (Object.keys(event).some(key => key !== 'body' && key !== 'query')) {
    throw inputError('示例输入仅支持 body 和 query；函数代码及调用地址由服务器固定配置。');
  }
  if (Object.hasOwn(event, 'query')) {
    if (!event.query || typeof event.query !== 'object' || Array.isArray(event.query)) {
      throw inputError('query 必须是 JSON 对象，例如 { "query": { "name": "Developer" } }。');
    }
    if (Object.values(event.query).some(value => !['string', 'number', 'boolean'].includes(typeof value)
      || (typeof value === 'number' && !Number.isFinite(value)))) {
      throw inputError('query 中的值只能是字符串、有限数字或布尔值。');
    }
  }
  if (new TextEncoder().encode(JSON.stringify({ event })).length > MAX_EVENT_BYTES) {
    throw inputError('示例请求（含 event 封装）请控制在 16 KiB 以内。');
  }
  return event;
}

export function parseEventInput(text) {
  if (new TextEncoder().encode(text).length > MAX_EVENT_BYTES) {
    throw inputError('示例输入请控制在 16 KiB 以内。');
  }
  let event;
  try { event = JSON.parse(text); }
  catch { throw inputError('JSON 格式不正确，请检查引号、逗号和括号。'); }
  return validateEvent(event);
}

export async function invokeExample(key, event, { mode = 'cloud', signal } = {}) {
  if (!Object.hasOwn(endpoints, key)) throw inputError('请选择一个可用的固定示例。');
  validateEvent(event);
  if (mode === 'local') {
    const result = await examples[key].handler(event);
    return { source: 'local', ...result, invocationId: null };
  }
  if (mode !== 'cloud') throw inputError('请选择云端运行或本地示例。');

  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoints[key], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({ event })
    });
    let result;
    try { result = await response.json(); }
    catch {
      if (controller.signal.aborted) throw new Error('aborted');
      throw new PlaygroundError('云端服务未返回有效 JSON。请检查示例网关配置，或进入控制台运行函数。', 'INVALID_RESPONSE');
    }
    if (!response.ok) {
      const message = typeof result?.error?.message === 'string' && result.error.message
        ? result.error.message : '云端调用失败，请稍后重试或进入控制台检查函数。';
      const code = typeof result?.error?.code === 'string' && result.error.code
        ? result.error.code : 'HTTP_' + response.status;
      throw new PlaygroundError(message, code);
    }
    if (!result || result.source !== 'cloud' || !Number.isInteger(result.statusCode)
      || result.statusCode < 100 || result.statusCode > 599 || !Object.hasOwn(result, 'body')
      || typeof result.invocationId !== 'string' || !result.invocationId.trim()) {
      throw new PlaygroundError('云端响应格式不符合函数协议，请进入控制台检查运行情况。', 'INVALID_RESPONSE');
    }
    return result;
  } catch (error) {
    if (timedOut) {
      throw new PlaygroundError('云端调用超时，请稍后重试或进入控制台查看运行日志。', 'CLOUD_TIMEOUT');
    }
    if (signal?.aborted) throw new PlaygroundError('此次云端调用已取消。', 'CLOUD_CANCELLED');
    if (error instanceof PlaygroundError) throw error;
    throw new PlaygroundError('无法连接云端示例服务，请检查网络与部署配置后重试。', 'CLOUD_UNREACHABLE');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
