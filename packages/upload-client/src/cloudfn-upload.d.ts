import type { CancelUploadResult, CompleteUploadResult, UploadSession } from "@cloudfn/contracts/uploads";

export type { CancelUploadResult, CompleteUploadResult, CreateUploadInput, FileReference, UploadSession } from "@cloudfn/contracts/uploads";

export type UploadStage = "creating" | "uploading" | "checking" | "completing" | "ready";

export interface UploadClientErrorDetails {
  code?: string;
  status?: number;
  recoverable?: boolean;
  requestId?: string;
  uploadId?: string;
  session?: UploadSession;
  stage?: UploadStage;
  cause?: unknown;
}

/** Alias for the original JavaScript JSDoc type. */
export type ErrorDetails = UploadClientErrorDetails;

export class UploadClientError extends Error {
  constructor(message: string, details?: UploadClientErrorDetails);
  code: string;
  status: number;
  recoverable: boolean;
  requestId?: string;
  uploadId?: string;
  session?: UploadSession;
  stage?: UploadStage;
  cause?: unknown;
}

export interface UploadClientOptions {
  /** Same-origin path in browsers; absolute trusted HTTP(S) endpoint in Node.js. */
  endpoint: string;
  /** Required with /t/:slug/f/:name. Inferred from /api/tenants/:id/.../invoke. */
  tenantId?: string;
  functionId?: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit;
}

export interface UploadRequestOptions {
  /** Stops local transport; does not automatically cancel the server session. */
  signal?: AbortSignal;
}

export interface UploadFileOptions extends UploadRequestOptions {
  /** Keep the ID unchanged when retrying the same file and attempt. */
  requestId: string;
  /** Synchronous notification. Persist identifiers when recovery may be needed. */
  onSession?: (session: UploadSession) => void;
  /** Fetch exposes stages here, not a byte-upload percentage. */
  onStage?: (stage: UploadStage) => void;
}

export interface UploadClient {
  readonly uploadFile: (file: File, options: UploadFileOptions) => Promise<CompleteUploadResult>;
  readonly getUpload: (uploadId: string, options?: UploadRequestOptions) => Promise<UploadSession>;
  readonly cancelUpload: (uploadId: string, options?: UploadRequestOptions) => Promise<CancelUploadResult>;
  readonly completeUpload: (uploadId: string, options?: UploadRequestOptions) => Promise<CompleteUploadResult>;
}

/** Create a client for a function implementing the supplied upload protocol. */
export function createUploadClient(options: UploadClientOptions): Readonly<UploadClient>;
