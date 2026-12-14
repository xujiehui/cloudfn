import { createUploadClient, UploadClientError } from "@cloudfn/upload-client";
import { createUploadClient as browserSubpath } from "@cloudfn/upload-client/cloudfn-upload.js";
import type { UploadClient, UploadSession, CompleteUploadResult, UploadStage } from "@cloudfn/upload-client";

declare const file: File;
const controller = new AbortController();
const client: UploadClient = createUploadClient({
  endpoint: "https://cloudfn.example/t/example-team/f/file-upload",
  tenantId: "tenant_example", functionId: "fn_example", fetch: globalThis.fetch,
  headers: new Headers({ authorization: "Bearer caller-supplied-token" }),
});
const uploaded: Promise<CompleteUploadResult> = client.uploadFile(file, {
  requestId: "attempt_one", signal: controller.signal,
  onSession: (session: UploadSession) => { void session.uploadId; },
  onStage: (stage: UploadStage) => { void stage; },
});
const queried: Promise<UploadSession> = client.getUpload("upload_one");
const completed: Promise<CompleteUploadResult> = client.completeUpload("upload_one");
const cancelled: Promise<{ deleted: boolean; pending: boolean }> = client.cancelUpload("upload_one");
void [uploaded, queried, completed, cancelled, browserSubpath];

// @ts-expect-error Retries must identify the attempt explicitly.
client.uploadFile(file, {});
// @ts-expect-error Files require a name and cannot be an unnamed Blob.
client.uploadFile(new Blob(["data"]), { requestId: "attempt_one" });
// @ts-expect-error The supplied SDK has stages, not percentage progress callbacks.
client.uploadFile(file, { requestId: "attempt_one", onProgress: (_percent: number) => {} });
const failure = new UploadClientError("Network response lost", { code: "NETWORK_ERROR", recoverable: true });
const knownStage: UploadStage | undefined = failure.stage;
void knownStage;
