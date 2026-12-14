CREATE TABLE `tenant_api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`service_account_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`secret_hash` text NOT NULL,
	`function_ids` text NOT NULL,
	`environments` text NOT NULL,
	`scopes` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`service_account_id`) REFERENCES `tenant_service_accounts`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`created_by`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenant_api_keys_functions_json" CHECK(json_valid("tenant_api_keys"."function_ids") = 1 AND json_type("tenant_api_keys"."function_ids") = 'array' AND json_array_length("tenant_api_keys"."function_ids") BETWEEN 1 AND 50),
	CONSTRAINT "tenant_api_keys_environments_json" CHECK(json_valid("tenant_api_keys"."environments") = 1 AND json_type("tenant_api_keys"."environments") = 'array' AND json_array_length("tenant_api_keys"."environments") BETWEEN 1 AND 2),
	CONSTRAINT "tenant_api_keys_scopes_json" CHECK(json_valid("tenant_api_keys"."scopes") = 1 AND json_type("tenant_api_keys"."scopes") = 'array' AND json_array_length("tenant_api_keys"."scopes") BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tenant_api_keys_secret_hash` ON `tenant_api_keys` (`secret_hash`);--> statement-breakpoint
CREATE INDEX `tenant_api_keys_tenant_active` ON `tenant_api_keys` (`tenant_id`,`revoked_at`,`expires_at`);--> statement-breakpoint
CREATE TABLE `tenant_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`actor_type` text NOT NULL,
	`action` text NOT NULL,
	`resource_type` text NOT NULL,
	`resource_id` text NOT NULL,
	`details` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenant_audit_actor_type" CHECK("tenant_audit"."actor_type" IN ('user', 'service_account', 'system')),
	CONSTRAINT "tenant_audit_details_json" CHECK(json_valid("tenant_audit"."details") = 1)
);
--> statement-breakpoint
CREATE INDEX `tenant_audit_tenant_created` ON `tenant_audit` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `tenant_execution_leases` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`acquired_at` text NOT NULL,
	`expires_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `tenant_execution_leases_tenant_expiry` ON `tenant_execution_leases` (`tenant_id`,`expires_at`);--> statement-breakpoint
CREATE TABLE `tenant_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tenant_identities_issuer_subject` ON `tenant_identities` (`issuer`,`subject`);--> statement-breakpoint
CREATE INDEX `tenant_identities_user` ON `tenant_identities` (`user_id`);--> statement-breakpoint
CREATE TABLE `tenant_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`role` text NOT NULL,
	`target_user_id` text,
	`target_email` text,
	`created_by` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`accepted_by` text,
	`acceptance_id` text,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`created_by`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenant_invites_role" CHECK("tenant_invites"."role" IN ('admin', 'developer', 'viewer')),
	CONSTRAINT "tenant_invites_status" CHECK("tenant_invites"."status" IN ('pending', 'accepted', 'revoked')),
	CONSTRAINT "tenant_invites_target" CHECK(("tenant_invites"."target_user_id" IS NOT NULL AND "tenant_invites"."target_email" IS NULL) OR ("tenant_invites"."target_user_id" IS NULL AND "tenant_invites"."target_email" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tenant_invites_token_hash` ON `tenant_invites` (`token_hash`);--> statement-breakpoint
CREATE INDEX `tenant_invites_tenant_status` ON `tenant_invites` (`tenant_id`,`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `tenant_members` (
	`tenant_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`tenant_id`, `user_id`),
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`user_id`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenant_members_role" CHECK("tenant_members"."role" IN ('admin', 'developer', 'viewer')),
	CONSTRAINT "tenant_members_status" CHECK("tenant_members"."status" IN ('active', 'suspended', 'removed'))
);
--> statement-breakpoint
CREATE INDEX `tenant_members_user_status` ON `tenant_members` (`user_id`,`status`,`tenant_id`);--> statement-breakpoint
CREATE TABLE `tenant_service_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`created_by`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenant_service_accounts_status" CHECK("tenant_service_accounts"."status" IN ('active', 'revoked'))
);
--> statement-breakpoint
CREATE INDEX `tenant_service_accounts_tenant` ON `tenant_service_accounts` (`tenant_id`,`status`);--> statement-breakpoint
CREATE TABLE `tenant_sessions` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tenant_sessions_user_expiry` ON `tenant_sessions` (`user_id`,`expires_at`);--> statement-breakpoint
CREATE TABLE `tenant_users` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL,
	`email` text,
	`email_verified` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`personal_tenant_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "tenant_users_status" CHECK("tenant_users"."status" IN ('active', 'suspended')),
	CONSTRAINT "tenant_users_verified" CHECK("tenant_users"."email_verified" IN (0, 1) AND ("tenant_users"."email_verified" = 0 OR "tenant_users"."email" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE `tenants` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`storage_scope_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`personal` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `tenant_users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tenants_status" CHECK("tenants"."status" IN ('active', 'suspended', 'deleted')),
	CONSTRAINT "tenants_personal" CHECK("tenants"."personal" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_slug` ON `tenants` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_storage_scope` ON `tenants` (`storage_scope_id`);--> statement-breakpoint
CREATE INDEX `tenants_owner` ON `tenants` (`owner_user_id`,`status`);--> statement-breakpoint
ALTER TABLE `invocations` ADD `tenant_id` text;--> statement-breakpoint
ALTER TABLE `invocations` ADD `actor_id` text;--> statement-breakpoint
ALTER TABLE `invocations` ADD `actor_type` text;
--> statement-breakpoint
-- Storage namespaces are permanent compatibility mappings, including legacy owner_id values.
CREATE TRIGGER tenants_scope_immutable BEFORE UPDATE OF id, slug, storage_scope_id, personal ON tenants
WHEN NEW.id <> OLD.id OR NEW.slug <> OLD.slug OR NEW.storage_scope_id <> OLD.storage_scope_id OR NEW.personal <> OLD.personal
BEGIN SELECT RAISE(ABORT, 'tenant_scope_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_identity_immutable BEFORE UPDATE ON tenant_identities
WHEN NEW.id <> OLD.id OR NEW.issuer <> OLD.issuer OR NEW.subject <> OLD.subject OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'tenant_identity_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_personal_mapping_immutable BEFORE UPDATE OF personal_tenant_id ON tenant_users
WHEN OLD.personal_tenant_id IS NOT NULL AND NEW.personal_tenant_id IS NOT OLD.personal_tenant_id
BEGIN SELECT RAISE(ABORT, 'tenant_personal_mapping_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenants_owner_limit_insert BEFORE INSERT ON tenants
WHEN NEW.status <> 'deleted'
  AND NOT EXISTS (SELECT 1 FROM tenants WHERE id = NEW.id)
  AND (SELECT COUNT(*) FROM tenants WHERE owner_user_id = NEW.owner_user_id AND status <> 'deleted') >= 10
BEGIN SELECT RAISE(ABORT, 'tenant_owner_quota'); END;
--> statement-breakpoint
CREATE TRIGGER tenants_owner_transfer_guard BEFORE UPDATE OF owner_user_id ON tenants
WHEN NEW.owner_user_id <> OLD.owner_user_id
BEGIN
  SELECT CASE WHEN OLD.personal = 1 THEN RAISE(ABORT, 'personal_tenant_owner_immutable') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tenant_members m JOIN tenant_users u ON u.id = m.user_id
    WHERE m.tenant_id = OLD.id AND m.user_id = NEW.owner_user_id AND m.status = 'active' AND u.status = 'active'
  ) THEN RAISE(ABORT, 'tenant_owner_must_be_active_member') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM tenants WHERE owner_user_id = NEW.owner_user_id AND status <> 'deleted') >= 10
    THEN RAISE(ABORT, 'tenant_owner_quota') END;
END;
--> statement-breakpoint
CREATE TRIGGER tenant_member_scope_immutable BEFORE UPDATE OF tenant_id, user_id ON tenant_members
WHEN NEW.tenant_id <> OLD.tenant_id OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'tenant_member_scope_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_owner_member_status_guard BEFORE UPDATE OF status ON tenant_members
WHEN NEW.status <> 'active' AND EXISTS (SELECT 1 FROM tenants WHERE id = OLD.tenant_id AND owner_user_id = OLD.user_id AND status <> 'deleted')
BEGIN SELECT RAISE(ABORT, 'tenant_owner_protected'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_owner_member_delete_guard BEFORE DELETE ON tenant_members
WHEN EXISTS (SELECT 1 FROM tenants WHERE id = OLD.tenant_id AND owner_user_id = OLD.user_id AND status <> 'deleted')
BEGIN SELECT RAISE(ABORT, 'tenant_owner_protected'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_member_limit_insert BEFORE INSERT ON tenant_members
WHEN NEW.status <> 'removed'
  AND NOT EXISTS (SELECT 1 FROM tenant_members WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND status <> 'removed')
  AND (SELECT COUNT(*) FROM tenant_members WHERE tenant_id = NEW.tenant_id AND status <> 'removed') >= 100
BEGIN SELECT RAISE(ABORT, 'tenant_member_quota'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_member_limit_update BEFORE UPDATE OF status ON tenant_members
WHEN OLD.status = 'removed' AND NEW.status <> 'removed'
  AND (SELECT COUNT(*) FROM tenant_members WHERE tenant_id = NEW.tenant_id AND status <> 'removed') >= 100
BEGIN SELECT RAISE(ABORT, 'tenant_member_quota'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_invite_limit_insert BEFORE INSERT ON tenant_invites
WHEN NEW.status = 'pending' AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND (SELECT COUNT(*) FROM tenant_invites WHERE tenant_id = NEW.tenant_id AND status = 'pending' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) >= 100
BEGIN SELECT RAISE(ABORT, 'tenant_invite_quota'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_invite_immutable BEFORE UPDATE ON tenant_invites
WHEN NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.token_hash <> OLD.token_hash
  OR NEW.role <> OLD.role OR NEW.target_user_id IS NOT OLD.target_user_id OR NEW.target_email IS NOT OLD.target_email
  OR NEW.created_by <> OLD.created_by OR NEW.expires_at <> OLD.expires_at
  OR (OLD.status <> 'pending' AND NEW.status <> OLD.status)
  OR (OLD.status = 'accepted' AND (NEW.accepted_by IS NOT OLD.accepted_by OR NEW.acceptance_id IS NOT OLD.acceptance_id))
BEGIN SELECT RAISE(ABORT, 'tenant_invite_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_key_limit_insert BEFORE INSERT ON tenant_api_keys
WHEN NEW.revoked_at IS NULL AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND (SELECT COUNT(*) FROM tenant_api_keys WHERE tenant_id = NEW.tenant_id AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) >= 100
BEGIN SELECT RAISE(ABORT, 'tenant_key_quota'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_key_service_account_guard BEFORE INSERT ON tenant_api_keys
WHEN NOT EXISTS (SELECT 1 FROM tenant_service_accounts WHERE id = NEW.service_account_id AND tenant_id = NEW.tenant_id AND status = 'active')
BEGIN SELECT RAISE(ABORT, 'tenant_key_service_account_scope'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_key_immutable BEFORE UPDATE ON tenant_api_keys
WHEN NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.service_account_id <> OLD.service_account_id
  OR NEW.secret_hash <> OLD.secret_hash OR NEW.function_ids <> OLD.function_ids OR NEW.environments <> OLD.environments
  OR NEW.scopes <> OLD.scopes OR NEW.expires_at <> OLD.expires_at OR NEW.created_by <> OLD.created_by
  OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at)
BEGIN SELECT RAISE(ABORT, 'tenant_key_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_service_account_scope_immutable BEFORE UPDATE OF id, tenant_id ON tenant_service_accounts
WHEN NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id
BEGIN SELECT RAISE(ABORT, 'tenant_service_account_scope_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER tenant_execution_limit_insert BEFORE INSERT ON tenant_execution_leases
WHEN NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND (SELECT COUNT(*) FROM tenant_execution_leases WHERE tenant_id = NEW.tenant_id AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) >= 2
BEGIN SELECT RAISE(ABORT, 'tenant_execution_quota'); END;
