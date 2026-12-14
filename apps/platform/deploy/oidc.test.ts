import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { OidcClient, oidcConfigFromEnvironment, oidcCookie } from "./oidc";

test("OIDC configuration is explicit, HTTPS by default, and never accepts a remote HTTP issuer", () => {
  assert.equal(oidcConfigFromEnvironment({}, undefined), null);
  assert.throws(() => oidcConfigFromEnvironment({ OIDC_CLIENT_ID: "client" }, "https://app.example"));
  assert.throws(() => oidcConfigFromEnvironment({ OIDC_CLIENT_ID: "client", OIDC_ISSUER: "http://identity.example" }, "https://app.example"));
  assert.throws(() => oidcConfigFromEnvironment({ OIDC_CLIENT_ID: "client", OIDC_ISSUER: "http://identity.example", OIDC_ALLOW_INSECURE_LOCALHOST: "true" }, "https://app.example"));
  assert.throws(() => oidcConfigFromEnvironment({ OIDC_CLIENT_ID: "client", OIDC_ISSUER: "https://identity.example", OIDC_CLIENT_SECRET: "secret", OIDC_CLIENT_AUTH_METHOD: "none" }, "https://app.example"));
  const config = oidcConfigFromEnvironment({ OIDC_CLIENT_ID: "client", OIDC_ISSUER: "https://identity.example" }, "https://app.example");
  assert.equal(config?.clientAuthMethod, "none");
  assert.equal(config?.redirectUri, "https://app.example/auth/oidc/callback");
  assert.match(oidcCookie("binding", true), /HttpOnly; SameSite=Lax; Max-Age=300; Secure$/);
});

test("real OIDC code exchange validates PKCE, one-use state, issuer, audience, nonce and JWT signatures", async t => {
  const pair = await generateKeyPair("ES256");
  const wrongPair = await generateKeyPair("ES256");
  const publicKey = { ...await exportJWK(pair.publicKey), kid: "test-key", alg: "ES256", use: "sig" };
  const codes = new Map<string, { challenge: string; nonce: string; claims: Record<string, unknown>; badSignature?: boolean }>();
  let exchanges = 0;
  let issuer = "";
  const server = createServer(async (request, response) => {
    try {
      response.setHeader("content-type", "application/json");
      if (request.url === "/.well-known/openid-configuration") {
        response.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], id_token_signing_alg_values_supported: ["ES256"], token_endpoint_auth_methods_supported: ["none"] })); return;
      }
      if (request.url === "/jwks") { response.end(JSON.stringify({ keys: [publicKey] })); return; }
      if (request.url !== "/token" || request.method !== "POST") { response.writeHead(404); response.end("{}"); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      const code = body.get("code") ?? "";
      const flow = codes.get(code); codes.delete(code); exchanges++;
      assert.ok(flow);
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("client_id"), "cloudfn-test");
      assert.equal(body.get("redirect_uri"), "http://127.0.0.1:3000/auth/oidc/callback");
      assert.equal(createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url"), flow.challenge);
      const now = Math.floor(Date.now() / 1000);
      const id_token = await new SignJWT({ iss: issuer, sub: "user-a", aud: "cloudfn-test", iat: now, exp: now + 300,
        nonce: flow.nonce, name: "Alice", email: "shared@example.test", email_verified: true, ...flow.claims })
        .setProtectedHeader({ alg: "ES256", kid: "test-key" }).sign(flow.badSignature ? wrongPair.privateKey : pair.privateKey);
      response.end(JSON.stringify({ id_token, access_token: "unused-provider-token", token_type: "Bearer" }));
    } catch { response.writeHead(400); response.end(JSON.stringify({ error: "invalid_grant" })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  issuer = `http://127.0.0.1:${address.port}`;
  const config = oidcConfigFromEnvironment({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "cloudfn-test", OIDC_ALLOW_INSECURE_LOCALHOST: "true" }, "http://127.0.0.1:3000")!;
  const client = new OidcClient(config);
  const flow = async (claims: Record<string, unknown> = {}, badSignature = false) => {
    const started = await client.begin();
    const auth = new URL(started.authorizationUrl);
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("scope"), "openid profile email");
    const code = randomUUID();
    codes.set(code, { challenge: auth.searchParams.get("code_challenge")!, nonce: auth.searchParams.get("nonce")!, claims, badSignature });
    return { cookie: started.cookie, params: new URLSearchParams({ code, state: auth.searchParams.get("state")!, iss: issuer }) };
  };
  try {
    await t.test("valid login, wrong cookie rejection, and callback replay protection", async () => {
      const login = await flow();
      await assert.rejects(client.complete(login.params, "wrong-browser"), /OIDC_INVALID_STATE/);
      const identity = await client.complete(login.params, login.cookie);
      assert.deepEqual(identity, { issuer, subject: "user-a", displayName: "Alice", email: "shared@example.test", emailVerified: true });
      const count = exchanges;
      await assert.rejects(client.complete(login.params, login.cookie), /OIDC_INVALID_STATE/);
      assert.equal(exchanges, count);
    });
    await t.test("a second subject with the same email remains a separate identity", async () => {
      const login = await flow({ sub: "user-b", email_verified: false });
      const identity = await client.complete(login.params, login.cookie);
      assert.equal(identity.subject, "user-b");
      assert.equal(identity.emailVerified, false);
      assert.equal(identity.legacyScopeId, undefined);
    });
    await t.test("expired state fails before a token exchange", async () => {
      const login = await flow(); const count = exchanges;
      await assert.rejects(client.complete(login.params, login.cookie, Date.now() + 301_000), /OIDC_INVALID_STATE/);
      assert.equal(exchanges, count);
    });
    for (const [name, claims] of Object.entries({
      issuer: { iss: "https://other.example" }, audience: { aud: "other-client" }, nonce: { nonce: "other-nonce" },
      authorizedParty: { azp: "other-client" }, multipleAudiences: { aud: ["cloudfn-test", "other-client"] },
      expired: { exp: Math.floor(Date.now() / 1000) - 60 }, futureIssuedAt: { iat: Math.floor(Date.now() / 1000) + 3600 }, missingNonce: { nonce: null },
    })) await t.test(`rejects invalid ${name}`, async () => {
      const login = await flow(claims);
      await assert.rejects(client.complete(login.params, login.cookie));
    });
    await t.test("rejects a signature from a different key", async () => {
      const login = await flow({}, true);
      await assert.rejects(client.complete(login.params, login.cookie));
    });
    await t.test("rejects duplicate state and issuer response mix-up", async () => {
      const login = await flow(); login.params.append("state", login.params.get("state")!);
      await assert.rejects(client.complete(login.params, login.cookie), /OIDC_INVALID_STATE/);
      const another = await flow(); another.params.set("iss", "https://other.example");
      await assert.rejects(client.complete(another.params, another.cookie), /OIDC_INVALID_CALLBACK/);
    });
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
