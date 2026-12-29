CREATE TABLE `sending_counters` (
	`organization_id` text NOT NULL,
	`day` text NOT NULL,
	`period` integer DEFAULT 0 NOT NULL,
	`recipients` integer DEFAULT 0 NOT NULL,
	`outside` integer DEFAULT 0 NOT NULL,
	`bounces` integer DEFAULT 0 NOT NULL,
	`complaints` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`organization_id`, `day`, `period`)
);
--> statement-breakpoint
CREATE TABLE `suppressions` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`address` text NOT NULL,
	`reason` text NOT NULL,
	`detail` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `suppressions_organization_address_unique` ON `suppressions` (`organization_id`,`address`);--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `delivery_status` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `delivery_updated_at` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `failed_recipients` text;--> statement-breakpoint
ALTER TABLE `organizations` ADD `sending_status` text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE `organizations` ADD `sending_paused_reason` text;--> statement-breakpoint
ALTER TABLE `organizations` ADD `sending_paused_at` text;--> statement-breakpoint
ALTER TABLE `organizations` ADD `sending_period` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `organizations` ADD `sending_warned_at` text;--> statement-breakpoint
ALTER TABLE `organizations` ADD `daily_recipient_limit` integer;--> statement-breakpoint
INSERT OR IGNORE INTO `suppressions` (`id`, `organization_id`, `address`, `reason`, `detail`, `created_at`)
SELECT 'sup_' || lower(hex(randomblob(16))), `organization_id`, lower(`email`), CASE WHEN `complained` THEN 'complaint' ELSE 'bounce' END, NULL, coalesce(`complained_at`, `bounced_at`, `created_at`)
FROM `contacts` WHERE `bounced` = 1 OR `complained` = 1;
