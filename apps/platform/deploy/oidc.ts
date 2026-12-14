import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { TrustedIdentity } from "../lib/tenant-types";
import { equalSecret } from "./auth";

export const OIDC_COOKIE = "cloudfn_oidc";
const TRANSACTION_SECONDS = 5 * 60;
const SIGNING_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  clientAuthMethod: "client_secret_basic" | "client_secret_post" | "none";
  redirectUri: string;
  allowInsecureLocalhost: boolean;
}

export class OidcError extends Error {
  constructor(readonly code: string) { super(code); }
}

function checkedUrl(value: string, allowInsecureLocalhost: boolean): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new OidcError("OIDC_INVALID_URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(allowInsecureLocalhost && loopback && url.protocol === "http:")) || url.username || url.password || url.hash) {
    throw new OidcError("OIDC_HTTPS_REQUIRED");
  }
  return url;
}

export function oidcConfigFromEnvironment(env: Record<string, string | undefined>, publicOrigin: string | undefined): OidcConfig | null {
  if (!env.OIDC_ISSUER && !env.OIDC_CLIENT_ID && !env.OIDC_CLIENT_SECRET) return null;
  if (!env.OIDC_ISSUER || !env.OIDC_CLIENT_ID || !publicOrigin) throw new OidcError("OIDC_ISSUER_CLIENT_ID_AND_PUBLIC_ORIGIN_REQUIRED");
  const allowInsecureLocalhost = env.OIDC_ALLOW_INSECURE_LOCALHOST === "true";
  const issuer = checkedUrl(env.OIDC_ISSUER, allowInsecureLocalhost);
  const origin = checkedUrl(publicOrigin, allowInsecureLocalhost);
  if (issuer.search || origin.search || origin.pathname !== "/" || env.OIDC_CLIENT_ID.length > 512 || (env.OIDC_CLIENT_SECRET?.length ?? 0) > 4096) {
    throw new OidcError("OIDC_INVALID_CONFIGURATION");
  }
  const clientAuthMethod = env.OIDC_CLIENT_AUTH_METHOD || (env.OIDC_CLIENT_SECRET ? "client_secret_basic" : "none");
  if (!["client_secret_basic", "client_secret_post", "none"].includes(clientAuthMethod) ||
      (clientAuthMethod !== "none" && !env.OIDC_CLIENT_SECRET) || (clientAuthMethod === "none" && env.OIDC_CLIENT_SECRET)) {
    throw new OidcError("OIDC_INVALID_CLIENT_AUTH_METHOD");
  }
  return { issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET,
    clientAuthMethod: clientAuthMethod as OidcConfig["clientAuthMethod"],
    redirectUri: new URL("/auth/oidc/callback", origin).href, allowInsecureLocalhost };
}

