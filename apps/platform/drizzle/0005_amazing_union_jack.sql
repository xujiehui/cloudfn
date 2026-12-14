DROP INDEX `invocations_owner_created`;--> statement-breakpoint
ALTER TABLE `invocations` ADD `performance` text;--> statement-breakpoint
CREATE INDEX `invocations_owner_created_id` ON `invocations` (`owner_id`,`created_at`,`id`);