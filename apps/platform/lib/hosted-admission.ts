import { IngressGuard, ingressErrorBody, isFileTransferRoute } from "./ingress";
import { FILE_LIMITS } from "./file-types";

class BodyAdmissionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** Bounded JSON/form bytes before identity or database work. File bytes stay streamed. */
async function boundedRequest(request: Request, options: { bodyBytes: number; bodyTotalMs: number; bodyIdleMs: number }): Promise<Request> {
  if (!request.body) return request;
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > options.bodyBytes)) {
    await request.body.cancel().catch(() => {});
    throw new BodyAdmissionError(413, "PAYLOAD_TOO_LARGE", "请求数据超过大小限制。");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let failure: BodyAdmissionError | undefined;
  let cancellation: Promise<void> | undefined;
  const fail = (error: BodyAdmissionError) => {
    if (failure) return;
    failure = error;
    cancellation = reader.cancel(error).catch(() => {});
  };
  const abort = () => fail(new BodyAdmissionError(499, "REQUEST_CANCELLED", "请求已取消。"));
  const totalTimer = setTimeout(() => fail(new BodyAdmissionError(408, "REQUEST_TIMEOUT", "读取请求体超过期限。")), options.bodyTotalMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    if (request.signal.aborted) abort();
    while (!failure) {
      idleTimer = setTimeout(() => fail(new BodyAdmissionError(408, "REQUEST_TIMEOUT", "读取请求体等待过久。")), options.bodyIdleMs);
      const next = await reader.read();
      clearTimeout(idleTimer);
      if (failure) break;
      if (next.done) break;
      total += next.value.byteLength;
      if (total > options.bodyBytes) { fail(new BodyAdmissionError(413, "PAYLOAD_TOO_LARGE", "请求数据超过大小限制。")); break; }
      chunks.push(next.value);
    }
    if (failure) throw failure;
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return new Request(request, { body: body as BodyInit });
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    request.signal.removeEventListener("abort", abort);
    await cancellation;
    reader.releaseLock();
  }
}

/** Keep the permit through streamed responses, including disconnect and timeout. */
export function holdResponsePermit(response: Response, release: (status?: number) => void, signal: AbortSignal, timeoutMs = 65_000): Response {
  if (!response.body) { release(response.status); return response; }
  const reader = response.body.getReader();
  let ended = false;
  let cancelling = false;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (status?: number) => {
    if (ended) return;
    ended = true;
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    release(status);
  };
  const cancel = async (reason: unknown) => {
    if (ended || cancelling) return;
    cancelling = true;
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    try { await reader.cancel(reason); } catch { /* downstream already closed */ }
    finally { finish(); }
  };
  const abort = () => {
    if (ended) return;
    const reason = new Error("RESPONSE_CANCELLED");
    void cancel(reason);
    output?.error(reason);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(abort, timeoutMs);
      if (signal.aborted) abort();
    },
    async pull(controller) {
      if (ended || cancelling) return;
      try {
        const next = await reader.read();
        if (ended || cancelling) return;
        if (next.done) { finish(response.status); controller.close(); }
        else controller.enqueue(next.value);
      } catch (error) { if (!ended && !cancelling) { finish(); controller.error(error); } }
    },
    cancel,
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** This wrapper is also exercised in real workerd integration tests. */
export async function handleHostedAdmission(request: Request, options: {
  guard: IngressGuard;
  sourceKey: string;
  requestId: string;
  handle: (bounded: Request) => Promise<Response>;
  bodyBytes?: number;
  bodyTotalMs?: number;
  bodyIdleMs?: number;
}): Promise<Response> {
  const file = isFileTransferRoute(new URL(request.url).pathname, request.method);
  const permit = options.guard.enter(file ? "file" : "http", options.sourceKey);
  if (!permit.ok) {
    void request.body?.cancel().catch(() => {});
    return Response.json(ingressErrorBody(permit, options.requestId), { status: permit.status, headers: {
      "cache-control": "no-store", "retry-after": String(permit.retryAfter), "x-cloudfn-request-id": options.requestId,
      "x-cloudfn-response-source": "platform", "x-cloudfn-execution-state": "not_started",
    } });
  }
  try {
    if (file && request.method === "PUT") {
      const length = request.headers.get("content-length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > FILE_LIMITS.fileBytes)) {
        await request.body?.cancel().catch(() => {});
        throw new BodyAdmissionError(413, "FILE_TOO_LARGE", "单个文件不能超过 10 MiB。");
      }
    }
    const bounded = file ? request : await boundedRequest(request, {
      bodyBytes: options.bodyBytes ?? 196_608, bodyTotalMs: options.bodyTotalMs ?? 15_000, bodyIdleMs: options.bodyIdleMs ?? 5000,
    });
    const response = await options.handle(bounded);
    response.headers.set("x-cloudfn-request-id", options.requestId);
    return holdResponsePermit(response, permit.release, request.signal);
  } catch (error) {
    permit.release(error instanceof BodyAdmissionError ? error.status : 500);
    if (!(error instanceof BodyAdmissionError)) throw error;
    return Response.json({ source: "cloudfn", executionState: "not_started", requestId: options.requestId, error: { code: error.code, message: error.message } }, {
      status: error.status, headers: { "cache-control": "no-store", "x-cloudfn-request-id": options.requestId, "x-cloudfn-response-source": "platform", "x-cloudfn-execution-state": "not_started" },
    });
  }
}
