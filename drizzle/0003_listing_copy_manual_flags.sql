ALTER TABLE items ADD COLUMN ebay_copy_manual integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN vinted_copy_manual integer DEFAULT 0 NOT NULL;
