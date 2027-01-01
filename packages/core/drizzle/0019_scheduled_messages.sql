CREATE TABLE `scheduled_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`inbox_id` text NOT NULL,
	`agent_id` text,
	`message` text NOT NULL,
	`scheduled_at` text NOT NULL,
	`status` text DEFAULT 'scheduled' NOT NULL,
	`message_id` text,
	`approval_id` text,
	`error` text,
	`actor` text NOT NULL,
	`as_agent` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `scheduled_messages_inbox_idx` ON `scheduled_messages` (`organization_id`,`inbox_id`,`status`,`scheduled_at`);