ALTER TABLE `contacts` ADD `unsubscribe_token` text;--> statement-breakpoint
CREATE UNIQUE INDEX `contacts_unsubscribe_token_unique` ON `contacts` (`unsubscribe_token`);--> statement-breakpoint
ALTER TABLE `idempotency_keys` ADD `request_hash` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `authentication` text;