import { env } from "cloudflare:workers";
import { d1Database } from "./database";
import { handleTenantService } from "./tenant-gateway";
import { CLOUDFLARE_EXECUTION_CONCURRENCY, executeCloudflare, validateCloudflare } from "./cloudflare-sandbox";
import { R2FileStore } from "./r2-file-store";
import { ExecutionScheduler } from "./execution-scheduler";
import { IngressGuard } from "./ingress";
import { handleHostedAdmission } from "./hosted-admission";

// These budgets are isolate-local. D1 tenant leases remain cross-isolate.
const scheduler = new ExecutionScheduler({ capacity: CLOUDFLARE_EXECUTION_CONCURRENCY });
// Sites dispatch is a proxy boundary; caller forwarding headers are untrusted.
const ingress = new IngressGuard({ sourceRequestsPerMinute: 6000 });

export async function handleSiteRequest(request: Request) {
  const requestId = crypto.randomUUID();
  return handleHostedAdmission(request, { guard: ingress, sourceKey: "sites-dispatch", requestId,
    handle: bounded => dispatchSiteRequest(bounded, requestId) });
}

async function dispatchSiteRequest(request: Request, requestId: string) {
  // The hosting dispatch authenticates visitors and supplies these headers.
  // Self-hosting uses its own token adapter and must never trust these headers.
  const ownerId = request.headers.get("oai-authenticated-user-id") ?? "";
  if (!ownerId && !request.headers.has("authorization") && new URL(request.url).pathname !== "/api/health") {
    return Response.json({ error: { code: "UNAUTHORIZED", message: "请先使用站点账号登录。此私密部署的 API 需登录身份。" } }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  if (!env.DB) return Response.json({ error: { code: "STORAGE_UNAVAILABLE", message: "数据服务尚未准备完成。" } }, { status: 503 });
  return handleTenantService(request, { db: d1Database(env.DB), scheduler, requestId,
    ...(ownerId ? { identity: { issuer: "cloudfn:sites", subject: ownerId, legacyScopeId: ownerId,
      displayName: request.headers.get("oai-authenticated-user-name") ?? undefined,
      email: request.headers.get("oai-authenticated-user-email"), emailVerified: false } } : {}),
    execute: executeCloudflare, validate: validateCloudflare, deploymentMode: "hosted", fileStore: env.FILES ? new R2FileStore(env.FILES) : undefined, fileUploadsEnabled: env.FILE_UPLOADS_ENABLED !== "false" });
}
