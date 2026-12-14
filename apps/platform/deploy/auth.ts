import { createHash, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "cloudfn_session";
export const SESSION_SECONDS = 8 * 60 * 60;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function equalSecret(left: string, right: string): boolean {
  return timingSafeEqual(digest(left), digest(right));
}

export function cookieValue(header: string | undefined, name = SESSION_COOKIE): string {
  for (const entry of (header ?? "").split(";")) {
    const separator = entry.indexOf("=");
    if (separator !== -1 && entry.slice(0, separator).trim() === name) {
      return entry.slice(separator + 1).trim();
    }
  }
  return "";
}

export function sessionCookie(value: string, secure: boolean, maxAge = SESSION_SECONDS): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function bearerToken(header: string | undefined): string | null {
  if (!header?.startsWith("Bearer ") || header.length > 8192) return null;
  return header.slice(7);
}

export function validOrigin(origin: string | undefined, expectedOrigin: string): boolean {
  if (!origin) return false;
  try { return new URL(origin).origin === expectedOrigin; } catch { return false; }
}
