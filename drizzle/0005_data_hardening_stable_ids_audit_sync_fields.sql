ALTER TABLE bundles ADD COLUMN ref TEXT;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN ref TEXT;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN merged_from TEXT;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN taxes_row INTEGER;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN taxes_synced_at INTEGER;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN ebay_listing_id TEXT;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN vinted_listing_id TEXT;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN sold_synced_at INTEGER;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN payout_date TEXT;
--> statement-breakpoint
CREATE TABLE item_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX item_events_item_idx ON item_events (item_id);
