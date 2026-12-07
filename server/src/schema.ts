// Drizzle schema for the flipping management app.
//
// bundles: a purchase/prospect lot (e.g. an eBay bundle listing).
// items:   every individual figure/accessory — one row each, including
//          duplicates and versions. Items carry the Taxes Listings fields.
// listings: a sale listing grouping one or more items (an item belongs to
//          at most one listing; ungrouped items list on their own).
// photos:  uploaded photo blobs, either against a whole bundle (unassigned)
//          or assigned to one item.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const bundles = sqliteTable("bundles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  source: text("source").notNull().default(""),
  sourceUrl: text("source_url"),
  stage: text("stage", {
    enum: ["prospects", "potential", "bought", "sold"],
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
  // Identification / pricing workflow
  stage: text("stage", {
    enum: ["prospects", "potential", "bought", "sold"],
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
