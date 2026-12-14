export interface FileObjectInfo { size: number; etag: string; sealed?: boolean }
export interface StoredFileObject extends FileObjectInfo { body: ReadableStream<Uint8Array> }
export interface FilePutOptions {
  size: number;
  contentType: string;
  signal?: AbortSignal;
}
/** Trusted-host capability. Object keys and credentials never enter the guest. */
export interface FileObjectStore {
  readonly kind: "r2" | "local" | "test";
  putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo>;
  head(key: string): Promise<FileObjectInfo | null>;
  get(key: string): Promise<StoredFileObject | null>;
  delete(key: string): Promise<void>;
  /** Install a zero-byte create-once guard, or return the object that already won. */
  seal(key: string): Promise<FileObjectInfo>;
}
