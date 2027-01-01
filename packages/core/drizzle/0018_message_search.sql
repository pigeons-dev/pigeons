-- Search in mail. A full-text index of what a message says, kept apart from the message: the index holds words and
-- where they stand, not the text a second time. Each message gets a number of its own, which never changes, and
-- the triggers below keep the index in step with the mailbox whichever way a message comes or goes.
CREATE TABLE `message_search_docs` (
	`doc` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_search_docs_message_unique` ON `message_search_docs` (`message_id`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `message_search` USING fts5(
	inbox, subject, body, people, files,
	content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER `message_search_added` AFTER INSERT ON `inbox_messages` BEGIN
	INSERT INTO `message_search_docs` (`message_id`) VALUES (new.`id`);
	INSERT INTO `message_search` (rowid, inbox, subject, body, people, files) VALUES (
		last_insert_rowid(),
		new.`inbox_id`,
		coalesce(new.`subject`, ''),
		substr(coalesce(new.`text`, ''), 1, 100000),
		new.`from` || ' ' || coalesce(new.`to`, '') || ' ' || coalesce(new.`cc`, ''),
		coalesce((SELECT group_concat(json_extract(value, '$.filename'), ' ') FROM json_each(new.`attachments`)), '')
	);
END;
--> statement-breakpoint
CREATE TRIGGER `message_search_removed` AFTER DELETE ON `inbox_messages` BEGIN
	DELETE FROM `message_search` WHERE rowid = (SELECT `doc` FROM `message_search_docs` WHERE `message_id` = old.`id`);
	DELETE FROM `message_search_docs` WHERE `message_id` = old.`id`;
END;
--> statement-breakpoint
-- Mail that is already there, oldest first, so that a higher number is a newer message
INSERT INTO `message_search_docs` (`message_id`) SELECT `id` FROM `inbox_messages` ORDER BY `created_at`, rowid;
--> statement-breakpoint
INSERT INTO `message_search` (rowid, inbox, subject, body, people, files)
SELECT d.`doc`, m.`inbox_id`, coalesce(m.`subject`, ''), substr(coalesce(m.`text`, ''), 1, 100000),
	m.`from` || ' ' || coalesce(m.`to`, '') || ' ' || coalesce(m.`cc`, ''),
	coalesce((SELECT group_concat(json_extract(value, '$.filename'), ' ') FROM json_each(m.`attachments`)), '')
FROM `inbox_messages` m JOIN `message_search_docs` d ON d.`message_id` = m.`id`;
