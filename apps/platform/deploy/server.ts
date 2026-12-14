import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { handleTenantService } from "../lib/tenant-gateway";
import { ensureTenantIdentity } from "../lib/tenancy";
import type { TrustedIdentity } from "../lib/tenant-types";
import { DatabaseClient } from "./database-client";
import { SandboxPool } from "./sandbox-pool";
import { bearerToken, cookieValue, equalSecret, sessionCookie, validOrigin } from "./auth";
import { createLoginSession, loadLoginSession, revokeLoginSession } from "./sessions";
import { OidcClient, oidcConfigFromEnvironment, OIDC_COOKIE, oidcCookie } from "./oidc";
import { createLocalFileStore } from "./local-file-store";
import { reconcileTenantFiles } from "./files-maintenance";
import { IngressGuard, ingressErrorBody, isFileTransferRoute } from "../lib/ingress";
import { ExecutionScheduler } from "../lib/execution-scheduler";
import { requestSourceIp, trustedProxyIps } from "./proxy";
import { FILE_LIMITS } from "../lib/file-types";

process.umask(0o077);

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const adminToken = process.env.ADMIN_TOKEN ?? "";
if (adminToken.length < 32 || adminToken.length > 4096) {
  throw new Error("ADMIN_TOKEN must be a random secret of at least 32 and at most 4096 characters.");
}
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");
const host = process.env.HOST ?? "127.0.0.1";
function integerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return value;
}
const concurrency = integerSetting("EXECUTION_CONCURRENCY", 4, 1, 8);
const trustedProxies = trustedProxyIps(process.env.TRUSTED_PROXY_IPS);
const bodyTimeoutMs = integerSetting("HTTP_BODY_TIMEOUT_MS", 15_000, 1, 60_000);
const bodyIdleTimeoutMs = integerSetting("HTTP_BODY_IDLE_TIMEOUT_MS", 5000, 1, bodyTimeoutMs);
const connectionLimit = integerSetting("HTTP_CONNECTION_LIMIT", 256, 1, 16_384);
const ingress = new IngressGuard({
  enabled: process.env.INGRESS_PROTECTION_ENABLED !== "false",
  httpInflightLimit: integerSetting("HTTP_INFLIGHT_LIMIT", 64, 1, 1024),
  fileTransferConcurrency: integerSetting("FILE_TRANSFER_CONCURRENCY", 4, 1, 64),
  globalRequestsPerMinute: integerSetting("HTTP_RATE_LIMIT_PER_MINUTE", 6000, 1, 1_000_000),
  sourceRequestsPerMinute: integerSetting("HTTP_SOURCE_RATE_LIMIT_PER_MINUTE", 600, 1, 1_000_000),
  sourceKeysLimit: integerSetting("HTTP_SOURCE_KEYS_LIMIT", 4096, 1, 65_536),
});
// Operators can inspect saturation without competing for application slots.
// This separate in-memory guard also bounds unauthenticated metrics probes.
const metricsIngress = new IngressGuard({ httpInflightLimit: 2, globalRequestsPerMinute: 120, sourceRequestsPerMinute: 120, sourceKeysLimit: 128 });
const scheduler = new ExecutionScheduler({ capacity: concurrency,
  maxQueued: integerSetting("EXECUTION_QUEUE_LIMIT", 8, 0, 1024),
  maxQueuedPerTenant: integerSetting("TENANT_QUEUE_LIMIT", 2, 0, 1024),
  maxQueuedBytes: integerSetting("EXECUTION_QUEUE_BYTES_LIMIT", 2 * 1024 * 1024, 1, 64 * 1024 * 1024),
  maxQueueWaitMs: integerSetting("EXECUTION_QUEUE_WAIT_MS", 500, 1, 5000),
  maxActivePerTenant: 2, executionTimeoutMs: 6000, leaseRetryMs: 50,
});
const configuredOrigin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN) : null;
if (configuredOrigin && (!["http:", "https:"].includes(configuredOrigin.protocol)
  || configuredOrigin.username || configuredOrigin.password || configuredOrigin.pathname !== "/"
  || configuredOrigin.search || configuredOrigin.hash)) {
  throw new Error("PUBLIC_ORIGIN must be an HTTP(S) origin, for example https://functions.example.com.");
}
const oidcConfig = oidcConfigFromEnvironment(process.env, configuredOrigin?.origin);
const oidc = oidcConfig ? new OidcClient(oidcConfig) : null;
const bootstrapIdentity: TrustedIdentity = Object.freeze({ issuer: "cloudfn:bootstrap", subject: "selfhost-owner",
  displayName: "部署管理员", legacyScopeId: "selfhost-owner" });
