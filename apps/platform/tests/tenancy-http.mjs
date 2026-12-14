import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// Real HTTP + SQLite + warm QuickJS workers. The loopback issuer is test-only.
const directory = await mkdtemp(join(tmpdir(), "cloudfn-tenancy-http-"));
const bootstrapToken = randomBytes(32).toString("hex");
const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...await exportJWK(publicKey), alg: "ES256", use: "sig", kid: "fixture" };
const codes = new Map();
let issuer;
const provider = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, issuer);
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/.well-known/openid-configuration") {
      response.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], id_token_signing_alg_values_supported: ["ES256"], token_endpoint_auth_methods_supported: ["none"] })); return;
    }
    if (url.pathname === "/jwks") { response.end(JSON.stringify({ keys: [jwk] })); return; }
    if (url.pathname === "/authorize") {
      const code = randomUUID();
      codes.set(code, { subject: url.searchParams.get("fixture_subject"), nonce: url.searchParams.get("nonce"), challenge: url.searchParams.get("code_challenge"), redirect: url.searchParams.get("redirect_uri") });
      const callback = new URL(url.searchParams.get("redirect_uri"));
      callback.searchParams.set("code", code); callback.searchParams.set("state", url.searchParams.get("state")); callback.searchParams.set("iss", issuer);
      response.writeHead(303, { location: callback.href }); response.end(); return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const flow = codes.get(form.get("code")); codes.delete(form.get("code"));
      assert.ok(flow?.subject);
      assert.equal(form.get("client_id"), "cloudfn-fixture");
      assert.equal(form.get("redirect_uri"), flow.redirect);
      assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), flow.challenge);
      const id_token = await new SignJWT({ nonce: flow.nonce, name: flow.subject, email: "same-contact@example.test", email_verified: true })
        .setProtectedHeader({ alg: "ES256", kid: "fixture" }).setIssuer(issuer).setSubject(flow.subject).setAudience("cloudfn-fixture").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      response.end(JSON.stringify({ id_token })); return;
    }
    response.writeHead(404); response.end("{}");
  } catch { response.writeHead(400); response.end(JSON.stringify({ error: "invalid_grant" })); }
});
await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
issuer = `http://127.0.0.1:${provider.address().port}`;
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
let child;
let serverOutput = "";
const bootstrap = { bearer: bootstrapToken };

async function start() {
  child = spawn(process.execPath, ["--import", "tsx", "deploy/server.ts"], { cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: "production", ADMIN_TOKEN: bootstrapToken, PORT: String(port), HOST: "127.0.0.1", PUBLIC_ORIGIN: origin,
      DB_PATH: join(directory, "db.sqlite"), FILES_DIR: join(directory, "files"), OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "cloudfn-fixture", OIDC_CLIENT_SECRET: "", OIDC_CLIENT_AUTH_METHOD: "none", OIDC_ALLOW_INSECURE_LOCALHOST: "true" },
    stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`HTTP server readiness timeout: ${serverOutput.slice(-2000)}`)), 20_000);
    child.stdout.on("data", value => { serverOutput += String(value); if (String(value).includes("is listening")) { clearTimeout(timer); resolve(); } });
    child.stderr.on("data", value => { serverOutput += String(value); });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`HTTP server exited ${code}: ${serverOutput.slice(-2000)}`)); });
    child.once("error", reject);
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const stopped = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
  await stopped; clearTimeout(timer);
}
function call(path, identity, options = {}) {
  const headers = { ...(identity?.bearer ? { authorization: `Bearer ${identity.bearer}` } : identity?.cookie ? { cookie: identity.cookie, origin } : {}),
    ...(options.body !== undefined ? { "content-type": "application/json" } : options.bytes ? { "content-type": "application/octet-stream" } : {}), ...options.headers };
  return fetch(new URL(path, origin), { method: options.method ?? "GET", redirect: "manual", headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : options.bytes ? { body: options.bytes } : {}) });
}
async function data(path, identity, options, expected = 200) {
  const response = await call(path, identity, options);
  assert.equal(response.status, expected, `${options?.method ?? "GET"} ${path}: expected ${expected}, got ${response.status}`);
  return response.json();
}
async function login(subject) {
  const start = await call("/auth/oidc/start"); assert.equal(start.status, 303);
  const binding = start.headers.get("set-cookie").split(";")[0];
  const auth = new URL(start.headers.get("location")); auth.searchParams.set("fixture_subject", subject);
  const authorized = await fetch(auth, { redirect: "manual" }); assert.equal(authorized.status, 303);
  const callback = await fetch(authorized.headers.get("location"), { redirect: "manual", headers: { cookie: binding } });
  assert.equal(callback.status, 303, "OIDC callback");
  const cookie = callback.headers.getSetCookie().find(value => value.startsWith("cloudfn_session=")).split(";")[0];
  const identity = { cookie };
  return { ...identity, ...await data("/api/tenants", identity) };
}
const mutate = body => ({ method: "POST", body });

