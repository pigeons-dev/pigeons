CREATE TABLE `approval_links` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`approval_ids` text NOT NULL,
	`sent_to` text NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_links_token_hash_unique` ON `approval_links` (`token_hash`);--> statement-breakpoint
CREATE TABLE `approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`inbox_id` text NOT NULL,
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
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `approvals_organization_status_idx` ON `approvals` (`organization_id`,`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`agent_id` text,
	`target` text,
	`detail` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_log_organization_created_idx` ON `audit_log` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `contact_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text,
	`channel` text DEFAULT 'email' NOT NULL,
	`direction` text DEFAULT 'both' NOT NULL,
	`action` text NOT NULL,
	`match_type` text NOT NULL,
	`match` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `contact_rules_match_idx` ON `contact_rules` (`organization_id`,`match`);--> statement-breakpoint
ALTER TABLE `agents` ADD `inbound_policy` text DEFAULT 'allow' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `outbound_policy` text DEFAULT 'approve_new' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `limits` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `trust` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `warnings` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `automatic` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `blocked` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `organizations` ADD `approver_email` text;--> statement-breakpoint
ALTER TABLE `organizations` ADD `ai_notice` text;--> statement-breakpoint
ALTER TABLE `webhooks` ADD `agent_id` text;--> statement-breakpoint
ALTER TABLE `webhooks` ADD `inbox_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `webhooks_inbox_id_unique` ON `webhooks` (`inbox_id`);