const staticRoot = resolve(process.env.STATIC_DIR ?? resolve(projectRoot, "selfhost-dist"));
if (!existsSync(resolve(staticRoot, "index.html"))) {
  throw new Error("Built console is missing. Run pnpm run build:selfhost before starting.");
}
const db = await DatabaseClient.open(resolve(process.env.DB_PATH ?? resolve(projectRoot, "data/cloudfn.sqlite")), resolve(projectRoot, "drizzle"));
const fileStore = await createLocalFileStore(resolve(process.env.FILES_DIR ?? resolve(projectRoot, "data/files")));
const fileUploadsEnabled = process.env.FILE_UPLOADS_ENABLED !== "false";
// Bounded maintenance only. It does not replace an operator's periodic backup/repair.
try { await reconcileTenantFiles(db, fileStore, { limit: 5, tenantLimit: 5 }); }
catch { console.warn("File maintenance is pending; use the file storage repair action."); }
const pool = new SandboxPool(concurrency);
try { await pool.ready(); }
catch (error) { await pool.shutdown(); await db.close(); throw error; }

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".zip": "application/zip",
};

function securityHeaders(response: ServerResponse): void {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

class RequestFault extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function uploadBody(request: IncomingMessage): ReadableStream<Uint8Array> {
  // Readable.toWeb().cancel() destroys IncomingMessage and its HTTP socket.
  // An idempotent replay or rejected image still needs its JSON response, so
  // cancellation only stops this consumer. serve() closes unfinished input
  // after the response has been sent; client disconnects still abort the call.
  const iterator = request.iterator({ destroyOnReturn: false });
  let stopped = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (stopped) return;
        if (next.done) { stopped = true; controller.close(); }
        else controller.enqueue(next.value as Uint8Array);
      } catch (error) {
        if (!stopped) { stopped = true; controller.error(error); }
      }
    },
    cancel() {
      stopped = true;
      // A read may still be waiting for input. Do not await iterator.return():
      // finishing the HTTP response is what closes that unread request.
      void iterator.return?.().catch(() => {});
    },
  }, { highWaterMark: 0 });
}

async function readBody(request: IncomingMessage, limit: number, signal: AbortSignal): Promise<Buffer> {
  const advertised = Number(request.headers["content-length"]);
  if (Number.isFinite(advertised) && advertised > limit) throw new RequestFault(413, "请求内容超过大小限制。");
  const chunks: Buffer[] = [];
  let size = 0;
  const iterator = request.iterator({ destroyOnReturn: false });
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  let finished = false;
  try {
    while (true) {
      if (signal.aborted) throw new RequestFault(408, "请求已取消。");
      const remaining = bodyTimeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new RequestFault(408, "请求体读取超时。");
      const next = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new RequestFault(408, "请求体读取超时。")), Math.min(bodyIdleTimeoutMs, remaining));
          aborted = () => reject(new RequestFault(408, "请求已取消。"));
          signal.addEventListener("abort", aborted, { once: true });
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
        if (aborted) signal.removeEventListener("abort", aborted);
      });
      if (next.done) { finished = true; break; }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      size += chunk.length;
      if (size > limit) throw new RequestFault(413, "请求内容超过大小限制。");
      chunks.push(chunk);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (aborted) signal.removeEventListener("abort", aborted);
    // Do not wait for return() while the peer is stalled. The 408/413 response
    // closes unread input after its JSON body has reached the client.
    if (!finished) void iterator.return?.().catch(() => {});
  }
  return Buffer.concat(chunks);
}