try {
  await start();
  const legacy = await data("/api/functions", bootstrap, mutate({ name: "legacy-personal", template: "hello" }), 201);
  const alice = await login("alice");
  const bob = await login("bob");
  assert.notEqual(alice.user.id, bob.user.id, "email must not link OIDC subjects");
  assert.notEqual(alice.defaultTenantId, bob.defaultTenantId);
  assert.equal((await call(`/api/functions/${legacy.function.id}`, alice)).status, 404, "OIDC user cannot claim legacy bootstrap scope");
  const owner = await data("/api/tenants", bootstrap);
  const team = (await data("/api/tenants", alice, mutate({ name: "HTTP test team", slug: "http-test-team" }), 201)).tenant;
  const root = `/api/tenants/${team.id}`;
  assert.equal((await call(`${root}/functions`, bob)).status, 404);
  assert.equal((await call(`${root}/functions`, bootstrap)).status, 404, "bootstrap is not a global bypass");
  const fn = (await data(`${root}/functions`, alice, mutate({ name: "team-function", template: "hello" }), 201)).function;
  const fnRoot = `${root}/functions/${fn.id}`;
  assert.equal((await call(`/api/tenants/${bob.defaultTenantId}/functions/${fn.id}`, bob)).status, 404);
  assert.equal((await call(`/api/functions/${fn.id}`, alice)).status, 404, "legacy route stays in personal tenant");
  const invite = await data(`${root}/invites`, alice, mutate({ role: "developer", targetUserId: bob.user.id }), 201);
  assert.equal((await call("/api/tenant-invites/accept", alice, mutate({ token: invite.token }))).status, 403);
  await data("/api/tenant-invites/preview", bob, mutate({ token: invite.token }));
  await data("/api/tenant-invites/accept", bob, mutate({ token: invite.token }));
  assert.equal((await call("/api/tenant-invites/accept", bob, mutate({ token: invite.token }))).status, 410);
  await data(`${root}/functions`, bob);
  assert.equal((await call(`${fnRoot}/publish`, bob, mutate({}))).status, 403);
  const test = await data(`${fnRoot}/test`, bob, mutate({ event: { name: "Developer" } }));
  assert.equal(test.invocation.status, "success");
  await data(`${fnRoot}/publish`, alice, mutate({}), 201);
  const named = `/t/${team.slug}/f/team-function?name=Team`;
  assert.equal((await call(named, bob)).status, 403);
  assert.equal((await data(named, alice)).message, "Hello, Team!");
  assert.equal((await call(named, { cookie: alice.cookie }, { headers: { origin: "https://other.example" } })).status, 403);
  for (const path of [`${fnRoot}/invoke///`, `/api/functions/${fn.id}/invoke`]) {
    assert.equal((await fetch(origin + path, { headers: { cookie: alice.cookie } })).status, 403, "all cookie GET invocation aliases require an origin proof");
  }
  assert.equal((await fetch(origin + named, { headers: { cookie: alice.cookie, "sec-fetch-site": "same-origin" } })).status, 200, "same-origin browser GET works without Origin");
  const createdKey = await data(`${root}/keys`, alice, mutate({ name: "upload service", functionIds: [fn.id], environments: ["production"], scopes: ["functions:invoke", "files:upload", "files:read"], expiresInDays: 1 }), 201);
  const key = { bearer: createdKey.token };
  assert.equal((await data(named, key)).message, "Hello, Team!");
  assert.equal((await call(`${fnRoot}/test`, key, mutate({ code: "export function handler(){return 'must not execute';}" }))).status, 403);
  assert.equal((await call(`${root}/keys`, key)).status, 403);
  assert.equal((await call(`/f/legacy-personal`, key)).status, 403);
  assert.equal((await call(`${fnRoot}/invoke?environment=test`, key)).status, 403);
  assert.equal((await call(`${fnRoot}/storage?environment=production`, key)).status, 403);
  assert.equal((await call(`${root}/functions`, alice, { headers: { authorization: "Bearer invalid" } })).status, 401, "invalid key must not fall back to cookie");
  const bytes = randomBytes(320 * 1024 + 17);
  const upload = await data(`${fnRoot}/files/uploads?environment=production`, key, mutate({ name: "tenant.bin", size: bytes.length, contentType: "application/octet-stream", requestId: randomUUID() }), 201);
  assert.ok(upload.uploadUrl.startsWith(`${fnRoot}/files/uploads/`));
  const uploadResponse = await call(upload.uploadUrl, key, { method: "PUT", bytes });
  assert.ok([200, 201].includes(uploadResponse.status), `upload status ${uploadResponse.status}`);
  const stored = (await uploadResponse.json()).file;
  assert.ok(stored.downloadPath.startsWith(`${fnRoot}/files/`));
  const downloaded = await call(stored.downloadPath, key); assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await call(stored.downloadPath, bob, { method: "HEAD" })).status, 403);
  assert.equal((await call(stored.downloadPath.replace(team.id, bob.defaultTenantId), bob)).status, 404);
  await data(`${root}/members/${bob.user.id}`, alice, { method: "PATCH", body: { role: "viewer" } });
  const viewer = await data(fnRoot, bob);
  assert.equal(JSON.stringify(viewer).includes("export async function"), false);
  assert.equal(viewer.function?.code, undefined);
  assert.equal((await call(`${fnRoot}/test`, bob, mutate({}))).status, 403);
  assert.equal((await call(`${root}/logs`, bob)).status, 403);
  assert.equal((await call(`${fnRoot}/files?environment=test`, bob)).status, 403);
  await data(`${root}/members/${bob.user.id}`, alice, { method: "DELETE" });
  assert.equal((await call(`${root}/functions`, bob)).status, 404);
  await data(`${root}/keys/${createdKey.key.id}`, alice, { method: "DELETE" });
  assert.equal((await call(named, key)).status, 401);
  const audit = await data(`${root}/audit`, alice);
  assert.ok(audit.events.some(event => event.action === "key.revoked" || event.action === "key.revoked".replace("key.", "api_key.")) || audit.events.some(event => /revoked/.test(event.action)));
  assert.equal(JSON.stringify(audit).includes(createdKey.token), false);
  const logout = await call("/auth/logout", bob, { method: "POST" }); assert.equal(logout.status, 303);
  assert.equal((await call("/api/tenants", bob)).status, 401);
  await stop(); await start();
  const persisted = await data("/api/tenants", alice);
  assert.equal(persisted.user.id, alice.user.id);
  assert.ok(persisted.tenants.some(value => value.id === team.id));
  assert.equal((await data("/api/tenants", bootstrap)).defaultTenantId, owner.defaultTenantId);
  await data(`/api/functions/${legacy.function.id}`, bootstrap);
  console.log("PASS tenancy HTTP: two OIDC identities, legacy namespace, invitation, roles, scoped keys, canonical binary upload, revocation and restart persistence");
} finally {
  await stop(); await new Promise(resolve => provider.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
