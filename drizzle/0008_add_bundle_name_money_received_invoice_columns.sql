ALTER TABLE `items` ADD COLUMN `bundle_name` text;
--> statement-breakpoint
ALTER TABLE `items` ADD COLUMN `invoice` text;
--> statement-breakpoint
ALTER TABLE `taxes_sheet_rows` ADD COLUMN `money_received_date` text;
--> statement-breakpoint
ALTER TABLE `taxes_sheet_rows` ADD COLUMN `bundle_name` text;
--> statement-breakpoint
ALTER TABLE `taxes_sheet_rows` ADD COLUMN `invoice` text;
