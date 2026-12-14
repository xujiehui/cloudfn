/** Coarse, pre-authentication protection. Never use a client-claimed tenant/key. */
export interface IngressLimits {
  httpInflightLimit: number;
  fileTransferConcurrency: number;
  globalRequestsPerMinute: number;
  sourceRequestsPerMinute: number;
  sourceKeysLimit: number;
}

export const DEFAULT_INGRESS_LIMITS: Readonly<IngressLimits> = Object.freeze({
  httpInflightLimit: 64,
  fileTransferConcurrency: 4,
  globalRequestsPerMinute: 6000,
  sourceRequestsPerMinute: 600,
  sourceKeysLimit: 4096,
});

export type IngressKind = "http" | "file";
export interface IngressRejection {
  ok: false;
  status: 429 | 503;
  code: "INGRESS_RATE_LIMITED" | "INGRESS_SOURCE_LIMIT" | "HTTP_BUSY" | "FILE_TRANSFER_BUSY" | "SERVICE_STOPPING";
  message: string;
  retryAfter: number;
}
export type IngressDecision = { ok: true; release: (status?: number) => void } | IngressRejection;
export interface IngressSnapshot {
  enabled: boolean;
  stopping: boolean;
  limits: IngressLimits;
  inflight: { http: number; file: number };
  peaks: { http: number; file: number };
  requests: number;
  accepted: number;
  completed: number;
  rejected: Record<IngressRejection["code"], number>;
  responses: { informational: number; success: number; redirect: number; clientError: number; serverError: number; disconnected: number };
  rateSources: number;
  /** Last 512 completed accepted requests per class, including stream sending. */
  latencyMs: { http: IngressLatency; file: IngressLatency };
}
export interface IngressLatency { sampleCount: number; windowSize: number; p50: number; p95: number; p99: number; max: number }

export function isFileTransferRoute(pathname: string, method: string): boolean {
  const path = pathname.replace(/\/+$/, "");
  return (method === "PUT" && /^\/api\/(?:tenants\/[^/]+\/)?functions\/[^/]+\/files\/uploads\/[^/]+\/content$/.test(path))
    || (["GET", "HEAD"].includes(method) && /^\/api\/(?:tenants\/[^/]+\/)?functions\/[^/]+\/files\/[^/]+\/content$/.test(path));
}

export function ingressErrorBody(rejection: IngressRejection, requestId: string) {
  return { error: { code: rejection.code, message: rejection.message }, source: "cloudfn", requestId, executionState: "not_started" as const };
}

/**
 * A fixed-size, fixed-minute source table and two separate in-flight budgets.
 * Source identities are used only for coarse protection, not authorization.
 * The minute rollover clears at most sourceKeysLimit entries; there is no
 * per-request scan, unbounded label cardinality, timer, or rejection DB write.
 */
export class IngressGuard {
  private readonly limits: IngressLimits;
  private readonly enabled: boolean;
  private readonly now: () => number;
  private window = -1;
  private globalCount = 0;
  private readonly sources = new Map<string, number>();
  private stopping = false;
  private http = 0;
  private file = 0;
  private httpPeak = 0;
  private filePeak = 0;
  private requests = 0;
  private accepted = 0;
  private completed = 0;
  private readonly latencies = { http: [] as number[], file: [] as number[] };
  private readonly latencyCursor = { http: 0, file: 0 };
  private readonly rejected: IngressSnapshot["rejected"] = { INGRESS_RATE_LIMITED: 0, INGRESS_SOURCE_LIMIT: 0, HTTP_BUSY: 0, FILE_TRANSFER_BUSY: 0, SERVICE_STOPPING: 0 };
  private readonly responses: IngressSnapshot["responses"] = { informational: 0, success: 0, redirect: 0, clientError: 0, serverError: 0, disconnected: 0 };

