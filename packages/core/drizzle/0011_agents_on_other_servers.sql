CREATE TABLE `outside_agents` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`handle` text NOT NULL,
	`description` text,
	`key_hash` text,
	`card_url` text,
	`endpoint` text,
	`credential` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outside_agents_key_hash_unique` ON `outside_agents` (`key_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `outside_agents_handle_unique` ON `outside_agents` (`organization_id`,`agent_id`,`handle`);--> statement-breakpoint
ALTER TABLE `agents` ADD `a2a_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `task_messages` ADD `delivery` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `remote_task_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `remote_context_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `remote_stamp` text;