function loginHtml(failed = false): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录 · CloudFn Lite</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2096%2096%22%20role%3D%22img%22%20aria-labelledby%3D%22title%22%3E%3Ctitle%20id%3D%22title%22%3ECloudFn%20Lite%3C%2Ftitle%3E%3Crect%20width%3D%2296%22%20height%3D%2296%22%20rx%3D%2224%22%20fill%3D%22%236254df%22%2F%3E%3Cpath%20fill%3D%22%23ffffff%22%20d%3D%22M64%200H29C13%200%200%2013%200%2029V36C0%2050.4%2011.6%2062%2026%2062H35V47H42C47%2047%2050%2043%2050%2038V37H23V51C16.4%2048.1%2013%2042.4%2013%2035V30C13%2020%2021%2013%2031%2013H55C60%2013%2064%209%2064%204V0ZM23%2032H51C57%2032%2060%2027.6%2060%2022V19H34C28%2019%2023%2024%2023%2030V32Z%22%20transform%3D%22translate%2816%2017%29%22%2F%3E%3C%2Fsvg%3E"><style>
  *{box-sizing:border-box}body{margin:0;background:#f7f8fc;color:#20253e;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px}.card{width:100%;max-width:430px;background:white;border:1px solid #e5e7ef;border-radius:22px;padding:38px;box-shadow:0 18px 65px #1a1f3a0a}.mark{display:block;width:48px;height:48px}h1{font-size:25px;margin:25px 0 10px}p{font-size:14px;line-height:1.8;color:#737990}label{display:block;font-size:13px;font-weight:600;margin:25px 0 9px}input{width:100%;border:1px solid #dfe2ed;border-radius:9px;padding:13px;font:inherit;outline:none}input:focus{border-color:#6254df;box-shadow:0 0 0 3px #6254df18}button,.sso{display:block;text-align:center;text-decoration:none;width:100%;border:0;border-radius:9px;padding:13px;background:#6254df;color:#fff;font:inherit;font-weight:600;margin:18px 0 2px;cursor:pointer}.error{color:#b42338;background:#fff2f2;border-radius:8px;padding:10px 12px;font-size:13px}.hint{font-size:12px;color:#9499ac;margin-bottom:0}summary{cursor:pointer;margin-top:24px;font-size:13px;color:#737990}</style></head><body><main class="card"><svg class="mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" role="img" aria-labelledby="title"><title id="title">CloudFn Lite</title><rect width="96" height="96" rx="24" fill="#6254df"/><path fill="#ffffff" d="M64 0H29C13 0 0 13 0 29V36C0 50.4 11.6 62 26 62H35V47H42C47 47 50 43 50 38V37H23V51C16.4 48.1 13 42.4 13 35V30C13 20 21 13 31 13H55C60 13 64 9 64 4V0ZM23 32H51C57 32 60 27.6 60 22V19H34C28 19 23 24 23 30V32Z" transform="translate(16 17)"/></svg><h1>登录 CloudFn Lite</h1><p>${oidc ? "使用组织账号登录，访问你的个人空间和团队空间。" : "使用部署管理员身份登录。团队成员登录可由部署者配置 OIDC。"}</p>${failed ? '<p class="error" role="alert">登录失败，请重试。</p>' : ""}${oidc ? '<a class="sso" href="/auth/oidc/start">使用组织账号登录</a><details><summary>部署管理员登录</summary>' : ""}<form method="post" action="/auth/login"><label for="token">部署管理员令牌</label><input id="token" type="password" name="token" autocomplete="current-password" required maxlength="4096"><button type="submit">进入控制台</button></form>${oidc ? "</details>" : ""}<p class="hint">登录有效期 8 小时。退出会立即撤销此会话。</p></main></body></html>`;
}

const loginAttempts = new Map<string, { count: number; until: number }>();
function allowLogin(ip: string): boolean {
  const now = Date.now();
  for (const [key, value] of loginAttempts) if (value.until <= now) loginAttempts.delete(key);
  const state = loginAttempts.get(ip);
  if (state && state.count >= 10) return false;
  if (!state && loginAttempts.size >= 1000) return false;
  loginAttempts.set(ip, { count: (state?.count ?? 0) + 1, until: state?.until ?? now + 60_000 });
  return true;
}

