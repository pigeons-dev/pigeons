-- SQLite reads a row from its start, and steps through a file to reach what comes after it. With the content last, a
-- question about names, sizes and dates does not read the files. In the order they were stored: that is how they are shown
CREATE TABLE `attachments_new` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`owner_type` text NOT NULL,
	`owner_id` text NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	`content` blob
);
--> statement-breakpoint
INSERT INTO `attachments_new` (`id`, `organization_id`, `owner_type`, `owner_id`, `filename`, `content_type`, `size`, `sha256`, `created_at`, `content`)
SELECT `id`, `organization_id`, `owner_type`, `owner_id`, `filename`, `content_type`, `size`, `sha256`, `created_at`, `content` FROM `attachments` ORDER BY rowid;
--> statement-breakpoint
DROP TABLE `attachments`;--> statement-breakpoint
ALTER TABLE `attachments_new` RENAME TO `attachments`;--> statement-breakpoint
CREATE INDEX `attachments_owner_idx` ON `attachments` (`organization_id`,`owner_type`,`owner_id`);--> statement-breakpoint
CREATE INDEX `attachments_content_idx` ON `attachments` (`owner_type`, `created_at`) WHERE `content` IS NOT NULL;
