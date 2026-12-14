import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, real, index, uniqueIndex, primaryKey, check } from "drizzle-orm/sqlite-core";

export const functions = sqliteTable("functions", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  draftCode: text("draft_code").notNull(),
  revision: integer("revision").notNull().default(0),
  activeVersion: integer("active_version"),
  invocationCount: integer("invocation_count").notNull().default(0),
  successCount: integer("success_count").notNull().default(0),
  lastInvokedAt: text("last_invoked_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [uniqueIndex("functions_owner_name").on(t.ownerId, t.name)]);

export const versions = sqliteTable("function_versions", {
  id: text("id").primaryKey(),
  functionId: text("function_id").notNull().references(() => functions.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  code: text("code").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [uniqueIndex("function_versions_number").on(t.functionId, t.version)]);

export const invocations = sqliteTable("invocations", {
  id: text("id").primaryKey(),
  functionId: text("function_id").notNull().references(() => functions.id, { onDelete: "cascade" }),
  ownerId: text("owner_id").notNull(),
  functionName: text("function_name").notNull(),
  tenantId: text("tenant_id"),
  actorId: text("actor_id"),
  actorType: text("actor_type"),
  version: integer("version"),
  status: text("status").notNull(),
  durationMs: real("duration_ms").notNull(),
  trigger: text("trigger").notNull(),
  input: text("input").notNull(),
  output: text("output"),
  error: text("error"),
  errorCode: text("error_code"),
  logs: text("logs").notNull(),
  logsTruncated: integer("logs_truncated").notNull().default(0),
  performance: text("performance"),
  createdAt: text("created_at").notNull(),
}, (t) => [index("invocations_owner_created_id").on(t.ownerId, t.createdAt, t.id), index("invocations_function_created").on(t.functionId, t.createdAt)]);

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  bucket: integer("bucket").notNull(),
  hits: integer("hits").notNull(),
});

export const functionData = sqliteTable("function_data", {
  ownerId: text("owner_id").notNull(),
  functionId: text("function_id").notNull().references(() => functions.id, { onDelete: "restrict" }),
  environment: text("environment", { enum: ["test", "production"] }).notNull(),
  key: text("key").notNull(),
  valueJson: text("value_json").notNull(),
  revision: text("revision").notNull(),
  bytes: integer("bytes").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.ownerId, t.functionId, t.environment, t.key] }),
  index("function_data_function_scope").on(t.functionId, t.ownerId, t.environment),
  check("function_data_environment", sql`${t.environment} IN ('test', 'production')`),
  check("function_data_key_bytes", sql`length(CAST(${t.key} AS BLOB)) BETWEEN 1 AND 256`),
  check("function_data_json_valid", sql`json_valid(${t.valueJson}) = 1`),
  check("function_data_value_bytes", sql`${t.bytes} = length(CAST(${t.valueJson} AS BLOB)) AND ${t.bytes} BETWEEN 1 AND 32768`),
  check("function_data_revision", sql`length(${t.revision}) = 36`),
]);

