CREATE TABLE `file_objects` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`function_id` text NOT NULL,
	`environment` text NOT NULL,
	`object_key` text NOT NULL,
	`attempt_id` text NOT NULL,
	`upload_id` text NOT NULL,
	`name` text NOT NULL,
	`declared_type` text NOT NULL,
	`content_type` text DEFAULT 'application/octet-stream' NOT NULL,
	`expected_bytes` integer NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`charged_bytes` integer NOT NULL,
	`status` text NOT NULL,
	`revision` text NOT NULL,
	`writer_done` integer DEFAULT 1 NOT NULL,
	`cancel_requested` integer DEFAULT 0 NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`function_id`) REFERENCES `functions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "file_objects_environment" CHECK("file_objects"."environment" IN ('test', 'production')),
	CONSTRAINT "file_objects_status" CHECK("file_objects"."status" IN ('pending', 'uploading', 'ready', 'reconciling', 'deleting')),
	CONSTRAINT "file_objects_name" CHECK(length(CAST("file_objects"."name" AS BLOB)) BETWEEN 1 AND 200),
	CONSTRAINT "file_objects_size" CHECK("file_objects"."expected_bytes" BETWEEN 0 AND 10485760 AND "file_objects"."size" BETWEEN 0 AND 10485760 AND "file_objects"."charged_bytes" BETWEEN 0 AND 10485760),
	CONSTRAINT "file_objects_flags" CHECK("file_objects"."writer_done" IN (0, 1) AND "file_objects"."cancel_requested" IN (0, 1)),
	CONSTRAINT "file_objects_revision" CHECK(length("file_objects"."revision") = 36)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `file_objects_object_key` ON `file_objects` (`object_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `file_objects_upload_id` ON `file_objects` (`upload_id`);--> statement-breakpoint
CREATE INDEX `file_objects_owner` ON `file_objects` (`owner_id`);--> statement-breakpoint
CREATE INDEX `file_objects_scope` ON `file_objects` (`function_id`,`owner_id`,`environment`,`id`);--> statement-breakpoint
CREATE TABLE `file_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`function_id` text NOT NULL,
	`environment` text NOT NULL,
	`file_id` text NOT NULL,
	`object_key` text NOT NULL,
	`attempt_id` text NOT NULL,
	`request_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`status` text NOT NULL,
	`error_code` text,
	`fenced` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_retry_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`retention_until` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`function_id`) REFERENCES `functions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "file_operations_environment" CHECK("file_operations"."environment" IN ('test', 'production')),
	CONSTRAINT "file_operations_status" CHECK("file_operations"."status" IN ('pending', 'uploading', 'ready', 'reconciling', 'deleting', 'deleted', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `file_operations_request` ON `file_operations` (`owner_id`,`function_id`,`environment`,`request_id`);--> statement-breakpoint
CREATE INDEX `file_operations_owner_retry` ON `file_operations` (`owner_id`,`next_retry_at`);--> statement-breakpoint
CREATE INDEX `file_operations_file` ON `file_operations` (`file_id`);
--> statement-breakpoint
CREATE TRIGGER file_objects_insert_guard BEFORE INSERT ON file_objects BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM functions WHERE id=NEW.function_id AND owner_id=NEW.owner_id)
    THEN RAISE(ABORT, 'FILE_NAMESPACE_NOT_FOUND') END;
  SELECT CASE WHEN NEW.charged_bytes <> NEW.expected_bytes OR
    (NEW.status='ready' AND (NEW.size<>NEW.expected_bytes OR NEW.writer_done<>1 OR NEW.cancel_requested<>0))
    THEN RAISE(ABORT, 'FILE_INVALID_STATE') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM file_objects WHERE owner_id=NEW.owner_id) >= 1000 OR
    (SELECT COALESCE(SUM(charged_bytes),0) FROM file_objects WHERE owner_id=NEW.owner_id) + NEW.charged_bytes > 1073741824
    THEN RAISE(ABORT, 'FILE_QUOTA_EXCEEDED') END;
  SELECT CASE WHEN NEW.status IN ('pending','uploading') AND
    (SELECT COUNT(*) FROM file_objects WHERE owner_id=NEW.owner_id AND status IN ('pending','uploading')) >= 2
    THEN RAISE(ABORT, 'FILE_UPLOAD_LIMIT') END;
END;
--> statement-breakpoint
CREATE TRIGGER file_objects_update_guard BEFORE UPDATE ON file_objects BEGIN
  SELECT CASE WHEN NEW.id<>OLD.id OR NEW.owner_id<>OLD.owner_id OR NEW.function_id<>OLD.function_id OR NEW.environment<>OLD.environment
    OR NEW.object_key<>OLD.object_key OR NEW.attempt_id<>OLD.attempt_id OR NEW.upload_id<>OLD.upload_id
    OR NEW.expected_bytes<>OLD.expected_bytes OR NEW.charged_bytes<>OLD.charged_bytes OR NEW.created_at<>OLD.created_at
    THEN RAISE(ABORT, 'FILE_IMMUTABLE_NAMESPACE') END;
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM functions WHERE id=NEW.function_id AND owner_id=NEW.owner_id)
    THEN RAISE(ABORT, 'FILE_NAMESPACE_NOT_FOUND') END;
  SELECT CASE WHEN NEW.status='ready' AND (NEW.size<>NEW.expected_bytes OR NEW.writer_done<>1 OR NEW.cancel_requested<>0)
    THEN RAISE(ABORT, 'FILE_INVALID_STATE') END;
  SELECT CASE WHEN NEW.status IN ('pending','uploading') AND OLD.status NOT IN ('pending','uploading') AND
    (SELECT COUNT(*) FROM file_objects WHERE owner_id=NEW.owner_id AND status IN ('pending','uploading')) >= 2
    THEN RAISE(ABORT, 'FILE_UPLOAD_LIMIT') END;
END;
--> statement-breakpoint
CREATE TRIGGER file_operations_insert_guard BEFORE INSERT ON file_operations BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM file_objects WHERE id=NEW.file_id AND owner_id=NEW.owner_id AND function_id=NEW.function_id
    AND environment=NEW.environment AND object_key=NEW.object_key AND attempt_id=NEW.attempt_id AND upload_id=NEW.id)
    THEN RAISE(ABORT, 'FILE_NAMESPACE_NOT_FOUND') END;
END;
--> statement-breakpoint
CREATE TRIGGER file_operations_update_guard BEFORE UPDATE ON file_operations BEGIN
  SELECT CASE WHEN NEW.id<>OLD.id OR NEW.owner_id<>OLD.owner_id OR NEW.function_id<>OLD.function_id OR NEW.environment<>OLD.environment
    OR NEW.file_id<>OLD.file_id OR NEW.object_key<>OLD.object_key OR NEW.attempt_id<>OLD.attempt_id OR NEW.request_id<>OLD.request_id
    OR NEW.fingerprint<>OLD.fingerprint OR NEW.created_at<>OLD.created_at
    THEN RAISE(ABORT, 'FILE_IMMUTABLE_NAMESPACE') END;
END;
--> statement-breakpoint
CREATE TRIGGER file_functions_owner_guard BEFORE UPDATE OF owner_id ON functions
WHEN NEW.owner_id <> OLD.owner_id AND EXISTS(SELECT 1 FROM file_objects WHERE function_id=OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'FILE_IMMUTABLE_NAMESPACE');
END;
