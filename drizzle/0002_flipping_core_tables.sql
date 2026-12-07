DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE bundles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  stage TEXT NOT NULL DEFAULT 'prospects',
  purchase_price REAL,
  purchase_note TEXT,
  listing_type TEXT,
  ends_at TEXT,
  seed_key TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id INTEGER REFERENCES bundles(id),
  listing_id INTEGER,
  item TEXT NOT NULL DEFAULT '',
  manufacturer TEXT,
  brand TEXT,
  character TEXT,
  series TEXT,
  year INTEGER,
  accessories TEXT,
  packaging TEXT,
  condition TEXT,
  condition_notes TEXT,
  additional_comments TEXT,
  ebay_title TEXT,
  ebay_description TEXT,
  vinted_title TEXT,
  vinted_description TEXT,
  description TEXT,
  listed_date TEXT,
  on_ebay INTEGER NOT NULL DEFAULT 0,
  on_vinted INTEGER NOT NULL DEFAULT 0,
  listed_price REAL,
  sold INTEGER NOT NULL DEFAULT 0,
  sold_price REAL,
  sold_date TEXT,
  shipping_costs REAL,
  protection REAL,
  vat REAL,
  sold_on TEXT,
  stage TEXT NOT NULL DEFAULT 'prospects',
  listed_state TEXT NOT NULL DEFAULT 'unlisted',
  confidence TEXT,
  series_uncertain INTEGER NOT NULL DEFAULT 0,
  id_approved INTEGER NOT NULL DEFAULT 0,
  price_approved INTEGER NOT NULL DEFAULT 0,
  original_identification TEXT,
  original_price REAL,
  price_low REAL,
  price_mid REAL,
  price_high REAL,
  price_rationale TEXT,
  price_basis TEXT,
  josh_price REAL,
  recheck_used INTEGER NOT NULL DEFAULT 0,
  recheck_reason TEXT,
  reference_image_url TEXT,
  reference_blob_key TEXT,
  dropped INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  listed_price REAL,
  listed_date TEXT,
  on_ebay INTEGER NOT NULL DEFAULT 0,
  on_vinted INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id INTEGER REFERENCES bundles(id),
  item_id INTEGER,
  blob_key TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  created_at INTEGER NOT NULL
);
