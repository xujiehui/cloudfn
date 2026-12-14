import type { FileObjectInfo, FileObjectStore, FilePutOptions, StoredFileObject } from "./file-store";
import { FileError } from "./file-types";

const info = (object: R2Object): FileObjectInfo => ({ size: object.size, etag: object.etag, ...(object.customMetadata?.cloudfnFence === "1" ? { sealed: true } : {}) });

export class R2FileStore implements FileObjectStore {
  readonly kind = "r2" as const;
  constructor(private readonly bucket: R2Bucket) {}
  async putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo> {
    // R2 requires a known-length stream. This also rejects short/long bodies.
    const fixed = new FixedLengthStream(options.size);
    const abort = new AbortController();
    const onAbort = () => abort.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const pumping = body.pipeTo(fixed.writable, { signal: abort.signal });
    // Attach a handler immediately so a failed PUT cannot leave an unobserved
    // rejection. Preserve source validation errors even when R2 rejects first.
    let pumpingError: unknown;
    const settled = pumping.catch(error => { pumpingError = error; });
    try {
      const object = await this.bucket.put(key, fixed.readable, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: options.contentType },
      });
      if (!object) throw new FileError(409, "FILE_CONFLICT", "该上传对象已经写入或取消。");
      await pumping;
      return info(object);
    } catch (error) {
      abort.abort(error);
      // Cancellation can settle the pipe after the provider promise rejects.
      // An uncooperative source must not make this cleanup wait indefinitely.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([settled, fixed.readable.cancel(error).catch(() => {})]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); }),
        ]);
      } finally { if (timer !== undefined) clearTimeout(timer); }
      if (pumpingError instanceof FileError && ["FILE_SIZE_MISMATCH", "FILE_TYPE_MISMATCH", "FILE_INVALID_REQUEST"].includes(pumpingError.code)) throw pumpingError;
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
  async head(key: string): Promise<FileObjectInfo | null> {
    const object = await this.bucket.head(key);
    return object ? info(object) : null;
  }
  async get(key: string): Promise<StoredFileObject | null> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    if (object.customMetadata?.cloudfnFence === "1") { await object.body.cancel(); return null; }
    return { ...info(object), body: object.body };
  }
  async delete(key: string): Promise<void> { await this.bucket.delete(key); }
  async seal(key: string): Promise<FileObjectInfo> {
    const object = await this.bucket.put(key, new Uint8Array(), {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/x-cloudfn-write-fence" },
      customMetadata: { cloudfnFence: "1" },
    });
    const current = object ?? await this.bucket.head(key);
    if (!current) throw new FileError(503, "FILE_STORAGE_UNAVAILABLE", "暂时无法确认上传对象的状态。");
    return info(current);
  }
}
