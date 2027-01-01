ALTER TABLE `agents` ADD `inbound_screening` text DEFAULT 'label' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `read_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `approval_links` ADD `message_ids` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `review` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `reviewed_at` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `reviewed_by` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `review_notified_at` text;--> statement-breakpoint
ALTER TABLE `inbox_messages` ADD `envelope_from` text;