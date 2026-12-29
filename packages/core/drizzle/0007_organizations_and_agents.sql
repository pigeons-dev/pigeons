CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`handle` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`labels` text,
	`metadata` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_organization_handle_unique` ON `agents` (`organization_id`,`handle`);--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`external_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`default_domain` text,
	`from_email` text,
	`metadata` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_external_id_unique` ON `organizations` (`external_id`);--> statement-breakpoint
INSERT INTO `organizations` (`id`, `name`, `status`, `created_at`, `updated_at`) VALUES ('org_default', 'Default', 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));--> statement-breakpoint
DROP INDEX `contacts_email_unique`;--> statement-breakpoint
ALTER TABLE `contacts` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `contacts_organization_email_unique` ON `contacts` (`organization_id`,`email`);--> statement-breakpoint
DROP INDEX `subscription_topics_name_unique`;--> statement-breakpoint
ALTER TABLE `subscription_topics` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `subscription_topics_organization_name_unique` ON `subscription_topics` (`organization_id`,`name`);--> statement-breakpoint
DROP INDEX `templates_slug_unique`;--> statement-breakpoint
ALTER TABLE `templates` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `templates_organization_slug_unique` ON `templates` (`organization_id`,`slug`);--> statement-breakpoint
ALTER TABLE `api_keys` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `kind` text DEFAULT 'admin' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `agent_id` text;--> statement-breakpoint
ALTER TABLE `campaigns` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `emails` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
CREATE INDEX `emails_organization_created_idx` ON `emails` (`organization_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `idempotency_keys` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `inboxes` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `inboxes` ADD `agent_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `inboxes_agent_id_unique` ON `inboxes` (`agent_id`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `sequence_enrollments` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `sequence_steps` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `sequences` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `threads` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;--> statement-breakpoint
ALTER TABLE `webhooks` ADD `organization_id` text DEFAULT 'org_default' NOT NULL;