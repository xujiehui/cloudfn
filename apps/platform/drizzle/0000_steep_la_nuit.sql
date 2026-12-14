CREATE TABLE `functions` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`draft_code` text NOT NULL,
	`active_version` integer,
	`invocation_count` integer DEFAULT 0 NOT NULL,
	`success_count` integer DEFAULT 0 NOT NULL,
	`last_invoked_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `functions_owner_name` ON `functions` (`owner_id`,`name`);--> statement-breakpoint
CREATE TABLE `invocations` (
	`id` text PRIMARY KEY NOT NULL,
	`function_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`function_name` text NOT NULL,
	`version` integer,
	`status` text NOT NULL,
	`duration_ms` real NOT NULL,
	`trigger` text NOT NULL,
	`input` text NOT NULL,
	`output` text,
	`error` text,
	`error_code` text,
	`logs` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`function_id`) REFERENCES `functions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `invocations_owner_created` ON `invocations` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `invocations_function_created` ON `invocations` (`function_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`bucket` integer NOT NULL,
	`hits` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `function_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`function_id` text NOT NULL,
	`version` integer NOT NULL,
	`code` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`function_id`) REFERENCES `functions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `function_versions_number` ON `function_versions` (`function_id`,`version`);