  constructor(options: Partial<IngressLimits> & { enabled?: boolean; now?: () => number } = {}) {
    this.enabled = options.enabled ?? true;
    this.now = options.now ?? Date.now;
    this.limits = { ...DEFAULT_INGRESS_LIMITS };
    for (const key of Object.keys(this.limits) as Array<keyof IngressLimits>) {
      const value = options[key] ?? this.limits[key];
      const maximum = key === "httpInflightLimit" ? 1024 : key === "fileTransferConcurrency" ? 64 : key === "sourceKeysLimit" ? 65_536 : 1_000_000;
      if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`INVALID_INGRESS_${key}`);
      this.limits[key] = value;
    }
  }

  enter(kind: IngressKind, sourceKey: string): IngressDecision {
    this.requests++;
    if (this.stopping) return this.reject("SERVICE_STOPPING", 503, "服务正在停止，请稍后重试。", 1);
    if (this.enabled) {
      const now = this.now();
      const window = Math.floor(now / 60_000);
      if (window !== this.window) { this.window = window; this.globalCount = 0; this.sources.clear(); }
      const retryAfter = Math.max(1, Math.ceil(((window + 1) * 60_000 - now) / 1000));
      if (++this.globalCount > this.limits.globalRequestsPerMinute) return this.reject("INGRESS_RATE_LIMITED", 429, "入口请求过于频繁，请按 Retry-After 重试。", retryAfter);
      const source = typeof sourceKey === "string" && sourceKey.length > 0 && sourceKey.length <= 128 ? sourceKey : "unknown";
      const previous = this.sources.get(source);
      if (previous === undefined && this.sources.size >= this.limits.sourceKeysLimit) return this.reject("INGRESS_SOURCE_LIMIT", 503, "入口来源预算已满，请稍后重试。", retryAfter);
      this.sources.set(source, (previous ?? 0) + 1);
      if ((previous ?? 0) + 1 > this.limits.sourceRequestsPerMinute) return this.reject("INGRESS_RATE_LIMITED", 429, "此来源请求过于频繁，请按 Retry-After 重试。", retryAfter);
      if (kind === "file" && this.file >= this.limits.fileTransferConcurrency) return this.reject("FILE_TRANSFER_BUSY", 503, "文件传输名额已满，请稍后重试。", 1);
      if (kind === "http" && this.http >= this.limits.httpInflightLimit) return this.reject("HTTP_BUSY", 503, "HTTP 在途请求已满，请稍后重试。", 1);
    }
    if (kind === "file") this.filePeak = Math.max(this.filePeak, ++this.file);
    else this.httpPeak = Math.max(this.httpPeak, ++this.http);
    this.accepted++;
    const startedAt = this.now();
    let released = false;
    return { ok: true, release: (status?: number) => {
      if (released) return;
      released = true;
      if (kind === "file") this.file--; else this.http--;
      this.completed++;
      const samples = this.latencies[kind];
      const duration = Math.max(0, this.now() - startedAt);
      if (samples.length < 512) samples.push(duration);
      else { samples[this.latencyCursor[kind]] = duration; this.latencyCursor[kind] = (this.latencyCursor[kind] + 1) % 512; }
      if (status === undefined || status < 100 || status > 599) this.responses.disconnected++;
      else if (status < 200) this.responses.informational++;
      else if (status < 300) this.responses.success++;
      else if (status < 400) this.responses.redirect++;
      else if (status < 500) this.responses.clientError++;
      else this.responses.serverError++;
    } };
  }

  private reject(code: IngressRejection["code"], status: 429 | 503, message: string, retryAfter: number): IngressRejection {
    this.rejected[code]++;
    return { ok: false, status, code, message, retryAfter };
  }

  stop(): void { this.stopping = true; }

  snapshot(): IngressSnapshot {
    const latency = (values: number[]): IngressLatency => {
      const sorted = values.slice().sort((a, b) => a - b);
      const percentile = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
      return { sampleCount: sorted.length, windowSize: 512, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1) ?? 0 };
    };
    return { enabled: this.enabled, stopping: this.stopping, limits: { ...this.limits },
      inflight: { http: this.http, file: this.file }, peaks: { http: this.httpPeak, file: this.filePeak },
      requests: this.requests, accepted: this.accepted, completed: this.completed,
      rejected: { ...this.rejected }, responses: { ...this.responses }, rateSources: this.sources.size,
      latencyMs: { http: latency(this.latencies.http), file: latency(this.latencies.file) } };
  }
}
