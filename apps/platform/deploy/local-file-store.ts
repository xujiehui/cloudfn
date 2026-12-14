import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, link, unlink, readdir } from "node:fs/promises";
import { resolve, sep, dirname, basename } from "node:path";
import { randomUUID } from "node:crypto";
import type { FileObjectInfo, FileObjectStore, FilePutOptions, StoredFileObject } from "../lib/file-store";
import { FileError } from "../lib/file-types";

const unavailable = () => new FileError(503, "FILE_STORAGE_UNAVAILABLE", "文件存储暂时不可用。");
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/** Private directory adapter. Caller-supplied filenames are never filesystem paths. */
export async function createLocalFileStore(directory: string): Promise<FileObjectStore> {
  await mkdir(resolve(directory), { recursive: true, mode: 0o700 });
  const root = await realpath(resolve(directory));
  async function pathFor(key: string, create = false): Promise<string> {
    if (!/^objects\/[A-Za-z0-9/_-]+$/.test(key) || key.includes("//") || key.endsWith("/") || key.length > 1024) throw unavailable();
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw unavailable();
    let current = root;
    const segments = key.split("/").slice(0, -1);
    for (const segment of segments) {
      current = resolve(current, segment);
      if (create) await mkdir(current, { mode: 0o700 }).catch(error => { if (codeOf(error) !== "EEXIST") throw error; });
      const entry = await lstat(current).catch(error => { if (!create && codeOf(error) === "ENOENT") return null; throw error; });
      if (!entry) return path;
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw unavailable();
    }
    return path;
  }
  async function info(path: string): Promise<FileObjectInfo | null> {
    const entry = await lstat(path).catch(error => { if (codeOf(error) === "ENOENT") return null; throw error; });
    if (!entry) return null;
    if (!entry.isFile() || entry.isSymbolicLink()) throw unavailable();
    return { size: entry.size, etag: `${entry.size.toString(16)}-${Math.floor(entry.mtimeMs).toString(16)}`, ...(entry.size === 0 && (entry.mode & 0o222) === 0 ? { sealed: true } : {}) };
  }
  async function cleanupTemporary(path: string) {
    const directory = dirname(path);
    const prefix = basename(path) + ".tmp-";
    const names = await readdir(directory).catch(error => { if (codeOf(error) === "ENOENT") return []; throw error; });
    for (const name of names) {
      if (!name.startsWith(prefix) || !/^[0-9a-f-]{36}$/.test(name.slice(prefix.length))) continue;
      const temporary = resolve(directory, name);
      const entry = await lstat(temporary).catch(error => { if (codeOf(error) === "ENOENT") return null; throw error; });
      if (entry?.isFile() && !entry.isSymbolicLink()) await unlink(temporary).catch(error => { if (codeOf(error) !== "ENOENT") throw error; });
    }
  }
  return {
    kind: "local",
    async putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo> {
      const path = await pathFor(key, true);
      const temporary = `${path}.tmp-${randomUUID()}`;
      const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const reader = body.getReader();
      let written = 0;
      const aborted = () => { void reader.cancel(options.signal?.reason).catch(() => {}); };
      options.signal?.addEventListener("abort", aborted, { once: true });
      try {
        while (true) {
          if (options.signal?.aborted) throw new FileError(409, "UPLOAD_CANCELLED", "上传已取消。");
          const next = await reader.read();
          if (next.done) break;
          written += next.value.byteLength;
          if (written > options.size) throw new FileError(400, "FILE_SIZE_MISMATCH", "实际文件大小与声明不一致。");
          let offset = 0;
          while (offset < next.value.byteLength) {
            const result = await file.write(next.value, offset, next.value.byteLength - offset);
            offset += result.bytesWritten;
          }
        }
        if (written !== options.size) throw new FileError(400, "FILE_SIZE_MISMATCH", "实际文件大小与声明不一致。");
        if (options.signal?.aborted) throw new FileError(409, "UPLOAD_CANCELLED", "上传已取消。");
        await file.sync();
        await file.close();
        if (options.signal?.aborted) throw new FileError(409, "UPLOAD_CANCELLED", "上传已取消。");
        await link(temporary, path).catch(error => {
          if (codeOf(error) === "EEXIST") throw new FileError(409, "FILE_CONFLICT", "该上传对象已经写入或取消。");
          throw error;
        });
        const result = await info(path);
        if (!result || result.sealed) throw unavailable();
        return result;
      } finally {
        options.signal?.removeEventListener("abort", aborted);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        await file.close().catch(() => {});
        await unlink(temporary).catch(() => {});
      }
    },
    async head(key) { return info(await pathFor(key)); },
    async get(key): Promise<StoredFileObject | null> {
      const path = await pathFor(key);
      const metadata = await info(path);
      if (!metadata || metadata.sealed) return null;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => { if (codeOf(error) === "ENOENT") return null; throw error; });
      if (!file) return null;
      const opened = await file.stat();
      if (!opened.isFile() || (opened.size === 0 && (opened.mode & 0o222) === 0)) { await file.close(); return null; }
      const actualMetadata = { size: opened.size, etag: `${opened.size.toString(16)}-${Math.floor(opened.mtimeMs).toString(16)}` };
      let closed = false;
      async function close() { if (!closed) { closed = true; await file!.close(); } }
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const buffer = new Uint8Array(64 * 1024);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
            if (!bytesRead) { await close(); controller.close(); }
            else controller.enqueue(buffer.subarray(0, bytesRead));
          } catch (error) { await close().catch(() => {}); controller.error(error); }
        },
        async cancel() { await close(); },
      });
      return { ...actualMetadata, body };
    },
    async delete(key) {
      const path = await pathFor(key);
      await info(path); // reject symbolic links before removing a final object
      await unlink(path).catch(error => { if (codeOf(error) !== "ENOENT") throw error; });
      await cleanupTemporary(path);
    },
    async seal(key) {
      const path = await pathFor(key, true);
      // A read-only empty inode is a persistent write guard. A later putNew
      // cannot link over it. Normal empty uploads use mode 0600 instead.
      const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o400)
        .catch(error => { if (codeOf(error) === "EEXIST") return null; throw error; });
      if (file) { await file.sync(); await file.close(); }
      const metadata = await info(path);
      if (!metadata) throw unavailable();
      await cleanupTemporary(path);
      return metadata;
    },
  };
}
