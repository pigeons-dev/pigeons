CREATE TABLE `slack_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`status` text NOT NULL,
	`mode` text NOT NULL,
	`app_id` text,
	`team_id` text,
	`team_name` text,
	`enterprise_id` text,
	`bot_user_id` text,
	`client_id` text,
	`client_secret` text,
	`signing_secret` text,
	`app_token` text,
	`bot_token` text,
	`state_hash` text,
	`state_expires_at` text,
	`notify` text,
	`approvers` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `slack_apps_agent_id_unique` ON `slack_apps` (`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `slack_apps_state_hash_unique` ON `slack_apps` (`state_hash`);--> statement-breakpoint
CREATE TABLE `slack_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`direction` text NOT NULL,
	`channel` text NOT NULL,
	`channel_type` text NOT NULL,
	`ts` text,
	`thread_ts` text,
	`user_id` text,
	`user_name` text,
	`text` text NOT NULL,
	`trust` text,
	`blocked` integer DEFAULT false NOT NULL,
	`status` text NOT NULL,
	`message_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `slack_messages_ts_unique` ON `slack_messages` (`organization_id`,`agent_id`,`channel`,`ts`);--> statement-breakpoint
CREATE UNIQUE INDEX `slack_messages_sender_unique` ON `slack_messages` (`organization_id`,`agent_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `slack_messages_agent_idx` ON `slack_messages` (`organization_id`,`agent_id`,`created_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`channel` text DEFAULT 'email' NOT NULL,
	`inbox_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`why` text NOT NULL,
	`recipients` text NOT NULL,
	`reason` text,
	`message` text NOT NULL,
	`expires_at` text NOT NULL,
	`notified_at` text,
	`decided_at` text,
	`decided_by` text,
	`decision_reason` text,
	`message_id` text,
	`slack_notice` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_approvals`("id", "organization_id", "agent_id", "inbox_id", "status", "why", "recipients", "reason", "message", "expires_at", "notified_at", "decided_at", "decided_by", "decision_reason", "message_id", "created_at", "updated_at") SELECT "id", "organization_id", "agent_id", "inbox_id", "status", "why", "recipients", "reason", "message", "expires_at", "notified_at", "decided_at", "decided_by", "decision_reason", "message_id", "created_at", "updated_at" FROM `approvals`;--> statement-breakpoint
DROP TABLE `approvals`;--> statement-breakpoint
ALTER TABLE `__new_approvals` RENAME TO `approvals`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `approvals_organization_status_idx` ON `approvals` (`organization_id`,`status`,`created_at`);