import type { TenantSummary, UserPrincipal } from "@cloudfn/contracts/tenancy";

export interface TenantBootstrap {
  user: Omit<UserPrincipal, "kind" | "userId"> & { id: string };
  tenants: TenantSummary[];
  defaultTenantId: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if ("message" in value) return String(value.message);
    if ("error" in value) return errorText(value.error);
  }
  return "请求未完成，请稍后重试。";
}

export async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (!path.startsWith("/api/") || path.startsWith("//") || /[\\\r\n]/.test(path)) throw new Error("无效的 API 地址。");
  const response = await fetch(path, { credentials: "same-origin", redirect: "error", cache: "no-store", ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers } });
  const text = await response.text();
  if (options.signal?.aborted) throw new DOMException("请求已取消。", "AbortError");
  let data: Record<string, unknown>;
  try { data = text ? JSON.parse(text) : {}; }
  catch { throw new ApiError(response.status === 401 || response.status === 403 ? "登录状态已失效，请刷新页面重新登录。" : "服务返回了无法读取的响应，请重试。", response.status); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ApiError("服务返回了无效的 API 响应。", response.status);
  if (!response.ok) {
    const detail = data.error && typeof data.error === "object" ? data.error as Record<string, unknown> : null;
    throw new ApiError(errorText(data.error ?? data.message ?? "请求失败（" + response.status + "）"), response.status, typeof detail?.code === "string" ? detail.code : typeof data.code === "string" ? data.code : undefined);
  }
  return data as T;
}

/** The selected workspace is explicit in every business URL; there is no global mutable scope. */
export function tenantApiPath(tenantId: string, suffix = ""): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenantId) || suffix && !suffix.startsWith("/") || /[\\\r\n#]/.test(suffix)) throw new Error("无效的工作空间地址。");
  for (const segment of suffix.split("?")[0].split("/").slice(1)) {
    let decoded: string; try { decoded = decodeURIComponent(segment); } catch { throw new Error("无效的工作空间地址。"); }
    if (!decoded || decoded === "." || decoded === ".." || /[\\/]/.test(decoded)) throw new Error("无效的工作空间地址。");
  }
  return "/api/tenants/" + encodeURIComponent(tenantId) + suffix;
}

export const ROLE_LABEL = { owner: "所有者", admin: "管理员", developer: "开发者", viewer: "查看者" } as const;
export const ROLE_DESCRIPTION = {
  owner: "工作空间生命周期与所有管理能力",
  admin: "发布、生产数据、成员及服务密钥管理",
  developer: "草稿、调试、测试数据与测试文件",
  viewer: "仅查看函数和工作空间元数据，不能执行函数或读取业务数据",
} as const;