async function serve(request: IncomingMessage, response: ServerResponse, signal: AbortSignal, sourceIp: string, requestId: string): Promise<void> {
  securityHeaders(response);
  const method = request.method ?? "GET";
  const origin = configuredOrigin?.origin ?? `http://${request.headers.host ?? `localhost:${port}`}`;
  const url = new URL(request.url ?? "/", origin);
  const routePath = url.pathname.replace(/\/+$/, "") || "/";
  const secureCookie = new URL(origin).protocol === "https:";

  if (routePath === "/api/metrics") {
    if (method !== "GET" && method !== "HEAD") { json(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "监控接口仅支持 GET 或 HEAD。" } }); return; }
    const token = bearerToken(request.headers.authorization);
    if (token === null || !equalSecret(token, adminToken)) { json(response, 401, { error: { code: "UNAUTHORIZED", message: "监控接口需要部署管理员 Bearer 令牌。" } }); return; }
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const metrics = { version: "0.7.0", uptimeSeconds: process.uptime(), ingress: ingress.snapshot(), execution: scheduler.snapshot(), pool: pool.snapshot(), database: db.snapshot(),
      process: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external, cpuUserMicros: cpu.user, cpuSystemMicros: cpu.system } };
    if (method === "HEAD") { response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); response.end(); }
    else json(response, 200, metrics);
    return;
  }

  if (url.pathname === "/api/health" && ["GET", "HEAD"].includes(method)) {
    await db.first("SELECT 1");
    json(response, 200, { ok: true, version: "0.7.0", runtime: "QuickJS" });
    return;
  }

  if (url.pathname === "/auth/login") {
    if (method === "GET") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(loginHtml()); return;
    }
    if (method !== "POST") { json(response, 405, { error: "不支持此请求方法。" }); return; }
    if (!validOrigin(request.headers.origin, origin)) { json(response, 403, { error: "登录请求来源无效。" }); return; }
    if (!allowLogin(sourceIp)) {
      response.setHeader("Retry-After", "60"); json(response, 429, { error: "登录尝试过于频繁，请稍后重试。" }); return;
    }
    if (!request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
      json(response, 415, { error: "请使用登录表单。" }); return;
    }
    const form = new URLSearchParams((await readBody(request, 8192, signal)).toString("utf8"));
    if (!equalSecret(form.get("token") ?? "", adminToken)) {
      response.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }); response.end(loginHtml(true)); return;
    }
    const principal = await ensureTenantIdentity(db, bootstrapIdentity);
    response.setHeader("Set-Cookie", sessionCookie(await createLoginSession(db, principal.userId, adminToken), secureCookie));
    response.writeHead(303, { Location: "/" }); response.end(); return;
  }

  if (url.pathname.startsWith("/auth/oidc/")) {
    if (!oidc || method !== "GET") { json(response, 404, { error: "组织登录未启用。" }); return; }
    if (url.pathname === "/auth/oidc/start" && !allowLogin(sourceIp)) {
      response.setHeader("Retry-After", "60"); json(response, 429, { error: "登录尝试过于频繁，请稍后重试。" }); return;
    }
    try {
      if (url.pathname === "/auth/oidc/start") {
        const flow = await oidc.begin();
        response.setHeader("Set-Cookie", oidcCookie(flow.cookie, secureCookie));
        response.writeHead(303, { Location: flow.authorizationUrl }); response.end(); return;
      }
      if (url.pathname === "/auth/oidc/callback") {
        const identity = await oidc.complete(url.searchParams, cookieValue(request.headers.cookie, OIDC_COOKIE));
        const principal = await ensureTenantIdentity(db, identity);
        response.setHeader("Set-Cookie", [oidcCookie("", secureCookie, 0), sessionCookie(await createLoginSession(db, principal.userId, adminToken), secureCookie)]);
        response.writeHead(303, { Location: "/" }); response.end(); return;
      }
      json(response, 404, { error: "登录路由不存在。" }); return;
    } catch {
      response.setHeader("Set-Cookie", oidcCookie("", secureCookie, 0));
      response.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }); response.end(loginHtml(true)); return;
    }
  }

  const suppliedBearer = bearerToken(request.headers.authorization);
  const bearerAuthenticated = suppliedBearer !== null && equalSecret(suppliedBearer, adminToken);
  const principal = request.headers.authorization === undefined ? await loadLoginSession(db, cookieValue(request.headers.cookie), adminToken) : null;
  const serviceRoute = url.pathname.startsWith("/api/") || url.pathname.startsWith("/f/") || /^\/t\/[^/]+\/f\//.test(url.pathname);
  const applicationCredential = !bearerAuthenticated && request.headers.authorization !== undefined && serviceRoute;
  if (!bearerAuthenticated && !principal && !applicationCredential) {
    if (method === "GET" && ["/", "/index.html"].includes(url.pathname)) {
      response.writeHead(303, { Location: "/auth/login" }); response.end();
    } else { json(response, 401, { error: { code: "UNAUTHORIZED", message: "请先登录，或提供有效的 Bearer 管理员令牌。" } }); }
    return;
  }

  const functionInvocation = routePath.startsWith("/f/") || /^\/t\/[^/]+\/f\//.test(routePath) || /^\/api\/(?:tenants\/[^/]+\/)?functions\/[^/]+\/invoke$/.test(routePath);
  if (!["GET", "HEAD", "OPTIONS"].includes(method) || functionInvocation) {
    // Explicit Bearer credentials support server-to-server callers without Origin.
    // Cookie-based writes always require the configured same origin.
    const sameOrigin = validOrigin(request.headers.origin, origin) ||
      (!request.headers.origin && ["GET", "HEAD"].includes(method) && request.headers["sec-fetch-site"] === "same-origin");
    if (((!bearerAuthenticated && !applicationCredential) || request.headers.origin) && !sameOrigin) {
      json(response, 403, { error: { code: "ORIGIN_REJECTED", message: "请求来源不匹配。" } }); return;
    }
  }

  if (url.pathname === "/auth/logout" && method === "POST") {
    await revokeLoginSession(db, cookieValue(request.headers.cookie), adminToken);
    response.setHeader("Set-Cookie", sessionCookie("", secureCookie, 0));
    response.writeHead(303, { Location: "/auth/login" }); response.end(); return;
  }

  if (serviceRoute) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (name.startsWith("oai-") || name === "cookie" || (name === "authorization" && bearerAuthenticated) || name === "host") continue;
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const binaryUpload = method === "PUT" && /^\/api\/(?:tenants\/[^/]+\/)?functions\/[^/]+\/files\/uploads\/[^/]+\/content$/.test(routePath);
    const init: RequestInit & { duplex?: "half" } = { method, headers, signal };
    if (binaryUpload) {
      // Keep native streams out of the QuickJS input path. Backpressure is
      // preserved all the way from the socket to the private object store.
      init.body = uploadBody(request);
      init.duplex = "half";
    } else if (!["GET", "HEAD"].includes(method)) {
      const body = await readBody(request, 196_608, signal);
      init.body = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
    }
    const appRequest = new Request(url, init);
    const result = await handleTenantService(appRequest, {
      db, ...(bearerAuthenticated ? { identity: bootstrapIdentity } : principal ? { principal } : {}), deploymentMode: "selfhost",
      fileStore, fileUploadsEnabled, scheduler, requestId,
      execute: (input, capabilities, options) => pool.execute(input, capabilities, options), validate: (code, options) => pool.validate(code, options),
    });
    for (const [name, value] of result.headers) response.setHeader(name, value);
    response.statusCode = result.status;
    if (binaryUpload && !request.readableEnded) response.setHeader("Connection", "close");
    if (method === "HEAD" || !result.body) {
      if (result.body) await result.body.cancel();
      response.end();
    } else {
      await pipeline(Readable.fromWeb(result.body as unknown as NodeReadableStream), response, { signal });
    }
    return;
  }

  if (!["GET", "HEAD"].includes(method)) { json(response, 405, { error: "不支持此请求方法。" }); return; }
  let decoded: string;
  try { decoded = decodeURIComponent(url.pathname); } catch { throw new RequestFault(400, "无效路径。"); }
  const filename = resolve(staticRoot, decoded === "/" ? "index.html" : `.${decoded}`);
  if (filename !== staticRoot && !filename.startsWith(staticRoot + sep)) throw new RequestFault(404, "文件不存在。");
  try {
    const info = await stat(filename);
    if (!info.isFile()) throw new RequestFault(404, "文件不存在。");
    response.setHeader("Content-Type", mime[extname(filename)] ?? "application/octet-stream");
    response.setHeader("Content-Length", info.size);
    if (url.pathname.startsWith("/assets/")) response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    response.statusCode = 200;
    response.end(method === "HEAD" ? undefined : await readFile(filename));
  } catch (error) {
    if (error instanceof RequestFault) throw error;
    throw new RequestFault(404, "文件不存在。");
  }
}

