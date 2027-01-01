CREATE TABLE `task_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`task_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`message_id` text,
	`text` text,
	`data` text,
	`state` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `task_messages_task_idx` ON `task_messages` (`organization_id`,`task_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_messages_sender_unique` ON `task_messages` (`organization_id`,`agent_id`,`message_id`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`context_id` text NOT NULL,
	`from_agent_id` text NOT NULL,
	`to_agent_id` text NOT NULL,
	`state` text DEFAULT 'submitted' NOT NULL,
	`summary` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tasks_to_idx` ON `tasks` (`organization_id`,`to_agent_id`,`state`,`created_at`);--> statement-breakpoint
CREATE INDEX `tasks_from_idx` ON `tasks` (`organization_id`,`from_agent_id`,`created_at`);