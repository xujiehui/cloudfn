/** CloudFn upload client. Author source: packages/upload-client/src/cloudfn-upload.js. */
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
const FUNCTION_PATH = /^\/f\/[a-z][a-z0-9-]{1,47}$/;
const TENANT_FUNCTION_PATH = /^\/t\/([a-z][a-z0-9-]{2,47})\/f\/[a-z][a-z0-9-]{1,47}$/;
const INVOKE_PATH = /^\/api\/tenants\/([A-Za-z0-9_-]{1,128})\/functions\/([A-Za-z0-9_-]{1,128})\/invoke$/;
const TENANT_UPLOAD_PATH = /^\/api\/tenants\/([A-Za-z0-9_-]{1,128})\/functions\/([A-Za-z0-9_-]{1,128})\/files\/uploads\/([A-Za-z0-9_-]{1,128})\/content\?environment=(test|production)$/;
const UPLOAD_PATH = /^\/api\/functions\/([A-Za-z0-9_-]{1,128})\/files\/uploads\/([A-Za-z0-9_-]{1,128})\/content\?environment=production$/;
const STATUSES = new Set(["pending", "uploading", "ready", "reconciling", "deleting", "deleted", "failed"]);

/** @typedef {'creating'|'uploading'|'checking'|'completing'|'ready'} UploadStage */
/** @typedef {{uploadId:string,fileId:string,status:string,uploadUrl:string,expiresAt:string,file?:Record<string,any>|null,reused?:boolean,error?:{code:string,message:string}}} UploadSession */
/** @typedef {{code?:string,status?:number,recoverable?:boolean,requestId?:string,uploadId?:string,session?:UploadSession,stage?:UploadStage,cause?:unknown}} ErrorDetails */
export class UploadClientError extends Error {
  /** @param {string} message @param {ErrorDetails} [details] */
  constructor(message, details = {}) {
    super(message);
    this.name = "UploadClientError";
    this.code = details.code ?? "UPLOAD_ERROR";
    this.status = details.status ?? 0;
    this.recoverable = details.recoverable ?? false;
    this.requestId = details.requestId;
    this.uploadId = details.uploadId;
    this.session = details.session;
    this.stage = details.stage;
    this.cause = details.cause;
  }
}
const invalid = (message) => new UploadClientError(message, { code: "CLIENT_INVALID_REQUEST" });
function identifier(value, label) { if (typeof value !== "string" || !IDENTIFIER.test(value)) throw invalid(label + " 必须是 1–128 位字母、数字、下划线或连字符。"); return value; }
function uncertain(error) { return error instanceof UploadClientError && error.code !== "UPLOAD_RESULT_UNKNOWN" && (["NETWORK_ERROR", "REQUEST_TIMEOUT", "INVALID_RESPONSE"].includes(error.code) || error.status >= 500); }

/**
 * Browser: endpoint must be on the current origin. Node: an absolute HTTP(S)
 * endpoint binds the trusted origin. Returned upload URLs must remain relative.
 * Canonical /t/:slug/f/:name endpoints require an explicit tenantId from the console.
 * @param {{endpoint:string,tenantId?:string,functionId?:string,fetch?:typeof globalThis.fetch,headers?:HeadersInit}} options
 */
