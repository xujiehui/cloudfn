import type { JsonValue } from "./common.js";

export type StorageEnvironment = "test" | "production";
export interface StorageRequest {
  op: "get" | "set" | "delete" | "list";
  key?: string;
  value?: JsonValue;
  ifRevision?: string | null;
  prefix?: string;
  cursor?: string | null;
  limit?: number;
}

export const STORAGE_LIMITS = Object.freeze({
  keyBytes: 256,
  valueBytes: 32_768,
  operationsPerInvocation: 20,
  listLimit: 50,
  accountBytes: 10_485_760,
  accountKeys: 2_000,
  jsonDepth: 64,
  jsonNodes: 16_384,
  cursorBytes: 2_048,
});

export class StorageError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "StorageError";
  }
}


/** Metadata returned by the JSON data API. */
export interface StorageMetadata {
  key: string;
  revision: string;
  bytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface StorageRecord<T extends JsonValue = JsonValue> extends StorageMetadata {
  value: T;
}
