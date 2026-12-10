// Drizzle schema for the flipping management app.
//
// bundles: a purchase/prospect lot (e.g. an eBay bundle listing).
// items:   every individual figure/accessory — one row each, including
//          duplicates and versions. Items carry the Taxes Listings fields.
// listings: a sale listing grouping one or more items (an item belongs to
//          at most one listing; ungrouped items list on their own).
// photos:  uploaded photo blobs, either against a whole bundle (unassigned)
//          or assigned to one item.
// item_events: the audit trail — approvals, unapprovals, corrections,
//          rechecks, stage moves, draft-queue transitions and merges,
//          appended as they happen and never rewritten.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const bundles = sqliteTable("bundles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Stable public ID for the lot ("LOT-00001"), assigned once when the
  // bundle is created (or by the hardening backfill) and never changed or
  // reused — the handle that links the prospect listing, the purchase and
  // every item inside it.
  ref: text("ref"),
  title: text("title").notNull().default(""),
  source: text("source").notNull().default(""),
  sourceUrl: text("source_url"),
  stage: text("stage", {
    enum: ["prospects", "potential", "bought", "uploaded", "sold"],
  })
    .notNull()
    .default("prospects"),
  purchasePrice: real("purchase_price"),
  purchaseNote: text("purchase_note"),
  listingType: text("listing_type"), // auction | buy_it_now | null
  endsAt: text("ends_at"), // ISO datetime for auction/BIN end
  seedKey: text("seed_key"), // set only for build-seeded bundles
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Stable public ID ("FLIP-00001"), assigned once when the item is created
  // (or by the hardening backfill) and never changed or reused — the one ID
  // that links this item as a prospect, a purchase, its photos, its Taxes
  // spreadsheet row and its eBay/Vinted listings.
  ref: text("ref"),
  // When items were combined into this one, a JSON list of what went in:
  // [{ ref, name }] for each merged-away item. Merging deletes the original
  // rows and cannot be undone; this record (plus the audit trail) is what
  // preserves where the combined item came from.
  mergedFrom: text("merged_from"),
  bundleId: integer("bundle_id").references(() => bundles.id),
  listingId: integer("listing_id"),
  // Taxes Listings columns
  item: text("item").notNull().default(""),
  manufacturer: text("manufacturer"),
  brand: text("brand"),
  character: text("character"),
  series: text("series"),
  year: integer("year"),
  accessories: text("accessories"),
  packaging: text("packaging"),
  condition: text("condition"),
  conditionNotes: text("condition_notes"),
  additionalComments: text("additional_comments"),
  ebayTitle: text("ebay_title"),
  ebayDescription: text("ebay_description"),
  vintedTitle: text("vinted_title"),
  vintedDescription: text("vinted_description"),
  description: text("description"),
  listedDate: text("listed_date"), // YYYY-MM-DD
  onEbay: integer("on_ebay", { mode: "boolean" }).notNull().default(false),
  onVinted: integer("on_vinted", { mode: "boolean" }).notNull().default(false),
  listedPrice: real("listed_price"),
  sold: integer("sold", { mode: "boolean" }).notNull().default(false),
  soldPrice: real("sold_price"),
  soldDate: text("sold_date"), // YYYY-MM-DD
  shippingCosts: real("shipping_costs"),
  protection: real("protection"),
  vat: real("vat"),
  soldOn: text("sold_on"), // Ebay | Vinted | In Person | other free text
  // Taxes Listings AD–AF (added 10 Dec 2026): the money-received date
  // lives on payoutDate below; bundleName is the bundle name for items
  // with no bundle (for bundled items the bundle's title wins — it is
  // what gets written to column AE); invoice is the sheet's Invoice
  // column (AF), free text.
  bundleName: text("bundle_name"),
  invoice: text("invoice"),
  // Sync links for the later Taxes / eBay / Vinted passes. These are only
  // ever recorded, never written out by the app itself yet: the Taxes
  // Listings row this item maps to, when it was last synced there, the
  // platform listing IDs once drafts/listings exist, when the sale was
  // last synced, and the date the money actually arrived (eBay pays out
  // about a day after the sale; Vinted releases after delivery).
  taxesRow: integer("taxes_row"),
  taxesSyncedAt: integer("taxes_synced_at", { mode: "timestamp_ms" }),
  ebayListingId: text("ebay_listing_id"),
  vintedListingId: text("vinted_listing_id"),
  soldSyncedAt: integer("sold_synced_at", { mode: "timestamp_ms" }),
  payoutDate: text("payout_date"), // YYYY-MM-DD the money was received
  // Identification / pricing workflow
  stage: text("stage", {
    enum: ["prospects", "potential", "bought", "uploaded", "sold"],
  })
    .notNull()
    .default("prospects"),
  listedState: text("listed_state", {
    enum: ["unlisted", "draft", "live", "ended"],
  })
    .notNull()
    .default("unlisted"),
  // Draft-upload queue for Muse: queueing is automatic — the moment a
  // Bought item's gate is complete (identification and price approved, at
  // least one photo uploaded, Condition and Packaging filled in) the item
  // queues itself; if a gate item is later removed it unqueues itself.
  // Muse then fills the Taxes spreadsheet, pulls the generated
  // descriptions back in and creates the eBay/Vinted drafts outside the app,
  // and marks the item draft_uploaded here.
  draftState: text("draft_state", {
    enum: ["not_sent", "queued", "draft_uploaded"],
  })
    .notNull()
    .default("not_sent"),
  draftRequestedAt: integer("draft_requested_at", { mode: "timestamp_ms" }),
  confidence: text("confidence", {
    enum: ["high", "medium", "low", "uncertain"],
  }),
  seriesUncertain: integer("series_uncertain", { mode: "boolean" })
    .notNull()
    .default(false),
  idApproved: integer("id_approved", { mode: "boolean" })
    .notNull()
    .default(false),
  priceApproved: integer("price_approved", { mode: "boolean" })
    .notNull()
    .default(false),
  originalIdentification: text("original_identification"),
  originalPrice: real("original_price"),
  priceLow: real("price_low"),
  priceMid: real("price_mid"),
  priceHigh: real("price_high"),
  priceRationale: text("price_rationale"),
  priceBasis: text("price_basis"), // e.g. "asking prices" — never implied sold
  joshPrice: real("josh_price"),
  recheckUsed: integer("recheck_used", { mode: "boolean" })
    .notNull()
    .default(false),
  recheckReason: text("recheck_reason"),
  referenceImageUrl: text("reference_image_url"),
  referenceBlobKey: text("reference_blob_key"),
  // Set when Josh edits the generated listing copy himself; while false the
  // eBay/Vinted title + description are regenerated from the fields above.
  ebayCopyManual: integer("ebay_copy_manual", { mode: "boolean" })
    .notNull()
    .default(false),
  vintedCopyManual: integer("vinted_copy_manual", { mode: "boolean" })
    .notNull()
    .default(false),
  dropped: integer("dropped", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const listings = sqliteTable("listings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  listedPrice: real("listed_price"),
  listedDate: text("listed_date"),
  onEbay: integer("on_ebay", { mode: "boolean" }).notNull().default(false),
  onVinted: integer("on_vinted", { mode: "boolean" }).notNull().default(false),
  state: text("state", { enum: ["draft", "live", "ended", "sold"] })
    .notNull()
    .default("draft"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const photos = sqliteTable("photos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  bundleId: integer("bundle_id").references(() => bundles.id),
  itemId: integer("item_id"),
  blobKey: text("blob_key").notNull(),
  contentType: text("content_type").notNull().default("image/jpeg"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Snapshot of the Taxes spreadsheet's Listings tab, exactly as last read by
// the sheet sync: one row per non-blank spreadsheet row, in sheet order,
// holding the cell values as displayed text. This is what lets Josh SEE
// what's on his spreadsheet inside the app — including rows that were never
// app items. `itemRef` links a sheet row to the app item the sync matched
// it to (null when the row isn't in the app). The snapshot is replaced
// wholesale on each successful sync; nothing here is ever written back to
// the spreadsheet.
export const taxesSheetRows = sqliteTable("taxes_sheet_rows", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  row: integer("row").notNull(), // the Listings tab row number (2 = first item)
  itemRef: text("item_ref"), // FLIP- ref of the matched app item, if any
  item: text("item"),
  manufacturer: text("manufacturer"),
  brand: text("brand"),
  character: text("character"),
  series: text("series"),
  year: text("year"),
  accessories: text("accessories"),
  packaging: text("packaging"),
  condition: text("condition"),
  conditionNotes: text("condition_notes"),
  additionalComments: text("additional_comments"),
  ebayTitle: text("ebay_title"),
  ebayDescription: text("ebay_description"),
  vintedTitle: text("vinted_title"),
  vintedDescription: text("vinted_description"),
  description: text("description"),
  listedDate: text("listed_date"),
  daysSinceListing: text("days_since_listing"),
  onEbay: text("on_ebay"),
  onVinted: text("on_vinted"),
  listedPrice: text("listed_price"),
  sold: text("sold"),
  soldPrice: text("sold_price"),
  soldDate: text("sold_date"),
  shippingCosts: text("shipping_costs"),
  protection: text("protection"),
  vat: text("vat"),
  total: text("total"),
  soldOn: text("sold_on"),
  moneyReceivedDate: text("money_received_date"),
  bundleName: text("bundle_name"),
  invoice: text("invoice"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }).notNull(),
});

// App-level settings Josh enters in the app itself (currently the eBay
// sync backend URL and its API key). Values live server-side only: the
// API key is never sent back to the client — actions report only whether
// one is saved.
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value"),
});

// One proposed change from the read-only eBay sync: something eBay shows
// (a live/ended offer, a sold order line) matched to an app item, waiting
// for Josh's approval. Nothing here changes an item until he approves
// the proposal; dismissed proposals are kept so the same eBay state
// isn't proposed again on the next check. `changes` is a JSON object of
// the exact field values approving would apply (sold price/date, listed
// price), computed when the proposal was made so approval applies what
// Josh saw. `matchBasis` records WHY the pair was matched (a shared
// eBay listing ID, the item's FLIP- ref as the listing SKU, or title +
// price agreement) — a title on its own never matches.
export const ebayProposals = sqliteTable("ebay_proposals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: ["offer_live", "offer_ended", "order_sold"],
  }).notNull(),
  itemId: integer("item_id"),
  itemRef: text("item_ref"),
  ebayListingId: text("ebay_listing_id"),
  ebayOrderId: text("ebay_order_id"),
  ebayTitle: text("ebay_title"),
  ebayPrice: real("ebay_price"),
  ebaySku: text("ebay_sku"),
  matchBasis: text("match_basis", {
    enum: ["listing_id", "sku", "title_price", "title_live"],
  })
    .notNull()
    .default("title_price"),
  detail: text("detail").notNull().default(""),
  changes: text("changes"),
  status: text("status", { enum: ["pending", "applied", "dismissed"] })
    .notNull()
    .default("pending"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
});

// Append-only audit trail for one item: every approval, unapproval,
// correction, recheck, stage move, draft-queue transition, draft upload,
// sale and merge, recorded when it happens. Muse's original identification
// and price stay on the item row itself (originalIdentification /
// originalPrice); the trail shows how the current values were reached from
// them, so an approval or correction never silently overwrites the record.
export const itemEvents = sqliteTable("item_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: integer("item_id").notNull(),
  kind: text("kind", {
    enum: [
      "created",
      "state_recorded",
      "approved_id",
      "unapproved_id",
      "approved_price",
      "unapproved_price",
      "id_corrected",
      "price_corrected",
      "recheck_requested",
      "stage_changed",
      "merged_into",
      "draft_queued",
      "draft_unqueued",
      "draft_uploaded",
      "image_checked",
      "sold_recorded",
      "taxes_synced",
      "written_to_spreadsheet",
      "ebay_synced",
    ],
  }).notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
