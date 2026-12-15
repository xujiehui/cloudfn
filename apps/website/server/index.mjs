import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { readWebsiteConfig } from './config.mjs';
import { createPlaygroundGateway, sendJson } from './gateway.mjs';

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

function safePath(pathname) {
  if (!pathname.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(pathname)) return false;
  const parts = pathname.split('/').filter(Boolean);
  if (parts.some((part, index) => part.startsWith('.') && !(index === 0 && part === '.well-known'))) return false;
  if (['src', 'scripts', 'deployment', 'server', 'tests', 'node_modules', 'packages', 'docs'].includes(parts[0]?.toLowerCase())) return false;
  if (parts.some(part => /^(?:site\.config\.json|package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml|Dockerfile(?:\..*)?|compose\.ya?ml|README(?:\..*)?|AGENTS\.md)$/i.test(part))) return false;
  return !/\.(?:map|env|ya?ml|ts|tsx|jsx|mjs|cjs|md)$/i.test(pathname);
}

async function publicFile(root, pathname) {
  if (!safePath(pathname)) return null;
  try {
    const base = await realpath(root);
    let candidate = path.resolve(base, `.${pathname}`);
    if (candidate !== base && !candidate.startsWith(base + path.sep)) return null;
    if ((await stat(candidate)).isDirectory()) candidate = path.join(candidate, 'index.html');
    const resolved = await realpath(candidate);
    if (!resolved.startsWith(base + path.sep)) return null;
    if (!safePath('/' + path.relative(base, resolved).split(path.sep).join('/'))) return null;
    const info = await stat(resolved);
    const type = MIME[path.extname(resolved).toLowerCase()];
    if (!info.isFile() || !type) return null;
    return { filename: resolved, size: info.size, type };
  } catch { return null; }
}

export function createWebsiteHandler({ config = readWebsiteConfig(), ...dependencies } = {}) {
  const playground = createPlaygroundGateway(config, dependencies);
  return async function websiteHandler(request, response) {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('content-security-policy', CSP);
    response.setHeader('cache-control', 'no-store');
    try {
      if (!request.url?.startsWith('/') || request.url.startsWith('//')) {
        sendJson(response, 400, { error: { code: 'INVALID_PATH', message: '无效的请求路径。' } });
        return;
      }
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(request.url, 'http://website.local').pathname);
        if (/[\\\x00-\x1f\x7f]/.test(pathname)) throw new Error();
      } catch {
        sendJson(response, 400, { error: { code: 'INVALID_PATH', message: '无效的请求路径。' } });
        return;
      }
      if (await playground(request, response, pathname)) return;
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: { code: 'NOT_FOUND', message: '接口不存在。' } });
        return;
      }
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.setHeader('allow', 'GET, HEAD');
        sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '静态页面只支持 GET 和 HEAD。' } });
        return;
      }
      const file = await publicFile(config.staticRoot, pathname);
      if (file) {
        response.writeHead(200, {
          'content-type': file.type,
          'content-length': file.size,
          'cache-control': file.type.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600',
        });
        if (request.method === 'HEAD') response.end();
        else await pipeline(createReadStream(file.filename), response);
        return;
      }
      const custom404 = await publicFile(config.staticRoot, '/404.html');
      const bytes = custom404 ? await readFile(custom404.filename) : Buffer.from('404 Not Found');
      response.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'content-length': bytes.length });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch {
      if (!response.headersSent) sendJson(response, 500, { error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用。' } });
      else response.destroy();
    }
  };
}

export function createWebsiteServer(options = {}) {
  const server = createServer({
    requestTimeout: 12_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 16 * 1024,
  }, createWebsiteHandler(options));
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 256;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const config = readWebsiteConfig();
    await stat(path.join(config.staticRoot, 'index.html'));
    const server = createWebsiteServer({ config });
    server.on('error', error => {
      console.error(`官网服务无法启动（${error.code || 'UNKNOWN'}）。`);
      process.exitCode = 1;
    });
    server.listen(config.port, config.host, () => {
      console.log(`CloudFn 官网已启动，端口 ${config.port}；真实云函数${config.configured ? '已配置' : '未配置'}。`);
    });
    const shutdown = () => {
      server.close(() => process.exit(0));
      const timer = setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 10_000);
      timer.unref();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    console.error(error.code === 'ENOENT' ? '缺少官网 dist/index.html，请先构建官网。' : error.message);
    process.exitCode = 1;
  }
}