export function createUploadClient(options) {
  if (!options || typeof options.endpoint !== "string") throw invalid("请提供云函数 endpoint。");
  if (/[\\\r\n\t]/.test(options.endpoint) || /(?:^|\/)(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(options.endpoint)) throw invalid("endpoint 不能包含路径跳转或转义分隔符。");
  const browserOrigin = typeof window !== "undefined" ? window.location.origin : null;
  let endpoint;
  try { endpoint = browserOrigin ? new URL(options.endpoint, browserOrigin) : new URL(options.endpoint); } catch { throw invalid("Node 客户端需要绝对 HTTP(S) 地址；浏览器可使用 /t/工作空间/f/file-upload。"); }
  const invokePath = INVOKE_PATH.exec(endpoint.pathname);
  const invokeEnvironment = /^\?environment=(test|production)$/.exec(endpoint.search);
  const canonical = TENANT_FUNCTION_PATH.test(endpoint.pathname) || !!invokePath;
  const environment = invokePath ? invokeEnvironment?.[1] : "production";
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || (invokePath ? !invokeEnvironment : !!endpoint.search) || endpoint.hash || !(canonical || FUNCTION_PATH.test(endpoint.pathname)) || browserOrigin && endpoint.origin !== browserOrigin) throw invalid("endpoint 必须是同源 /t/<工作空间标识>/f/<函数名> 或个人空间旧入口；也支持 /api/tenants/:id/functions/:id/invoke?environment=test|production；不能含凭据、额外查询参数或外部浏览器来源。");
  const tenantId = canonical ? identifier(options.tenantId ?? invokePath?.[1], "tenantId") : undefined;
  if (invokePath && tenantId !== invokePath[1]) throw invalid("调用地址与 tenantId 不一致。");
  if (!canonical && options.tenantId !== undefined) throw invalid("指定 tenantId 时必须使用 /t/<工作空间标识>/f/<函数名>，不能使用个人空间旧入口。");
  const fetcher = options.fetch ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetcher !== "function") throw invalid("当前环境没有可用的 fetch。");
  const headers = new Headers(options.headers);
  const requests = new Map();
  let functionId = options.functionId === undefined ? invokePath?.[2] : identifier(options.functionId, "functionId");
  if (invokePath && functionId !== invokePath[2]) throw invalid("调用地址与 functionId 不一致。");

  function sessionOf(value, expectedUploadId) {
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.uploadId !== "string" || !IDENTIFIER.test(value.uploadId) || typeof value.fileId !== "string" || !IDENTIFIER.test(value.fileId) || !STATUSES.has(value.status)) throw new UploadClientError("云函数返回了无效的上传会话。", { code: "INVALID_RESPONSE", recoverable: true });
    const match = typeof value.uploadUrl === "string" ? (canonical ? TENANT_UPLOAD_PATH : UPLOAD_PATH).exec(value.uploadUrl) : null;
    const scopedFunction = match?.[canonical ? 2 : 1];
    const scopedUpload = match?.[canonical ? 3 : 2];
    if (!match || canonical && (match[1] !== tenantId || match[4] !== environment) || scopedUpload !== value.uploadId || expectedUploadId && value.uploadId !== expectedUploadId || functionId && scopedFunction !== functionId) throw new UploadClientError("拒绝使用与工作空间、函数、环境或会话不一致的上传地址。", { code: "UNSAFE_UPLOAD_URL", uploadId: value.uploadId });
    functionId = scopedFunction;
    if (value.status === "ready" && (!value.file || value.file.status !== "ready" || value.file.id !== value.fileId)) throw new UploadClientError("上传会话尚未提供有效的可用文件信息。", { code: "INVALID_RESPONSE", recoverable: true, uploadId: value.uploadId });
    return /** @type {UploadSession} */ (value);
  }
  function completeOf(value, expectedFileId) {
    if (!value || typeof value !== "object" || !value.file || value.file.status !== "ready" || typeof value.file.id !== "string" || !IDENTIFIER.test(value.file.id) || expectedFileId && value.file.id !== expectedFileId || !value.record || value.record.key !== "file:" + value.file.id || value.record.value?.fileId !== value.file.id || typeof value.reused !== "boolean") throw new UploadClientError("完成响应缺少已确认文件或匹配的业务引用。", { code: "INVALID_RESPONSE", recoverable: true });
    return value;
  }
  async function request(url, body, signal, binary = false) {
    if (signal?.aborted) throw new UploadClientError("传输已停止。停止本地等待不等于取消服务端会话。", { code: "REQUEST_ABORTED", recoverable: true });
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, binary ? 80_000 : 20_000);
    const requestHeaders = new Headers(headers);
    requestHeaders.set("content-type", binary ? "application/octet-stream" : "application/json");
    try {
      const response = await fetcher(url, { method: binary ? "PUT" : "POST", body: binary ? body : JSON.stringify(body), headers: requestHeaders, signal: controller.signal, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store" });
      const tenantHeader = response.headers.get("x-cloudfn-tenant-id");
      if (tenantId && tenantHeader && tenantHeader !== tenantId) throw new UploadClientError("响应来自不同工作空间，已停止传输。", { code: "TENANT_MISMATCH" });
      const text = await response.text();
      let value;
      try { value = text ? JSON.parse(text) : null; } catch {
        throw new UploadClientError(response.status === 401 ? "登录已失效，请重新登录后检查原上传会话。" : "服务返回了无法读取的响应，操作结果可能尚未确认。", { code: response.status === 401 ? "UNAUTHORIZED" : "INVALID_RESPONSE", status: response.status, recoverable: response.status !== 401 });
      }
      if (!response.ok) throw new UploadClientError(value?.error?.message ?? "请求失败（" + response.status + "）。", { code: value?.error?.code ?? "HTTP_ERROR", status: response.status, recoverable: response.status >= 500 || response.status === 429 || value?.error?.code === "FILE_NOT_READY" });
      return value;
    } catch (error) {
      if (error instanceof UploadClientError) throw error;
      if (controller.signal.aborted) throw new UploadClientError(signal?.aborted ? "传输已停止。请检查原会话，或明确取消服务端上传。" : "等待响应超时，操作可能已完成。", { code: signal?.aborted ? "REQUEST_ABORTED" : "REQUEST_TIMEOUT", recoverable: true, cause: error });
      throw new UploadClientError("网络响应丢失，操作结果尚未确认。", { code: "NETWORK_ERROR", recoverable: true, cause: error });
    } finally { clearTimeout(timeout); signal?.removeEventListener("abort", abort); }
  }
  async function invoke(action, payload, signal) { return request(endpoint.href, { action, ...payload }, signal); }
  function annotate(error, details) {
    const source = error instanceof UploadClientError ? error : new UploadClientError(error instanceof Error ? error.message : "操作未完成。", { code: "CLIENT_ERROR", cause: error });
    return new UploadClientError(source.message, { code: source.code, status: source.status, recoverable: source.recoverable, cause: source, requestId: source.requestId, uploadId: source.uploadId, session: source.session, stage: source.stage, ...details });
  }
  /** @param {string} uploadId @param {{signal?:AbortSignal}} [options] */
  async function getUpload(uploadId, options = {}) {
    identifier(uploadId, "uploadId");
    try { return sessionOf(await invoke("getUpload", { uploadId }, options.signal), uploadId); }
    catch (error) { throw annotate(error, { uploadId, requestId: requests.get(uploadId) }); }
  }
  /** @param {string} uploadId @param {{signal?:AbortSignal}} [options] */
  async function cancelUpload(uploadId, options = {}) {
    identifier(uploadId, "uploadId");
    try {
      const value = await invoke("cancelUpload", { uploadId }, options.signal);
      if (!value || typeof value.deleted !== "boolean" || typeof value.pending !== "boolean") throw new UploadClientError("取消结果尚未确认，请检查原会话。", { code: "INVALID_RESPONSE", recoverable: true });
      return value;
    } catch (error) { throw annotate(error, { uploadId, requestId: requests.get(uploadId) }); }
  }
  /** @param {string} uploadId @param {{signal?:AbortSignal}} [options] */
  async function completeUpload(uploadId, options = {}) {
    identifier(uploadId, "uploadId");
    try { return completeOf(await invoke("completeUpload", { uploadId }, options.signal)); }
    catch (error) { throw annotate(error, { uploadId, requestId: requests.get(uploadId), stage: "completing" }); }
  }
  /**
   * Keep requestId stable for this file and attempt. Callbacks are synchronous.
   * Fetch provides stages, not a claimed byte-upload percentage.
   * @param {File} file
   * @param {{requestId:string,signal?:AbortSignal,onSession?:(session:UploadSession)=>void,onStage?:(stage:UploadStage)=>void}} options
   */
  async function uploadFile(file, options) {
    const requestId = identifier(options?.requestId, "requestId");
    if (!file || typeof file.name !== "string" || typeof file.arrayBuffer !== "function" || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 10_485_760 || !file.name.trim() || new TextEncoder().encode(file.name).length > 200 || /[\\/\u0000-\u001f\u007f]/.test(file.name)) throw annotate(invalid("文件须有有效名称，名称最多 200 个 UTF-8 字节，单文件最多 10 MiB。"), { requestId });
    const contentType = file.type || "application/octet-stream";
    if (contentType.length > 100 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)) throw annotate(invalid("文件内容类型无效。"), { requestId });
    if (options.onSession !== undefined && typeof options.onSession !== "function" || options.onStage !== undefined && typeof options.onStage !== "function") throw annotate(invalid("阶段与会话回调必须是函数。"), { requestId });
    /** @type {UploadSession|undefined} */ let session;
    /** @type {UploadStage} */ let stage = "creating";
    let statusQueries = 0;
    const emitStage = (next) => { stage = next; options.onStage?.(next); };
    const emitSession = (next) => { session = next; requests.set(next.uploadId, requestId); options.onSession?.(next); };
    const recover = async () => {
      if (!session || statusQueries >= 1 || options.signal?.aborted) return false;
      statusQueries++; emitStage("checking");
      try { emitSession(await getUpload(session.uploadId, { signal: options.signal })); return true; }
      catch { return false; }
    };
    const unknown = (error, failedStage) => new UploadClientError(failedStage === "creating" ? "创建会话的结果尚未确认。请保留 requestId，用同一文件和原 requestId 重试。" : failedStage === "completing" ? "业务引用的保存结果尚未确认。请保留会话信息，并显式重试 completeUpload。" : "字节传输结果尚未确认。请保留会话信息，检查状态后继续原尝试。", { code: "UPLOAD_RESULT_UNKNOWN", recoverable: true, requestId, uploadId: session?.uploadId, session, stage: failedStage, cause: error });
    try {
      emitStage("creating");
      emitSession(sessionOf(await invoke("createUpload", { name: file.name, size: file.size, contentType, requestId }, options.signal)));
      if (session.status === "pending") {
        emitStage("uploading");
        try {
          const value = await request(new URL(session.uploadUrl, endpoint.origin).href, file, options.signal, true);
          if (!value?.file || value.file.status !== "ready" || value.file.id !== session.fileId) throw new UploadClientError("字节请求没有返回对应的可用文件。", { code: "INVALID_RESPONSE", recoverable: true });
          emitSession(sessionOf({ ...session, status: "ready", file: value.file }, session.uploadId));
        } catch (error) {
          if (uncertain(error) && !options.signal?.aborted) {
            await recover();
            if (session?.status !== "ready") throw unknown(error, "uploading");
          } else throw error;
        }
      }
      if (session.status !== "ready") throw new UploadClientError("原上传会话处于 " + session.status + " 状态。请检查或取消原会话；不会自动创建新尝试。", { code: "UPLOAD_NOT_READY", recoverable: !["deleted", "failed"].includes(session.status) });
      emitStage("completing");
      const value = completeOf(await invoke("completeUpload", { uploadId: session.uploadId }, options.signal), session.fileId);
      emitStage("ready"); return value;
    } catch (error) {
      const failedStage = stage;
      if (uncertain(error) && !options.signal?.aborted) { if (failedStage === "completing") await recover(); throw unknown(error, failedStage); }
      throw annotate(error, { requestId, ...(session ? { uploadId: session.uploadId, session } : {}), stage: error instanceof UploadClientError ? error.stage ?? failedStage : failedStage });
    }
  }
  return Object.freeze({ uploadFile, getUpload, cancelUpload, completeUpload });
}