export function oidcCookie(value: string, secure: boolean, maxAge = TRANSACTION_SECONDS): string {
  return `${OIDC_COOKIE}=${value}; Path=/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

async function boundedFetch(url: string | URL, init: RequestInit = {}, maximum = 128 * 1024): Promise<Response> {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url, { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  const size = Number(response.headers.get("content-length"));
  if (Number.isFinite(size) && size > maximum) { await response.body?.cancel(); throw new OidcError("OIDC_RESPONSE_TOO_LARGE"); }
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  let total = 0;
  try {
    if (reader) for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw new OidcError("OIDC_RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new Response(bytes, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
}

async function fetchObject(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await boundedFetch(url, { ...init, headers: { Accept: "application/json", ...init.headers } });
  if (!response.ok) throw new OidcError("OIDC_PROVIDER_REQUEST_FAILED");
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OidcError("OIDC_INVALID_RESPONSE");
  return value as Record<string, unknown>;
}

interface Discovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
  algorithms: string[];
}
interface Transaction { verifier: string; nonce: string; cookieHash: string; expires: number }
function hash(value: string): string { return createHash("sha256").update(value).digest("base64url"); }

/** Self-host only. Hosted Sites continues to use the platform identity adapter. */
export class OidcClient {
  private discovery?: Promise<Discovery>;
  private readonly transactions = new Map<string, Transaction>();

  constructor(readonly config: OidcConfig) {}

  private metadata(): Promise<Discovery> {
    if (this.discovery) return this.discovery;
    const pending = (async () => {
      const meta = await fetchObject(`${this.config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
      if (meta.issuer !== this.config.issuer || !Array.isArray(meta.response_types_supported) || !meta.response_types_supported.includes("code")) {
        throw new OidcError("OIDC_DISCOVERY_MISMATCH");
      }
      if (Array.isArray(meta.code_challenge_methods_supported) && !meta.code_challenge_methods_supported.includes("S256")) throw new OidcError("OIDC_PKCE_REQUIRED");
      if (Array.isArray(meta.token_endpoint_auth_methods_supported) && !meta.token_endpoint_auth_methods_supported.includes(this.config.clientAuthMethod)) throw new OidcError("OIDC_CLIENT_AUTH_UNSUPPORTED");
      const algorithms = Array.isArray(meta.id_token_signing_alg_values_supported)
        ? SIGNING_ALGORITHMS.filter(value => (meta.id_token_signing_alg_values_supported as unknown[]).includes(value)) : ["RS256"];
      if (!algorithms.length) throw new OidcError("OIDC_SIGNING_ALGORITHM_UNSUPPORTED");
      const endpoint = (name: string) => {
        if (typeof meta[name] !== "string") throw new OidcError("OIDC_INVALID_DISCOVERY");
        return checkedUrl(meta[name], this.config.allowInsecureLocalhost).href;
      };
      return {
        authorizationEndpoint: endpoint("authorization_endpoint"), tokenEndpoint: endpoint("token_endpoint"), algorithms,
        jwks: createRemoteJWKSet(new URL(endpoint("jwks_uri")), {
          timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000,
          [customFetch]: (url, options) => boundedFetch(url, options, 512 * 1024),
        }),
      };
    })();
    this.discovery = pending;
    void pending.catch(() => { if (this.discovery === pending) this.discovery = undefined; });
    return pending;
  }

  async begin(now = Date.now()): Promise<{ authorizationUrl: string; cookie: string }> {
    const meta = await this.metadata();
    for (const [state, pending] of this.transactions) if (pending.expires <= now) this.transactions.delete(state);
    if (this.transactions.size >= 1000) throw new OidcError("OIDC_LOGIN_BUSY");
    const state = randomBytes(32).toString("base64url");
    const cookie = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    this.transactions.set(state, { verifier, nonce, cookieHash: hash(cookie), expires: now + TRANSACTION_SECONDS * 1000 });
    const url = new URL(meta.authorizationEndpoint);
    for (const [key, value] of Object.entries({ response_type: "code", client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri, scope: "openid profile email", state, nonce,
      code_challenge: hash(verifier), code_challenge_method: "S256" })) url.searchParams.set(key, value);
    return { authorizationUrl: url.href, cookie };
  }

  async complete(params: URLSearchParams, cookie: string, now = Date.now()): Promise<TrustedIdentity> {
    const state = params.get("state") ?? "";
    const code = params.get("code") ?? "";
    if (params.getAll("state").length !== 1 || state.length > 128 || cookie.length > 128) throw new OidcError("OIDC_INVALID_STATE");
    const pending = this.transactions.get(state);
    if (!pending || pending.expires <= now || !cookie || !equalSecret(hash(cookie), pending.cookieHash)) throw new OidcError("OIDC_INVALID_STATE");
    // Consumption happens before the token exchange. A callback cannot be replayed.
    this.transactions.delete(state);
    if (params.has("error") || params.getAll("code").length !== 1 || !code || code.length > 8192 ||
        (params.has("iss") && (params.getAll("iss").length !== 1 || params.get("iss") !== this.config.issuer))) throw new OidcError("OIDC_INVALID_CALLBACK");
    const meta = await this.metadata();
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId, code_verifier: pending.verifier });
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (this.config.clientAuthMethod === "client_secret_post") form.set("client_secret", this.config.clientSecret!);
    if (this.config.clientAuthMethod === "client_secret_basic") {
      const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
      headers.Authorization = `Basic ${Buffer.from(`${encode(this.config.clientId)}:${encode(this.config.clientSecret!)}`).toString("base64")}`;
    }
    const tokenResponse = await fetchObject(meta.tokenEndpoint, { method: "POST", headers, body: form });
    if (typeof tokenResponse.id_token !== "string" || tokenResponse.id_token.length > 32_768) throw new OidcError("OIDC_ID_TOKEN_REQUIRED");
    const { payload } = await jwtVerify(tokenResponse.id_token, meta.jwks, { issuer: this.config.issuer,
      audience: this.config.clientId, algorithms: meta.algorithms, requiredClaims: ["iss", "sub", "aud", "exp", "iat", "nonce"],
      clockTolerance: 5, maxTokenAge: "10m", currentDate: new Date(now) });
    if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255 || typeof payload.nonce !== "string" || !equalSecret(payload.nonce, pending.nonce) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== this.config.clientId) ||
        (payload.azp !== undefined && payload.azp !== this.config.clientId)) throw new OidcError("OIDC_IDENTITY_MISMATCH");
    const email = typeof payload.email === "string" && payload.email.length <= 254 ? payload.email : undefined;
    return { issuer: this.config.issuer, subject: payload.sub,
      displayName: typeof payload.name === "string" ? payload.name.slice(0, 120) : undefined,
      email, emailVerified: !!email && payload.email_verified === true };
  }
}
