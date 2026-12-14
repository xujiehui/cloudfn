import { FILE_LIMITS, FileError, STORAGE_LIMITS, StorageError, TENANT_LIMITS } from "@cloudfn/contracts";
import type { JsonValue, StorageRecord, UploadSession, CompleteUploadResult, TenantSummary, SandboxResult } from "@cloudfn/contracts";

// Public contracts can be type-checked with the ES2022 library alone: no DOM,
// Node.js, Cloudflare, database, or application type declarations are loaded.
const payload: JsonValue = { message: "hello", nested: [null, true, 42] };
const record: StorageRecord = {
  key: "settings", value: payload, revision: "r1", bytes: 49,
  createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
};
declare const session: UploadSession;
declare const complete: CompleteUploadResult;
declare const tenant: TenantSummary;
declare const result: SandboxResult;
const ready: "ready" = complete.file.status;
const referenceKind: "cloudfn-file-reference-v1" = complete.record.value.kind;
void [payload, record, session.uploadId, tenant.permissions, result.output, ready, referenceKind];
void [FILE_LIMITS.fileBytes, STORAGE_LIMITS.valueBytes, TENANT_LIMITS.ownedTenants,
  new FileError(409, "FILE_CONFLICT", "Conflict"), new StorageError(409, "STORAGE_CONFLICT", "Conflict")];

// Host capabilities and trusted identity contexts must not leak into this package.
// @ts-expect-error Database connections are platform-owned.
import type { SqlDatabase } from "@cloudfn/contracts";
// @ts-expect-error Object stores are platform-owned.
import type { FileObjectStore } from "@cloudfn/contracts";
// @ts-expect-error Trusted identity adapters are platform-owned.
import type { TrustedIdentity } from "@cloudfn/contracts";
// @ts-expect-error Executable capability callbacks are platform-owned.
import type { SandboxCapabilities } from "@cloudfn/contracts";
// @ts-expect-error Host cancellation, deadline and clock options are platform-owned.
import type { SandboxExecutionOptions } from "@cloudfn/contracts";
// @ts-expect-error JSON payloads do not contain callable capabilities.
const invalidPayload: JsonValue = { callback: () => undefined };
void invalidPayload;