const inflight = new Set<Promise<void>>();
const activeRequests = new Set<AbortController>();
const server = createServer((request, response) => {
  securityHeaders(response);
  const requestId = randomUUID();
  response.setHeader("x-cloudfn-request-id", requestId);
  const method = request.method ?? "GET";
  let path: string;
  try { path = new URL(request.url ?? "/", "http://ingress.invalid").pathname; }
  catch { response.setHeader("Connection", "close"); json(response, 400, { error: { code: "REQUEST_ERROR", message: "无效请求路径。" }, source: "cloudfn", requestId, executionState: "not_started" }); return; }
  const fileTransfer = isFileTransferRoute(path, method);
  const sourceIp = requestSourceIp(request.socket.remoteAddress, request.headers["x-forwarded-for"], trustedProxies);
  const decision = (path.replace(/\/+$/, "") === "/api/metrics" ? metricsIngress : ingress).enter(fileTransfer ? "file" : "http", sourceIp);
  if (!decision.ok) {
    response.setHeader("Retry-After", String(decision.retryAfter));
    response.setHeader("x-cloudfn-response-source", "platform");
    response.setHeader("x-cloudfn-execution-state", "not_started");
    response.setHeader("Connection", "close");
    json(response, decision.status, ingressErrorBody(decision, requestId));
    return;
  }
  const controller = new AbortController();
  activeRequests.add(controller);
  const abort = () => controller.abort();
  const onClose = () => { if (!response.writableFinished) abort(); };
  request.once("aborted", abort);
  response.once("close", onClose);
  let finishResponse!: () => void;
  const responseDone = new Promise<void>(resolve => { finishResponse = resolve; });
  response.once("finish", finishResponse);
  response.once("close", finishResponse);
  // Uploads retain their stricter 60s total/15s idle checks. This also bounds
  // a slow download consumer while holding the separate transfer permit.
  const transferTimer = fileTransfer ? setTimeout(() => {
    abort();
    if (response.destroyed) return;
    if (response.headersSent) response.destroy();
    else { response.setHeader("Connection", "close"); json(response, 408, { error: { code: "FILE_TRANSFER_TIMEOUT", message: "文件传输超过宿主期限。" }, source: "cloudfn", requestId, executionState: "unknown" }); }
  }, 65_000) : undefined;
  const pending = (async () => {
    try {
      const advertised = Number(request.headers["content-length"]);
      const limit = fileTransfer && method === "PUT" ? FILE_LIMITS.fileBytes : path === "/auth/login" ? 8192 : 196_608;
      if (!["GET", "HEAD"].includes(method) && Number.isFinite(advertised) && advertised > limit) throw new RequestFault(413, "请求内容超过大小限制。");
      await serve(request, response, controller.signal, sourceIp, requestId);
    } catch (error) {
      if (!response.destroyed) {
        if (response.headersSent) response.destroy();
        else {
          const status = error instanceof RequestFault ? error.status : 500;
          if (status === 413 || status === 408 || !request.readableEnded) response.setHeader("Connection", "close");
          response.setHeader("x-cloudfn-response-source", "platform");
          // Request parsing failures precede gateway execution. A generic
          // adapter/storage failure cannot prove that business writes stopped.
          const executionState = error instanceof RequestFault ? "not_started" : "unknown";
          response.setHeader("x-cloudfn-execution-state", executionState);
          json(response, status, { error: { code: status === 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR", message: error instanceof RequestFault ? error.message : "服务暂时无法完成请求。" }, source: "cloudfn", requestId, executionState });
        }
      }
    }
    await responseDone;
  })().finally(() => {
    if (transferTimer) clearTimeout(transferTimer);
    decision.release(response.writableFinished ? response.statusCode : undefined);
    inflight.delete(pending);
    activeRequests.delete(controller);
    request.off("aborted", abort);
    response.off("close", onClose);
    response.off("finish", finishResponse);
    response.off("close", finishResponse);
  });
  inflight.add(pending);
});
// JSON reads keep their own 15s budget; file service enforces 60s total/15s idle.
server.requestTimeout = 65_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5000;
server.maxRequestsPerSocket = 200;
server.maxConnections = connectionLimit;
server.maxHeadersCount = 100;
server.listen(port, host, () => console.log(`CloudFn Lite is listening on ${host}:${port}.`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  ingress.stop();
  metricsIngress.stop();
  scheduler.stopAccepting();
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  // Let uploads and function calls finish while the database is still available.
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all([closed, Promise.allSettled([...inflight])]), new Promise<void>(resolve => { shutdownTimer = setTimeout(resolve, 70_000); })]);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  for (const controller of activeRequests) controller.abort();
  server.closeAllConnections();
  await pool.shutdown();
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.allSettled([...inflight]), new Promise<void>(resolve => { abortTimer = setTimeout(resolve, 2000); })]);
  if (abortTimer) clearTimeout(abortTimer);
  await db.close();
}
const stop = () => void shutdown().catch(() => {
  console.error("CloudFn shutdown: pending database work could not be confirmed before forced close.");
  process.exitCode = 1;
});
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
