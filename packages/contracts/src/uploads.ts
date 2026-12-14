import type { FileMetadata, UploadStatus } from "./files.js";
import type { StorageRecord } from "./storage.js";

/** The session returned by the platform and the supplied upload function. */
export interface UploadSession {
  uploadId: string;
  fileId: string;
  status: UploadStatus;
  /** Relative platform URL, scoped to tenant, function, environment and upload. */
  uploadUrl: string;
  expiresAt: string;
  file?: FileMetadata | null;
  reused?: boolean;
  error?: { code: string; message: string };
}

export interface CreateUploadInput {
  name: string;
  size: number;
  contentType?: string;
  /** Stable for the same file and attempt; do not replace it after a lost response. */
  requestId: string;
}

export interface CancelUploadResult {
  deleted: boolean;
  pending: boolean;
}

/** Business reference written by the supplied function-upload example. */
export type FileReference = {
  kind: "cloudfn-file-reference-v1";
  fileId: string;
};

export interface CompleteUploadResult {
  file: FileMetadata & { status: "ready" };
  record: StorageRecord<FileReference>;
  reused: boolean;
}
