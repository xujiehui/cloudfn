import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
let host = '127.0.0.1';
let port = 8080;
try {
  for (let index = 2; index < process.argv.length; index++) {
    const argument = process.argv[index];
    if (argument === '--port' && process.argv[index + 1]) port = Number(process.argv[++index]);
    else if (argument === '--host' && process.argv[index + 1]) host = process.argv[++index];
    else throw new Error('未知参数：' + argument + '。支持 --port 端口、--host 地址。');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须为 1–65535 的整数。');
  await stat(path.join(directory, 'index.html'));
} catch (error) {
  console.error('无法启动预览：' + error.message + '\n请先执行 pnpm --filter @cloudfn/website build。');
  process.exit(1);
}
const base = await realpath(directory);
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8'
};
const server = createServer(async function (request, response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }); response.end(); return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://preview.local').pathname);
    if (pathname.includes('\0') || pathname.includes('\\')) throw new Error('Invalid path');
  } catch {
    response.writeHead(400); response.end('Bad request'); return;
  }
  const candidate = path.resolve(directory, '.' + pathname);
  if (candidate !== directory && !candidate.startsWith(directory + path.sep)) {
    response.writeHead(403); response.end('Forbidden'); return;
  }
  try {
    let file = candidate;
    if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html');
    const resolved = await realpath(file);
    if (!resolved.startsWith(base + path.sep) || !(await stat(resolved)).isFile()) {
      response.writeHead(403); response.end('Forbidden'); return;
    }
    const bytes = await readFile(resolved);
    response.writeHead(200, {
      'Content-Type': mime[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
      'Content-Length': bytes.length
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch {
    const body = await readFile(path.join(directory, '404.html')).catch(function () { return Buffer.from('404 Not Found'); });
    response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
    response.end(request.method === 'HEAD' ? undefined : body);
  }
});
server.on('error', function (error) {
  console.error('预览服务启动失败：' + error.message); process.exitCode = 1;
});
server.listen(port, host, function () {
  console.log('本地开发预览：http://' + host + ':' + port + '/');
  console.log('此预览服务器仅用于本地检查，生产环境请使用部署文档中的 Nginx。');
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, function () { server.close(); });