export const fileObjects = sqliteTable("file_objects", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  functionId: text("function_id").notNull().references(() => functions.id, { onDelete: "restrict" }),
  environment: text("environment", { enum: ["test", "production"] }).notNull(),
  objectKey: text("object_key").notNull(),
  attemptId: text("attempt_id").notNull(),
  uploadId: text("upload_id").notNull(),
  name: text("name").notNull(),
  declaredType: text("declared_type").notNull(),
  contentType: text("content_type").notNull().default("application/octet-stream"),
  expectedBytes: integer("expected_bytes").notNull(),
  size: integer("size").notNull().default(0),
  chargedBytes: integer("charged_bytes").notNull(),
  status: text("status", { enum: ["pending", "uploading", "ready", "reconciling", "deleting"] }).notNull(),
  revision: text("revision").notNull(),
  writerDone: integer("writer_done").notNull().default(1),
  cancelRequested: integer("cancel_requested").notNull().default(0),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  uniqueIndex("file_objects_object_key").on(t.objectKey),
  uniqueIndex("file_objects_upload_id").on(t.uploadId),
  index("file_objects_owner").on(t.ownerId),
  index("file_objects_scope").on(t.functionId, t.ownerId, t.environment, t.id),
  check("file_objects_environment", sql`${t.environment} IN ('test', 'production')`),
  check("file_objects_status", sql`${t.status} IN ('pending', 'uploading', 'ready', 'reconciling', 'deleting')`),
  check("file_objects_name", sql`length(CAST(${t.name} AS BLOB)) BETWEEN 1 AND 200`),
  check("file_objects_size", sql`${t.expectedBytes} BETWEEN 0 AND 10485760 AND ${t.size} BETWEEN 0 AND 10485760 AND ${t.chargedBytes} BETWEEN 0 AND 10485760`),
  check("file_objects_flags", sql`${t.writerDone} IN (0, 1) AND ${t.cancelRequested} IN (0, 1)`),
  check("file_objects_revision", sql`length(${t.revision}) = 36`),
]);

export const fileOperations = sqliteTable("file_operations", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  functionId: text("function_id").notNull().references(() => functions.id, { onDelete: "cascade" }),
  environment: text("environment", { enum: ["test", "production"] }).notNull(),
  fileId: text("file_id").notNull(),
  objectKey: text("object_key").notNull(),
  attemptId: text("attempt_id").notNull(),
  requestId: text("request_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  status: text("status").notNull(),
  errorCode: text("error_code"),
  fenced: integer("fenced").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  nextRetryAt: text("next_retry_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  retentionUntil: text("retention_until").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  uniqueIndex("file_operations_request").on(t.ownerId, t.functionId, t.environment, t.requestId),
  index("file_operations_owner_retry").on(t.ownerId, t.nextRetryAt),
  index("file_operations_file").on(t.fileId),
  check("file_operations_environment", sql`${t.environment} IN ('test', 'production')`),
  check("file_operations_status", sql`${t.status} IN ('pending', 'uploading', 'ready', 'reconciling', 'deleting', 'deleted', 'failed')`),
]);

export const tenantUsers = sqliteTable("tenant_users", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  email: text("email"),
  emailVerified: integer("email_verified").notNull().default(0),
  status: text("status").notNull().default("active"),
  personalTenantId: text("personal_tenant_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  check("tenant_users_status", sql`${t.status} IN ('active', 'suspended')`),
  check("tenant_users_verified", sql`${t.emailVerified} IN (0, 1) AND (${t.emailVerified} = 0 OR ${t.email} IS NOT NULL)`),
]);

export const tenantIdentities = sqliteTable("tenant_identities", {
  id: text("id").primaryKey(),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  userId: text("user_id").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  createdAt: text("created_at").notNull(),
}, t => [
  uniqueIndex("tenant_identities_issuer_subject").on(t.issuer, t.subject),
  index("tenant_identities_user").on(t.userId),
]);

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  storageScopeId: text("storage_scope_id").notNull(),
  ownerUserId: text("owner_user_id").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  personal: integer("personal").notNull().default(0),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  uniqueIndex("tenants_slug").on(t.slug),
  uniqueIndex("tenants_storage_scope").on(t.storageScopeId),
  index("tenants_owner").on(t.ownerUserId, t.status),
  check("tenants_status", sql`${t.status} IN ('active', 'suspended', 'deleted')`),
  check("tenants_personal", sql`${t.personal} IN (0, 1)`),
]);

/** Ownership is authoritative on tenants.owner_user_id, never a mutable member role. */
export const tenantMembers = sqliteTable("tenant_members", {
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  userId: text("user_id").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  role: text("role").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  primaryKey({ columns: [t.tenantId, t.userId] }),
  index("tenant_members_user_status").on(t.userId, t.status, t.tenantId),
  check("tenant_members_role", sql`${t.role} IN ('admin', 'developer', 'viewer')`),
  check("tenant_members_status", sql`${t.status} IN ('active', 'suspended', 'removed')`),
]);

