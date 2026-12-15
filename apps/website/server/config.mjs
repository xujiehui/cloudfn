import { isIP } from 'node:net';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEMO_IDS = Object.freeze(['hello', 'transform', 'validate']);
export const DEFAULT_LIMITS = Object.freeze({
  requestBytes: 16 * 1024,
  responseBytes: 128 * 1024,
  timeoutMs: 8_000,
  concurrent: 4,
  perIp: 20,
  total: 120,
  windowMs: 60_000,
  trackedIps: 2_048,
});

function setting(environment, name) {
  return String(environment[name] ?? '').trim();
}

function originSetting(environment, name) {
  const value = setting(environment, name);
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    // Report the field name, never its potentially sensitive value.
    throw new Error(`${name} 必须是完整的 HTTP(S) origin，不能带路径、账号、查询参数或片段。`);
  }
}

function slugSetting(environment, name, fallback = '') {
  const value = setting(environment, name) || fallback;
  if (value && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)) {
    throw new Error(`${name} 只能包含字母、数字、连字符和下划线，长度为 1–100。`);
  }
  return value;
}

export function normalizeIp(address = '') {
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) return address.slice(7);
  return address.toLowerCase();
}

export function readWebsiteConfig(environment = process.env) {
  const rawPort = setting(environment, 'WEBSITE_PORT') || setting(environment, 'PORT') || '8080';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('WEBSITE_PORT 必须为 1–65535 的整数。');
  }
  const host = setting(environment, 'WEBSITE_HOST') || '127.0.0.1';
  if (!isIP(host) && host !== 'localhost') throw new Error('WEBSITE_HOST 必须是监听 IP 地址或 localhost。');
  const platformOrigin = originSetting(environment, 'CLOUDFN_PLATFORM_URL');
  const publicOrigin = originSetting(environment, 'WEBSITE_PUBLIC_ORIGIN');
  const tenantSlug = slugSetting(environment, 'CLOUDFN_DEMO_TENANT_SLUG');
  let apiKey = setting(environment, 'CLOUDFN_DEMO_API_KEY');
  const apiKeyFile = setting(environment, 'CLOUDFN_DEMO_API_KEY_FILE');
  if (apiKey && apiKeyFile) throw new Error('CLOUDFN_DEMO_API_KEY 与 CLOUDFN_DEMO_API_KEY_FILE 只能配置其中一项。');
  if (apiKeyFile) {
    try {
      const info = statSync(apiKeyFile);
      if (!info.isFile() || info.size > 8_192) throw new Error();
      const file = readFileSync(apiKeyFile, 'utf8').trim();
      if (file.startsWith('{') || file.startsWith('[')) {
        const secret = JSON.parse(file);
        if (!secret || typeof secret !== 'object' || Array.isArray(secret) ||
            Object.keys(secret).length !== 3 ||
            !Object.keys(secret).every(key => ['format', 'apiKey', 'metadata'].includes(key)) ||
            secret.format !== 'cloudfn-website-demo-secret-v1' || typeof secret.apiKey !== 'string' ||
            !secret.metadata || typeof secret.metadata !== 'object' || Array.isArray(secret.metadata)) throw new Error();
        // Only the invoke token enters runtime config. Initialization metadata
        // remains private in the file and is never returned by any HTTP route.
        apiKey = secret.apiKey.trim();
      } else {
        apiKey = file;
      }
      if (!apiKey) throw new Error();
    } catch {
      throw new Error('无法读取 CLOUDFN_DEMO_API_KEY_FILE 指定的非空密钥文件。');
    }
  }
  if (apiKey && (apiKey.length > 8_192 || /[\s\x00-\x1f\x7f]/.test(apiKey))) {
    throw new Error('CLOUDFN_DEMO_API_KEY 格式无效。');
  }
  const trustedProxies = new Set();
  for (const address of setting(environment, 'WEBSITE_TRUSTED_PROXY_IPS').split(',').filter(Boolean)) {
    const ip = address.trim();
    if (!isIP(ip)) throw new Error('WEBSITE_TRUSTED_PROXY_IPS 仅支持用逗号分隔的具体 IP 地址。');
    trustedProxies.add(normalizeIp(ip));
  }
  const functions = Object.freeze(Object.fromEntries(DEMO_IDS.map(id => [
    id,
    slugSetting(environment, `CLOUDFN_DEMO_${id.toUpperCase()}_FUNCTION`, `website-demo-${id}`),
  ])));
  return Object.freeze({
    host, port, platformOrigin, publicOrigin, tenantSlug, apiKey, functions, trustedProxies,
    configured: Boolean(platformOrigin && tenantSlug && apiKey),
    staticRoot: fileURLToPath(new URL('../dist/', import.meta.url)),
    limits: DEFAULT_LIMITS,
  });
}
