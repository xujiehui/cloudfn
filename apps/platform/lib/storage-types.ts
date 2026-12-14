/** Public request shapes are shared; trusted scope and capabilities are host-owned. */
export type { StorageEnvironment, StorageRequest } from "@cloudfn/contracts/storage";
import type { JsonValue, StorageEnvironment, StorageRequest } from "@cloudfn/contracts";
import type { FileDispatch } from "./file-types";

export interface StorageScope {
  ownerId: string;
  functionId: string;
  environment: StorageEnvironment;
}
export type StorageDispatch = (request: StorageRequest) => Promise<JsonValue>;
export interface SandboxCapabilities {
  storage?: StorageDispatch;
  files?: FileDispatch;
}