export const tenantInvites = sqliteTable("tenant_invites", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  tokenHash: text("token_hash").notNull(),
  role: text("role").notNull(),
  targetUserId: text("target_user_id"),
  targetEmail: text("target_email"),
  createdBy: text("created_by").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  status: text("status").notNull().default("pending"),
  acceptedBy: text("accepted_by"),
  acceptanceId: text("acceptance_id"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  uniqueIndex("tenant_invites_token_hash").on(t.tokenHash),
  index("tenant_invites_tenant_status").on(t.tenantId, t.status, t.expiresAt),
  check("tenant_invites_role", sql`${t.role} IN ('admin', 'developer', 'viewer')`),
  check("tenant_invites_status", sql`${t.status} IN ('pending', 'accepted', 'revoked')`),
  check("tenant_invites_target", sql`(${t.targetUserId} IS NOT NULL AND ${t.targetEmail} IS NULL) OR (${t.targetUserId} IS NULL AND ${t.targetEmail} IS NOT NULL)`),
]);

export const tenantServiceAccounts = sqliteTable("tenant_service_accounts", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  createdBy: text("created_by").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  createdAt: text("created_at").notNull(),
}, t => [
  index("tenant_service_accounts_tenant").on(t.tenantId, t.status),
  check("tenant_service_accounts_status", sql`${t.status} IN ('active', 'revoked')`),
]);

export const tenantApiKeys = sqliteTable("tenant_api_keys", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  serviceAccountId: text("service_account_id").notNull().references(() => tenantServiceAccounts.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  secretHash: text("secret_hash").notNull(),
  functionIds: text("function_ids").notNull(),
  environments: text("environments").notNull(),
  scopes: text("scopes").notNull(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdBy: text("created_by").notNull().references(() => tenantUsers.id, { onDelete: "restrict" }),
  createdAt: text("created_at").notNull(),
}, t => [
  uniqueIndex("tenant_api_keys_secret_hash").on(t.secretHash),
  index("tenant_api_keys_tenant_active").on(t.tenantId, t.revokedAt, t.expiresAt),
  check("tenant_api_keys_functions_json", sql`json_valid(${t.functionIds}) = 1 AND json_type(${t.functionIds}) = 'array' AND json_array_length(${t.functionIds}) BETWEEN 1 AND 50`),
  check("tenant_api_keys_environments_json", sql`json_valid(${t.environments}) = 1 AND json_type(${t.environments}) = 'array' AND json_array_length(${t.environments}) BETWEEN 1 AND 2`),
  check("tenant_api_keys_scopes_json", sql`json_valid(${t.scopes}) = 1 AND json_type(${t.scopes}) = 'array' AND json_array_length(${t.scopes}) BETWEEN 1 AND 3`),
]);

export const tenantAudit = sqliteTable("tenant_audit", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  actorId: text("actor_id").notNull(),
  actorType: text("actor_type").notNull(),
  action: text("action").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id").notNull(),
  details: text("details").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
}, t => [
  index("tenant_audit_tenant_created").on(t.tenantId, t.createdAt, t.id),
  check("tenant_audit_actor_type", sql`${t.actorType} IN ('user', 'service_account', 'system')`),
  check("tenant_audit_details_json", sql`json_valid(${t.details}) = 1`),
]);

export const tenantExecutionLeases = sqliteTable("tenant_execution_leases", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
  actorId: text("actor_id").notNull(),
  acquiredAt: text("acquired_at").notNull(),
  expiresAt: text("expires_at").notNull(),
}, t => [index("tenant_execution_leases_tenant_expiry").on(t.tenantId, t.expiresAt)]);

/** Self-host session cookies contain an opaque secret; only its digest is persisted. */
export const tenantSessions = sqliteTable("tenant_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => tenantUsers.id, { onDelete: "cascade" }),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
}, t => [index("tenant_sessions_user_expiry").on(t.userId, t.expiresAt)]);
