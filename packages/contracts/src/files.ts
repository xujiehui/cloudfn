export type FileStatus = "pending" | "uploading" | "ready" | "reconciling" | "deleting";
export type UploadStatus = FileStatus | "deleted" | "failed";
export interface FileRequest {
  op: "get" | "list" | "createUpload" | "getUpload" | "cancelUpload";
  fileId?: string;
  prefix?: string;
  cursor?: string | null;
  limit?: number;
  name?: string;
  size?: number;
  contentType?: string;
  requestId?: string;
  uploadId?: string;
}
export interface FileMetadata {
  id: string;
  name: string;
  contentType: string;
  size: number;
  status: FileStatus;
  revision: string;
  createdAt: string;
  updatedAt: string;
  downloadPath?: string;
}
export interface FileStats { count: number; totalBytes: number; reservedBytes: number; pendingCount: number }
export const FILE_LIMITS = Object.freeze({
  fileBytes: 10_485_760,
  accountBytes: 1_073_741_824,
  accountFiles: 1_000,
  activeUploads: 2,
  uploadsPerMinute: 30,
  listLimit: 50,
  defaultListLimit: 20,
  nameBytes: 200,
  sessionMs: 600_000,
  uploadTimeoutMs: 60_000,
  idleTimeoutMs: 15_000,
  resultRetentionMs: 86_400_000,
  operationsPerInvocation: 20,
  cursorBytes: 2048,
});

export class FileError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message); this.name = "FileError";
  }
}
