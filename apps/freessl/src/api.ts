export type User = {
  id: string;
  email: string;
  admin: boolean;
  disabled: boolean;
};
export type Credential = {
  id: string;
  name: string;
  provider: string;
  zone: string;
  status: string;
  error: string;
  disabled: boolean;
};
export type Binding = { domain: string; credentialId: string };
export type Version = {
  id: string;
  notBefore: number;
  notAfter: number;
  serial: string;
  revoked: boolean;
  createdAt: number;
};
export type Certificate = {
  validationMethod: "dns_api" | "manual_dns" | "cname";
  delegations: DNSDelegation[];
  id: string;
  name: string;
  domains: string[];
  keyType: string;
  autoRenew: boolean;
  status: string;
  latestVersion: string | null;
  error: string;
  renewAt: number;
  createdAt: number;
  bindings: Binding[];
  versions: Version[];
};
export type DNSDelegation = {
  id: string;
  domain: string;
  name: string;
  target: string;
  status: string;
  error: string;
  disabled: boolean;
  verifiedAt: number;
};
export type ManualDNS = {
  jobId: string;
  status: string;
  expiresAt: number;
  records: {
    domain: string;
    name: string;
    type: string;
    value: string;
    purpose: string;
  }[];
};
export type Job = {
  id: string;
  kind: string;
  status: string;
  stage: string;
  error: string;
  attempts: number;
  nextAt: number;
  createdAt: number;
};
export type Config = {
  environment: string;
  cnameDelegationAvailable: boolean;
  operatorName: string;
  contact: string;
  maxCertificatesPerUser: number;
  maxDomains: number;
  dailyOrders: number;
};
export type Overview = {
  failedTasks: Job[];
  users: number;
  certificates: number;
  queuedJobs: number;
  runningJobs: number;
  failedJobs: number;
  pendingDNSCleanup: number;
  failedMail: number;
  accounts: User[];
  audit: { userId: string; action: string; target: string; at: number }[];
};
export class APIError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T>(
  url: string,
  method = "GET",
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      ...(method !== "GET" ? { "Content-Type": "application/json" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => {
    throw new APIError(
      "invalid_response",
      "服务响应未完整返回，请稍后重试。",
      response.status,
    );
  });
  if (!response.ok)
    throw new APIError(
      data.code || "request_failed",
      data.message || "请求失败，请稍后重试",
      response.status,
    );
  return data as T;
}
export const providers: Record<string, string> = {
  dnspod: "腾讯云 DNSPod",
  alidns: "阿里云 DNS",
  cloudflare: "Cloudflare",
};
export const date = (seconds: number) =>
  seconds
    ? new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false })
    : "—";
