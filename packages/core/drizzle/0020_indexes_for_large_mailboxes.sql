CREATE TABLE `message_people` (
	`organization_id` text NOT NULL,
	`inbox_id` text NOT NULL,
	`address` text NOT NULL,
	`kind` text NOT NULL,
	`created_at` text NOT NULL,
	`message_id` text NOT NULL,
	PRIMARY KEY(`organization_id`, `inbox_id`, `address`, `kind`, `created_at`, `message_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `message_people_message_idx` ON `message_people` (`message_id`);--> statement-breakpoint
ALTER TABLE `threads` ADD `subject_key` text;--> statement-breakpoint
CREATE INDEX `threads_inbox_idx` ON `threads` (`organization_id`,`inbox_id`,`last_message_at`);--> statement-breakpoint
CREATE INDEX `threads_subject_idx` ON `threads` (`organization_id`,`inbox_id`,`subject_key`);--> statement-breakpoint
CREATE INDEX `api_keys_hash_idx` ON `api_keys` (`hash`);--> statement-breakpoint
CREATE INDEX `api_keys_organization_idx` ON `api_keys` (`organization_id`);--> statement-breakpoint
CREATE INDEX `approvals_organization_created_idx` ON `approvals` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `campaigns_organization_idx` ON `campaigns` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `contacts_organization_created_idx` ON `contacts` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `domains_organization_idx` ON `domains` (`organization_id`);--> statement-breakpoint
CREATE INDEX `emails_ses_message_idx` ON `emails` (`ses_message_id`);--> statement-breakpoint
CREATE INDEX `idempotency_keys_expires_idx` ON `idempotency_keys` (`expires_at`);--> statement-breakpoint
CREATE INDEX `inbox_messages_inbox_idx` ON `inbox_messages` (`organization_id`,`inbox_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `inbox_messages_new_idx` ON `inbox_messages` (`organization_id`,`inbox_id`,`direction`,`taken_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `inbox_messages_thread_idx` ON `inbox_messages` (`organization_id`,`inbox_id`,`thread_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `inbox_messages_message_id_idx` ON `inbox_messages` (`organization_id`,`inbox_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `inbox_messages_ses_message_idx` ON `inbox_messages` (`ses_message_id`,`organization_id`,`inbox_id`,`direction`);--> statement-breakpoint
CREATE INDEX `inboxes_organization_idx` ON `inboxes` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `jobs_due_idx` ON `jobs` (`status`,`run_at`);--> statement-breakpoint
CREATE INDEX `jobs_type_idx` ON `jobs` (`organization_id`,`type`,`status`);--> statement-breakpoint
CREATE INDEX `jobs_completed_idx` ON `jobs` (`completed_at`);--> statement-breakpoint
CREATE INDEX `sequence_enrollments_sequence_idx` ON `sequence_enrollments` (`organization_id`,`sequence_id`,`status`,`enrolled_at`);--> statement-breakpoint
CREATE INDEX `sequence_enrollments_contact_idx` ON `sequence_enrollments` (`organization_id`,`contact_id`);--> statement-breakpoint
CREATE INDEX `sequence_steps_sequence_idx` ON `sequence_steps` (`organization_id`,`sequence_id`,`position`);--> statement-breakpoint
CREATE INDEX `sequences_organization_idx` ON `sequences` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `tasks_organization_created_idx` ON `tasks` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `tasks_context_idx` ON `tasks` (`organization_id`,`context_id`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_webhook_idx` ON `webhook_deliveries` (`organization_id`,`webhook_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_created_idx` ON `webhook_deliveries` (`created_at`);--> statement-breakpoint
CREATE INDEX `webhooks_organization_idx` ON `webhooks` (`organization_id`);--> statement-breakpoint
-- The rest is not in schema.ts: drizzle-kit does not write triggers, and SQLite only uses an index of a few rows when
-- the query names the same rows in so many words.
CREATE INDEX `threads_without_key_idx` ON `threads` (`id`) WHERE `subject_key` IS NULL AND `subject` IS NOT NULL;--> statement-breakpoint
-- The time comes after the file itself in a row, so without this the server would read every file to find the old ones
CREATE INDEX `attachments_content_idx` ON `attachments` (`owner_type`, `created_at`) WHERE `content` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `emails_sending_idx` ON `emails` (`id`) WHERE `status` = 'sending';--> statement-breakpoint
CREATE INDEX `emails_campaign_idx` ON `emails` (`organization_id`, json_extract(`tags`, '$[1]')) WHERE json_extract(`tags`, '$[0]') = 'campaign';--> statement-breakpoint
CREATE INDEX `emails_sequence_idx` ON `emails` (`organization_id`, json_extract(`tags`, '$[2]'), json_extract(`to`, '$[0]')) WHERE json_extract(`tags`, '$[0]') = 'sequence';--> statement-breakpoint
CREATE INDEX `inbox_messages_review_idx` ON `inbox_messages` (`organization_id`, `review`, `created_at`) WHERE `review` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `inbox_messages_review_notified_idx` ON `inbox_messages` (`organization_id`, `review_notified_at`) WHERE `review_notified_at` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `contacts_address_idx` ON `contacts` (`organization_id`, lower(`email`));--> statement-breakpoint
CREATE INDEX `approvals_notified_idx` ON `approvals` (`organization_id`, `notified_at`) WHERE `notified_at` IS NOT NULL;--> statement-breakpoint
-- Keeps the list of who a mailbox wrote to and heard from in step with its messages, whichever way one comes or goes
CREATE TRIGGER `message_people_added` AFTER INSERT ON `inbox_messages` BEGIN
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(new.`from`), 'from', new.`created_at`, new.`id` WHERE new.`direction` = 'inbound';
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(value), iif(new.`direction` = 'outbound', 'to', 'named'), new.`created_at`, new.`id` FROM json_each(new.`to`) WHERE value IS NOT NULL;
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(value), iif(new.`direction` = 'outbound', 'to', 'named'), new.`created_at`, new.`id` FROM json_each(coalesce(new.`cc`, '[]')) WHERE value IS NOT NULL;
END;--> statement-breakpoint
CREATE TRIGGER `message_people_removed` AFTER DELETE ON `inbox_messages` BEGIN
	DELETE FROM `message_people` WHERE `message_id` = old.`id`;
END;--> statement-breakpoint
CREATE TRIGGER `message_people_changed` AFTER UPDATE OF `inbox_id`, `direction`, `from`, `to`, `cc`, `created_at` ON `inbox_messages` BEGIN
	DELETE FROM `message_people` WHERE `message_id` = old.`id`;
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(new.`from`), 'from', new.`created_at`, new.`id` WHERE new.`direction` = 'inbound';
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(value), iif(new.`direction` = 'outbound', 'to', 'named'), new.`created_at`, new.`id` FROM json_each(new.`to`) WHERE value IS NOT NULL;
	INSERT OR IGNORE INTO `message_people` SELECT new.`organization_id`, new.`inbox_id`, lower(value), iif(new.`direction` = 'outbound', 'to', 'named'), new.`created_at`, new.`id` FROM json_each(coalesce(new.`cc`, '[]')) WHERE value IS NOT NULL;
END;--> statement-breakpoint
INSERT OR IGNORE INTO `message_people` SELECT `organization_id`, `inbox_id`, lower(`from`), 'from', `created_at`, `id` FROM `inbox_messages` WHERE `direction` = 'inbound';--> statement-breakpoint
INSERT OR IGNORE INTO `message_people` SELECT m.`organization_id`, m.`inbox_id`, lower(p.value), iif(m.`direction` = 'outbound', 'to', 'named'), m.`created_at`, m.`id` FROM `inbox_messages` m, json_each(m.`to`) p WHERE p.value IS NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `message_people` SELECT m.`organization_id`, m.`inbox_id`, lower(p.value), iif(m.`direction` = 'outbound', 'to', 'named'), m.`created_at`, m.`id` FROM `inbox_messages` m, json_each(coalesce(m.`cc`, '[]')) p WHERE p.value IS NOT NULL;
