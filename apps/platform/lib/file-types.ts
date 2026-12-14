/** Public DTOs live in @cloudfn/contracts; capability functions remain server-local. */
export * from "@cloudfn/contracts/files";
import type { JsonValue, FileRequest } from "@cloudfn/contracts";
import type { StorageScope } from "./storage-types";

export type FileScope = StorageScope;
export type FileDispatch = (request: FileRequest) => Promise<JsonValue>;
