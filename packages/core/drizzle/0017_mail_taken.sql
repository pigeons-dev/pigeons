ALTER TABLE `inbox_messages` ADD `taken_at` text;--> statement-breakpoint
-- Mail that is already there is not new: an agent that starts to listen must not be handed its whole history
UPDATE `inbox_messages` SET `taken_at` = `created_at` WHERE `direction` = 'inbound';
