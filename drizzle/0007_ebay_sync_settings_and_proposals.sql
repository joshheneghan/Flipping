CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text
);
--> statement-breakpoint
CREATE TABLE `ebay_proposals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`item_id` integer,
	`item_ref` text,
	`ebay_listing_id` text,
	`ebay_order_id` text,
	`ebay_title` text,
	`ebay_price` real,
	`ebay_sku` text,
	`match_basis` text NOT NULL DEFAULT 'none',
	`detail` text NOT NULL DEFAULT '',
	`changes` text,
	`status` text NOT NULL DEFAULT 'pending',
	`created_at` integer NOT NULL,
	`decided_at` integer
);
