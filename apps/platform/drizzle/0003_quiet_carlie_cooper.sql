CREATE TABLE `function_data` (
	`owner_id` text NOT NULL,
	`function_id` text NOT NULL,
	`environment` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`revision` text NOT NULL,
	`bytes` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`owner_id`, `function_id`, `environment`, `key`),
	FOREIGN KEY (`function_id`) REFERENCES `functions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "function_data_environment" CHECK("function_data"."environment" IN ('test', 'production')),
	CONSTRAINT "function_data_key_bytes" CHECK(length(CAST("function_data"."key" AS BLOB)) BETWEEN 1 AND 256),
	CONSTRAINT "function_data_json_valid" CHECK(json_valid("function_data"."value_json") = 1),
	CONSTRAINT "function_data_value_bytes" CHECK("function_data"."bytes" = length(CAST("function_data"."value_json" AS BLOB)) AND "function_data"."bytes" BETWEEN 1 AND 32768),
	CONSTRAINT "function_data_revision" CHECK(length("function_data"."revision") = 36)
);
--> statement-breakpoint
CREATE INDEX `function_data_function_scope` ON `function_data` (`function_id`,`owner_id`,`environment`);
--> statement-breakpoint
-- Quota checks run inside each SQLite write statement, including UPSERT, so
-- concurrent writers cannot both spend the same remaining account capacity.
-- The composite primary key starts with owner_id and bounds these aggregates
-- to at most 2,000 rows. No counter can drift after deletion or rollback.
CREATE TRIGGER `function_data_before_insert`
BEFORE INSERT ON `function_data`
BEGIN
  SELECT RAISE(ABORT, 'STORAGE_NAMESPACE_NOT_FOUND')
  WHERE NOT EXISTS (
    SELECT 1 FROM `functions` WHERE `id` = NEW.`function_id` AND `owner_id` = NEW.`owner_id`
  );
  SELECT RAISE(ABORT, 'STORAGE_QUOTA_EXCEEDED')
  WHERE (SELECT COUNT(*) FROM `function_data` WHERE `owner_id` = NEW.`owner_id`)
    + CASE WHEN EXISTS (
      SELECT 1 FROM `function_data`
      WHERE `owner_id` = NEW.`owner_id` AND `function_id` = NEW.`function_id`
        AND `environment` = NEW.`environment` AND `key` = NEW.`key`
    ) THEN 0 ELSE 1 END > 2000;
  SELECT RAISE(ABORT, 'STORAGE_QUOTA_EXCEEDED')
  WHERE COALESCE((SELECT SUM(`bytes`) FROM `function_data` WHERE `owner_id` = NEW.`owner_id`), 0)
    - COALESCE((SELECT `bytes` FROM `function_data`
      WHERE `owner_id` = NEW.`owner_id` AND `function_id` = NEW.`function_id`
        AND `environment` = NEW.`environment` AND `key` = NEW.`key`), 0)
    + NEW.`bytes` > 10485760;
END;
--> statement-breakpoint
CREATE TRIGGER `function_data_before_update`
BEFORE UPDATE ON `function_data`
BEGIN
  SELECT RAISE(ABORT, 'STORAGE_NAMESPACE_NOT_FOUND')
  WHERE NOT EXISTS (
    SELECT 1 FROM `functions` WHERE `id` = NEW.`function_id` AND `owner_id` = NEW.`owner_id`
  );
  SELECT RAISE(ABORT, 'STORAGE_IMMUTABLE_NAMESPACE')
  WHERE NEW.`owner_id` <> OLD.`owner_id` OR NEW.`function_id` <> OLD.`function_id`
    OR NEW.`environment` <> OLD.`environment` OR NEW.`key` <> OLD.`key`
    OR NEW.`created_at` <> OLD.`created_at`;
  SELECT RAISE(ABORT, 'STORAGE_INVALID_REVISION') WHERE NEW.`revision` = OLD.`revision`;
  SELECT RAISE(ABORT, 'STORAGE_QUOTA_EXCEEDED')
  WHERE COALESCE((SELECT SUM(`bytes`) FROM `function_data` WHERE `owner_id` = OLD.`owner_id`), 0)
    - OLD.`bytes` + NEW.`bytes` > 10485760;
END;
--> statement-breakpoint
CREATE TRIGGER `functions_storage_owner_immutable`
BEFORE UPDATE OF `owner_id` ON `functions`
WHEN NEW.`owner_id` <> OLD.`owner_id`
  AND EXISTS (SELECT 1 FROM `function_data` WHERE `function_id` = OLD.`id`)
BEGIN
  SELECT RAISE(ABORT, 'STORAGE_IMMUTABLE_NAMESPACE');
END;
