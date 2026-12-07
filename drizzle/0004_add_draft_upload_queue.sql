ALTER TABLE `items` ADD COLUMN `draft_state` text DEFAULT 'not_sent' NOT NULL;
--> statement-breakpoint
ALTER TABLE `items` ADD COLUMN `draft_requested_at` integer;
