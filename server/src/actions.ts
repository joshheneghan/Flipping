// Actions for the flipping management app.
//
// Data model: bundles (a lot at one stage) -> items (every individual
// figure, Taxes Listings fields) -> listings (a sale grouping of items).
// Photos are blobs assigned to a bundle (unassigned) or an item.
// No field on an item is mandatory: partial records save and progress.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const stageEnum = z.enum(["prospects", "potential", "bought", "sold"]);
const confidenceEnum = z.enum(["high", "medium", "low", "uncertain"]);
const listedStateEnum = z.enum(["unlisted", "draft", "live", "ended"]);
const draftStateEnum = z.enum(["not_sent", "queued", "draft_uploaded"]);

const itemOut = z.object({
  id: z.number(),
  ref: z.string().nullable(),
  mergedFrom: z.string().nullable(),
  bundleId: z.number().nullable(),
  listingId: z.number().nullable(),
  item: z.string(),
  manufacturer: z.string().nullable(),
  brand: z.string().nullable(),
  character: z.string().nullable(),
  series: z.string().nullable(),
  year: z.number().nullable(),
  accessories: z.string().nullable(),
  packaging: z.string().nullable(),
  condition: z.string().nullable(),
  conditionNotes: z.string().nullable(),
  additionalComments: z.string().nullable(),
  ebayTitle: z.string().nullable(),
  ebayDescription: z.string().nullable(),
  vintedTitle: z.string().nullable(),
  vintedDescription: z.string().nullable(),
  description: z.string().nullable(),
  listedDate: z.string().nullable(),
  onEbay: z.boolean(),
  onVinted: z.boolean(),
  listedPrice: z.number().nullable(),
  sold: z.boolean(),
  soldPrice: z.number().nullable(),
  soldDate: z.string().nullable(),
  shippingCosts: z.number().nullable(),
  protection: z.number().nullable(),
  vat: z.number().nullable(),
  total: z.number().nullable(),
  soldOn: z.string().nullable(),
  taxesRow: z.number().nullable(),
  taxesSyncedAt: z.string().nullable(),
  ebayListingId: z.string().nullable(),
  vintedListingId: z.string().nullable(),
  soldSyncedAt: z.string().nullable(),
  payoutDate: z.string().nullable(),
  stage: stageEnum,
  listedState: listedStateEnum,
  draftState: draftStateEnum,
  draftRequestedAt: z.string().nullable(),
  confidence: confidenceEnum.nullable(),
  seriesUncertain: z.boolean(),
  idApproved: z.boolean(),
  priceApproved: z.boolean(),
  originalIdentification: z.string().nullable(),
  originalPrice: z.number().nullable(),
  priceLow: z.number().nullable(),
  priceMid: z.number().nullable(),
  priceHigh: z.number().nullable(),
  priceRationale: z.string().nullable(),
  priceBasis: z.string().nullable(),
  joshPrice: z.number().nullable(),
  recheckUsed: z.boolean(),
  recheckReason: z.string().nullable(),
  referenceImageUrl: z.string().nullable(),
  referenceUrl: z.string().nullable(),
  ebayCopyManual: z.boolean(),
  vintedCopyManual: z.boolean(),
  dropped: z.boolean(),
  photoUrls: z.array(z.string()),
});

type ItemRow = typeof schema.items.$inferSelect;

// ---------------------------------------------------------------------------
// Data hardening: stable IDs and the audit trail.
//
// Every item carries one stable public ref ("FLIP-00001") and every bundle
// one of its own ("LOT-00001"), derived from the row id, assigned once and
// never changed or reused — the handle linking prospect, purchase, photos,
// Taxes row and platform listings. The audit trail (item_events) is
// append-only: approvals, corrections, rechecks, stage moves, queue
// transitions and merges are recorded as they happen, and Muse's original
// identification/price stay on the item row, never overwritten.
// ---------------------------------------------------------------------------

function refForItem(id: number): string {
  return `FLIP-${String(id).padStart(5, "0")}`;
}

function refForBundle(id: number): string {
  return `LOT-${String(id).padStart(5, "0")}`;
}

type EventKind = (typeof schema.itemEvents.$inferInsert)["kind"];

async function logItemEvent(
  ctx: Ctx,
  itemId: number,
  kind: EventKind,
  detail: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.itemEvents).values({ itemId, kind, detail });
}

// One-line summary of what an item is identified as, for audit details.
function idSummary(row: ItemRow): string {
  const parts = [row.character ?? row.item, row.series]
    .map((p) => (p ?? "").trim())
    .filter((p) => p !== "");
  let out = parts.join(" — ");
  const maker = [row.manufacturer, row.brand]
    .map((p) => (p ?? "").trim())
    .filter((p) => p !== "")
    .join(" ");
  const extras = [maker, row.year != null ? String(row.year) : ""]
    .filter((p) => p !== "")
    .join(", ");
  if (extras !== "") out = out === "" ? extras : `${out} (${extras})`;
  return out === "" ? "Unnamed item" : out;
}

function gbpText(n: number | null | undefined): string {
  return n == null ? "no price set" : `£${n.toFixed(2)}`;
}

// The price figure an approval refers to: the listed price where one is
// stored, otherwise Josh's price, otherwise Muse's suggested price.
function effectivePrice(row: ItemRow): number | null {
  return row.listedPrice ?? row.joshPrice ?? row.priceMid;
}

const STAGE_LABELS: Record<string, string> = {
  prospects: "Prospects",
  potential: "Potential",
  bought: "Bought",
  sold: "Sold",
};

// Diffs a before/after pair of item rows and appends the audit events the
// change represents: approval flips, identification/price corrections
// (only once Muse has proposed something — an original identification or
// price on the row, or a standing approval — so plain first-time data entry
// doesn't flood the trail), stage moves and recorded sales.
async function logItemChanges(
  ctx: Ctx,
  before: ItemRow,
  after: ItemRow,
): Promise<void> {
  const events: { kind: EventKind; detail: string }[] = [];

  if (before.idApproved !== after.idApproved) {
    events.push(
      after.idApproved
        ? {
            kind: "approved_id",
            detail: `Identification approved: ${idSummary(after)}.`,
          }
        : {
            kind: "unapproved_id",
            detail: "Identification approval removed.",
          },
    );
  }
  if (before.priceApproved !== after.priceApproved) {
    if (after.priceApproved) {
      events.push({
        kind: "approved_price",
        detail: `Price approved at ${gbpText(effectivePrice(after))}.`,
      });
    } else {
      const priceMoved =
        before.listedPrice !== after.listedPrice &&
        before.listedPrice != null &&
        after.listedPrice != null;
      events.push({
        kind: "unapproved_price",
        detail: priceMoved
          ? `Price approval removed — the listed price changed from ${gbpText(before.listedPrice)} to ${gbpText(after.listedPrice)}.`
          : "Price approval removed.",
      });
    }
  }

  const idChanged =
    before.item !== after.item ||
    before.character !== after.character ||
    before.series !== after.series ||
    before.manufacturer !== after.manufacturer ||
    before.brand !== after.brand ||
    before.year !== after.year;
  if (
    idChanged &&
    (before.originalIdentification != null || before.idApproved)
  ) {
    events.push({
      kind: "id_corrected",
      detail:
        `Identification edited: "${idSummary(before)}" → "${idSummary(after)}".` +
        (after.originalIdentification
          ? ` Muse's original identification is kept on the item: "${after.originalIdentification}".`
          : ""),
    });
  }

  const priceParts: string[] = [];
  const priceField = (
    label: string,
    a: number | null,
    b: number | null,
  ) => {
    if (a !== b) priceParts.push(`${label} ${gbpText(a)} → ${gbpText(b)}`);
  };
  priceField("Suggested price", before.priceMid, after.priceMid);
  priceField("Low", before.priceLow, after.priceLow);
  priceField("High", before.priceHigh, after.priceHigh);
  priceField("Your price", before.joshPrice, after.joshPrice);
  priceField("Listed price", before.listedPrice, after.listedPrice);
  if (
    priceParts.length > 0 &&
    (before.originalPrice != null || before.priceApproved)
  ) {
    events.push({
      kind: "price_corrected",
      detail:
        `Price edited: ${priceParts.join("; ")}.` +
        (after.originalPrice != null
          ? ` Muse's original suggested price (${gbpText(after.originalPrice)}) is kept on the item.`
          : ""),
    });
  }

  if (before.stage !== after.stage) {
    events.push({
      kind: "stage_changed",
      detail: `Moved from ${STAGE_LABELS[before.stage] ?? before.stage} to ${STAGE_LABELS[after.stage] ?? after.stage}.`,
    });
  }
  if (!before.sold && after.sold) {
    events.push({
      kind: "sold_recorded",
      detail:
        `Recorded as sold${after.soldOn ? ` on ${after.soldOn}` : ""}` +
        `${after.soldPrice != null ? ` for ${gbpText(after.soldPrice)}` : ""}` +
        `${after.soldDate ? ` on ${after.soldDate}` : ""}.`,
    });
  }

  for (const e of events) {
    await logItemEvent(ctx, after.id, e.kind, e.detail);
  }
}

// ---------------------------------------------------------------------------
// Automatic draft-upload queue. Josh does not send items for upload himself:
// the moment a Bought item's gate is complete — identification approved,
// price approved, at least one photo uploaded, and Condition and Packaging
// filled in (both his to set) — it queues itself for Muse's draft upload.
// If any gate item is later removed or unapproved before Muse uploads the
// drafts, the item unqueues itself again. Items already draft_uploaded are
// never touched.
// ---------------------------------------------------------------------------

async function syncDraftQueue(ctx: Ctx, itemId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.items)
    .where(eq(schema.items.id, itemId))
    .limit(1);
  const row = rows[0];
  if (!row || row.draftState === "draft_uploaded") return;
  let complete =
    row.stage === "bought" &&
    row.idApproved &&
    row.priceApproved &&
    Boolean(row.condition?.trim()) &&
    Boolean(row.packaging?.trim());
  if (complete) {
    const itemPhotos = await db
      .select({ id: schema.photos.id })
      .from(schema.photos)
      .where(eq(schema.photos.itemId, itemId))
      .limit(1);
    complete = itemPhotos.length > 0;
  }
  if (complete && row.draftState !== "queued") {
    await db
      .update(schema.items)
      .set({ draftState: "queued", draftRequestedAt: new Date() })
      .where(eq(schema.items.id, itemId));
    await logItemEvent(
      ctx,
      itemId,
      "draft_queued",
      "Queued automatically for Muse draft upload — identification and price approved, photo uploaded, condition and packaging filled in.",
    );
  } else if (!complete && row.draftState === "queued") {
    await db
      .update(schema.items)
      .set({ draftState: "not_sent", draftRequestedAt: null })
      .where(eq(schema.items.id, itemId));
    await logItemEvent(
      ctx,
      itemId,
      "draft_unqueued",
      "Came back out of the draft-upload queue — something the upload needs was taken away or unapproved.",
    );
  }
}

// ---------------------------------------------------------------------------
// Generated listing copy. Titles and descriptions are built from the item's
// Taxes fields (the same pattern as Josh's spreadsheet template) whenever he
// hasn't edited that platform's copy himself.
// ---------------------------------------------------------------------------

type CopyFields = Pick<
  ItemRow,
  | "item"
  | "manufacturer"
  | "brand"
  | "character"
  | "series"
  | "year"
  | "accessories"
  | "packaging"
  | "condition"
  | "conditionNotes"
  | "additionalComments"
>;

function generatedTitle(row: CopyFields): string {
  const parts: string[] = [];
  const push = (v: string | number | null | undefined) => {
    if (v == null) return;
    const t = String(v).trim();
    if (t === "") return;
    if (parts.some((p) => p.toLowerCase() === t.toLowerCase())) return;
    parts.push(t);
  };
  push(row.manufacturer);
  push(row.brand);
  // If the item name already starts with the character name (e.g. item
  // "Reflector (1 of 3)", character "Reflector"), use the item name alone
  // rather than repeating the character.
  const namePart =
    row.character &&
    row.item &&
    row.item !== row.character &&
    row.item.toLowerCase().startsWith(row.character.toLowerCase())
      ? row.item
      : (row.character ?? row.item);
  push(namePart);
  if (namePart !== row.item) push(row.item);
  push(row.series);
  push(row.year);
  push(row.packaging);
  const title = parts.join(" ").replace(/\s+/g, " ").trim();
  return title.slice(0, 140).trim();
}

function generatedDescription(row: CopyFields): string {
  const lines: string[] = [];
  const title = generatedTitle(row);
  if (title) lines.push(title, "");
  const add = (label: string, v: string | number | null | undefined) => {
    if (v == null) return;
    const t = String(v).trim();
    if (t !== "") lines.push(`${label}: ${t}`);
  };
  add("Manufacturer", row.manufacturer);
  add("Brand", row.brand);
  add("Character", row.character);
  add("Series", row.series);
  add("Year", row.year);
  add("Accessories", row.accessories);
  add("Packaging", row.packaging);
  add("Condition", row.condition);
  if (row.conditionNotes && row.conditionNotes.trim() !== "") {
    lines.push("", "Condition notes:", row.conditionNotes.trim());
  }
  if (row.additionalComments && row.additionalComments.trim() !== "") {
    lines.push("", row.additionalComments.trim());
  }
  lines.push(
    "",
    "Shipping & packaging: packaged carefully and posted promptly — please check the photos for the exact item and its condition.",
  );
  return lines.join("\n").trim();
}

function generatedCopy(row: CopyFields): {
  ebayTitle: string | null;
  ebayDescription: string | null;
  vintedTitle: string | null;
  vintedDescription: string | null;
} {
  const title = generatedTitle(row);
  const desc = generatedDescription(row);
  return {
    ebayTitle: title === "" ? null : title,
    ebayDescription: desc === "" ? null : desc,
    vintedTitle: title === "" ? null : title.slice(0, 100).trim(),
    vintedDescription: desc === "" ? null : desc,
  };
}

function daysSinceListed(row: ItemRow): number | null {
  if (!row.listedDate) return null;
  if (row.sold) return 0;
  const listed = new Date(`${row.listedDate}T00:00:00`);
  if (Number.isNaN(listed.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((today.getTime() - listed.getTime()) / 86400000));
}

async function toItemOut(
  ctx: Ctx,
  row: ItemRow,
  photoUrlsByItem: Map<number, string[]>,
) {
  let referenceUrl: string | null = row.referenceImageUrl;
  if (row.referenceBlobKey) {
    referenceUrl = await ctx.blobs.getUrl(row.referenceBlobKey);
  }
  const total =
    row.soldPrice == null
      ? null
      : row.soldPrice -
        (row.shippingCosts ?? 0) -
        (row.protection ?? 0) -
        (row.vat ?? 0);
  return {
    id: row.id,
    ref: row.ref,
    mergedFrom: row.mergedFrom,
    bundleId: row.bundleId,
    listingId: row.listingId,
    item: row.item,
    manufacturer: row.manufacturer,
    brand: row.brand,
    character: row.character,
    series: row.series,
    year: row.year,
    accessories: row.accessories,
    packaging: row.packaging,
    condition: row.condition,
    conditionNotes: row.conditionNotes,
    additionalComments: row.additionalComments,
    ebayTitle: row.ebayTitle,
    ebayDescription: row.ebayDescription,
    vintedTitle: row.vintedTitle,
    vintedDescription: row.vintedDescription,
    description: row.description,
    listedDate: row.listedDate,
    onEbay: row.onEbay,
    onVinted: row.onVinted,
    listedPrice: row.listedPrice,
    sold: row.sold,
    soldPrice: row.soldPrice,
    soldDate: row.soldDate,
    shippingCosts: row.shippingCosts,
    protection: row.protection,
    vat: row.vat,
    total,
    soldOn: row.soldOn,
    taxesRow: row.taxesRow,
    taxesSyncedAt: row.taxesSyncedAt ? row.taxesSyncedAt.toISOString() : null,
    ebayListingId: row.ebayListingId,
    vintedListingId: row.vintedListingId,
    soldSyncedAt: row.soldSyncedAt ? row.soldSyncedAt.toISOString() : null,
    payoutDate: row.payoutDate,
    stage: row.stage,
    listedState: row.listedState,
    draftState: row.draftState,
    draftRequestedAt: row.draftRequestedAt
      ? row.draftRequestedAt.toISOString()
      : null,
    confidence: row.confidence,
    seriesUncertain: row.seriesUncertain,
    idApproved: row.idApproved,
    priceApproved: row.priceApproved,
    originalIdentification: row.originalIdentification,
    originalPrice: row.originalPrice,
    priceLow: row.priceLow,
    priceMid: row.priceMid,
    priceHigh: row.priceHigh,
    priceRationale: row.priceRationale,
    priceBasis: row.priceBasis,
    joshPrice: row.joshPrice,
    recheckUsed: row.recheckUsed,
    recheckReason: row.recheckReason,
    referenceImageUrl: row.referenceImageUrl,
    referenceUrl,
    ebayCopyManual: row.ebayCopyManual,
    vintedCopyManual: row.vintedCopyManual,
    dropped: row.dropped,
    photoUrls: photoUrlsByItem.get(row.id) ?? [],
    daysSinceListing: daysSinceListed(row),
  };
}

const itemOutWithDays = itemOut.extend({
  daysSinceListing: z.number().nullable(),
});

// ---------------------------------------------------------------------------
// Seed: Transformers baseline (7 Dec 2026), expanded to individual rows.
// Muse prices are public asking prices, not sold prices. Josh's prices are
// his quick notes (no series recorded). Grouped entries are split so every
// figure is its own row; splits are noted on the rows they affect.
// ---------------------------------------------------------------------------

type SeedEntry = {
  name: string;
  identification: string;
  confidence: "high" | "medium" | "low";
  muse: number;
  josh: number;
  qty?: number;
  splitInto?: { name: string; muse: number; josh: number; note: string }[];
  accessories?: string;
  seriesUncertain?: boolean;
};

const SEED_ENTRIES: SeedEntry[] = [
  { name: "Reflector", identification: "Siege Deluxe", confidence: "high", muse: 74.99, josh: 80, qty: 3 },
  { name: "Wheeljack", identification: "Earthrise/Kingdom Deluxe", confidence: "medium", muse: 19.99, josh: 18 },
  { name: "Crashbar", identification: "Legacy Evolution Deluxe", confidence: "high", muse: 14.99, josh: 15 },
  { name: "Hound", identification: "Siege Deluxe", confidence: "high", muse: 15.99, josh: 12 },
  { name: "Perceptor", identification: "Studio Series 86 Voyager", confidence: "high", muse: 34.99, josh: 30 },
  {
    name: "Thundercracker and Skywarp",
    identification: "Siege Voyager tetrajets",
    confidence: "high",
    muse: 69.98,
    josh: 55,
    splitInto: [
      { name: "Thundercracker", muse: 34.99, josh: 27.5, note: "Josh priced the pair with Skywarp together (£55)." },
      { name: "Skywarp", muse: 34.99, josh: 27.5, note: "Josh priced the pair with Thundercracker together (£55)." },
    ],
  },
  { name: "Galvatron", identification: "Kingdom Leader", confidence: "high", muse: 24.99, josh: 20 },
  { name: "Megatron", identification: "Siege Voyager", confidence: "medium", muse: 24.99, josh: 20 },
  { name: "Mirage", identification: "Siege Deluxe (probable)", confidence: "medium", muse: 24.99, josh: 40, seriesUncertain: true },
  { name: "Trailbreaker", identification: "Earthrise Deluxe", confidence: "high", muse: 17.99, josh: 15 },
  { name: "Sunstreaker", identification: "Earthrise Deluxe", confidence: "high", muse: 16.99, josh: 10 },
  { name: "Beachcomber", identification: "Power of the Primes Legends", confidence: "medium", muse: 12.99, josh: 10 },
  { name: "Ultra Magnus", identification: "WFC Leader, Siege or Kingdom", confidence: "medium", muse: 44.99, josh: 45, seriesUncertain: true },
  {
    name: "Blaster and Eject",
    identification: "Kingdom Voyager + Core Eject",
    confidence: "high",
    muse: 27.99,
    josh: 20,
    splitInto: [
      { name: "Blaster", muse: 22.99, josh: 16, note: "Split from the combined Blaster + Eject baseline price (£27.99 Muse / £20 Josh)." },
      { name: "Eject", muse: 5.0, josh: 4, note: "Split from the combined Blaster + Eject baseline price (£27.99 Muse / £20 Josh)." },
    ],
  },
  { name: "Soundwave", identification: "Siege Voyager", confidence: "high", muse: 19.99, josh: 20, accessories: "No cassettes" },
  { name: "Astrotrain", identification: "Siege/Earthrise Leader", confidence: "high", muse: 54.99, josh: 70 },
  { name: "Quintesson Judge", identification: "Earthrise Voyager", confidence: "high", muse: 44.99, josh: 30 },
  { name: "Blitzwing", identification: "Legacy Leader", confidence: "high", muse: 29.99, josh: 20 },
  { name: "Shockwave", identification: "Siege Leader with add-ons", confidence: "high", muse: 64.99, josh: 50 },
  { name: "Starscream", identification: "SS86 Coronation Voyager", confidence: "medium", muse: 44.99, josh: 45 },
  { name: "Jazz", identification: "Studio Series 86 Deluxe", confidence: "medium", muse: 44.99, josh: 40 },
  { name: "Optimus Prime", identification: "Earthrise/Kingdom Leader with trailer", confidence: "high", muse: 39.99, josh: 40 },
  { name: "Springer", identification: "Siege Voyager", confidence: "medium", muse: 27.99, josh: 25 },
  { name: "Beachcomber 2", identification: "Legacy Evolution Deluxe", confidence: "high", muse: 17.99, josh: 15 },
  { name: "Scraphook", identification: "Legacy Evolution Deluxe", confidence: "high", muse: 16.99, josh: 12 },
  { name: "Tailgate", identification: "Power of the Primes Legends", confidence: "medium", muse: 12.99, josh: 10 },
  { name: "Brawn", identification: "Studio Series 86 Deluxe", confidence: "medium", muse: 19.99, josh: 8 },
  { name: "Outback", identification: "Power of the Primes Legends", confidence: "medium", muse: 9.99, josh: 10 },
  { name: "Windcharger", identification: "Power of the Primes Legends", confidence: "medium", muse: 9.99, josh: 8 },
];

function splitEven(total: number, n: number): number[] {
  const parts: number[] = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    if (i === n - 1) {
      parts.push(Math.round((total - acc) * 100) / 100);
    } else {
      const p = Math.round((total / n) * 100) / 100;
      parts.push(p);
      acc += p;
    }
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Merging items. Combining items means ONE item as a whole: the selected
// rows merge into a single item record (the lowest-id row survives) and the
// merged-away rows are deleted. Prices that were split across the rows are
// summed back together (so the three Reflector rows at £25 + £25 + £24.99
// Muse / £26.67 + £26.67 + £26.66 Josh become one item at £74.99 / £80).
// Photos move to the surviving item; approval only carries over when every
// merged row had it; the bundle is preserved.
// ---------------------------------------------------------------------------

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function sumNullable(
  rows: ItemRow[],
  pick: (r: ItemRow) => number | null,
): number | null {
  const vals = rows
    .map(pick)
    .filter((v): v is number => v != null);
  if (vals.length === 0) return null;
  return round2(vals.reduce((a, b) => a + b, 0));
}

function joinDistinct(
  values: (string | null | undefined)[],
  sep: string,
): string | null {
  const seen: string[] = [];
  for (const v of values) {
    const t = (v ?? "").trim();
    if (t !== "" && !seen.some((s) => s.toLowerCase() === t.toLowerCase())) {
      seen.push(t);
    }
  }
  return seen.length === 0 ? null : seen.join(sep);
}

async function mergeItemRows(
  ctx: Ctx,
  itemIds: number[],
  titleOverride: string,
): Promise<{ keeperId: number; deletedIds: number[] }> {
  const db = ctx.db<typeof schema>();
  const uniqueIds = Array.from(new Set(itemIds));
  if (uniqueIds.length < 2) {
    throw new Error("Select at least two items to combine into one item.");
  }
  const allRows = await db.select().from(schema.items);
  const rows = allRows
    .filter((r) => uniqueIds.includes(r.id))
    .sort((a, b) => a.id - b.id);
  if (rows.length !== uniqueIds.length) {
    throw new Error("Some of those items no longer exist — refresh and try again.");
  }
  const bundleIds = new Set(rows.map((r) => r.bundleId ?? 0));
  if (bundleIds.size > 1) {
    throw new Error(
      "Combined items have to stay within one bundle — select items from a single bundle.",
    );
  }
  const stages = new Set(rows.map((r) => r.stage));
  if (stages.size > 1) {
    throw new Error("Only items in the same tab can be combined into one item.");
  }
  const keeper = rows[0];
  if (!keeper) throw new Error("No items to combine.");
  const rest = rows.slice(1);

  const character =
    titleOverride.trim() !== ""
      ? titleOverride.trim()
      : joinDistinct(
          rows.map((r) => r.character),
          " + ",
        );
  const itemName =
    titleOverride.trim() !== ""
      ? titleOverride.trim()
      : (character ?? keeper.item);
  const confidenceRank: Record<string, number> = {
    high: 3,
    medium: 2,
    low: 1,
    uncertain: 0,
  };
  const confidences = rows
    .map((r) => r.confidence)
    .filter((c): c is NonNullable<ItemRow["confidence"]> => c != null);
  const worstConfidence =
    confidences.length === 0
      ? keeper.confidence
      : confidences.reduce((worst, c) =>
          (confidenceRank[c] ?? 0) < (confidenceRank[worst] ?? 0) ? c : worst,
        );
  const listedRank: Record<string, number> = {
    unlisted: 0,
    draft: 1,
    ended: 2,
    live: 3,
  };
  const listedState = rows.reduce(
    (best, r) =>
      (listedRank[r.listedState] ?? 0) > (listedRank[best] ?? 0)
        ? r.listedState
        : best,
    keeper.listedState,
  );
  const listedDates = rows
    .map((r) => r.listedDate)
    .filter((d): d is string => d != null)
    .sort();
  // Provenance for the combined item: every row going into the merge,
  // including anything an earlier merge already brought in. The merged-away
  // rows are deleted below and cannot be split back out — this record and
  // the audit event are what preserves where the combined item came from.
  const mergedIn = rows.map((r) => ({
    ref: r.ref ?? refForItem(r.id),
    name: idSummary(r),
  }));
  let priorMerged: { ref: string; name: string }[] = [];
  if (keeper.mergedFrom) {
    try {
      const parsed: unknown = JSON.parse(keeper.mergedFrom);
      if (Array.isArray(parsed)) {
        priorMerged = parsed.filter(
          (p): p is { ref: string; name: string } =>
            typeof p === "object" &&
            p !== null &&
            typeof (p as { ref?: unknown }).ref === "string" &&
            typeof (p as { name?: unknown }).name === "string",
        );
      }
    } catch {
      priorMerged = [];
    }
  }
  const mergedFrom = JSON.stringify([...priorMerged, ...mergedIn]);
  const years = Array.from(
    new Set(rows.map((r) => r.year).filter((y): y is number => y != null)),
  );

  const patch: Partial<typeof schema.items.$inferInsert> = {
    item: itemName,
    mergedFrom,
    character,
    series: joinDistinct(
      rows.map((r) => r.series),
      " + ",
    ),
    manufacturer: joinDistinct(
      rows.map((r) => r.manufacturer),
      " / ",
    ),
    brand: joinDistinct(
      rows.map((r) => r.brand),
      " / ",
    ),
    year: years.length === 1 ? (years[0] ?? null) : keeper.year,
    accessories: joinDistinct(
      rows.map((r) => r.accessories),
      "; ",
    ),
    packaging: joinDistinct(
      rows.map((r) => r.packaging),
      " / ",
    ),
    condition: joinDistinct(
      rows.map((r) => r.condition),
      " / ",
    ),
    conditionNotes: joinDistinct(
      rows.map((r) => r.conditionNotes),
      "\n",
    ),
    additionalComments: joinDistinct(
      rows.map((r) => r.additionalComments),
      "\n",
    ),
    description: joinDistinct(
      rows.map((r) => r.description),
      "\n",
    ),
    // Prices were split across the individual rows — sum them back into
    // the single combined item's totals.
    joshPrice: sumNullable(rows, (r) => r.joshPrice),
    priceMid: sumNullable(rows, (r) => r.priceMid),
    priceLow: sumNullable(rows, (r) => r.priceLow),
    priceHigh: sumNullable(rows, (r) => r.priceHigh),
    originalPrice: sumNullable(rows, (r) => r.originalPrice),
    listedPrice: sumNullable(rows, (r) => r.listedPrice),
    soldPrice: sumNullable(rows, (r) => r.soldPrice),
    shippingCosts: sumNullable(rows, (r) => r.shippingCosts),
    protection: sumNullable(rows, (r) => r.protection),
    vat: sumNullable(rows, (r) => r.vat),
    priceRationale: keeper.priceRationale,
    priceBasis: keeper.priceBasis,
    // Approval carries over only when every merged item had it — a
    // partly-approved set still needs Josh's review as one item.
    idApproved: rows.every((r) => r.idApproved),
    priceApproved: rows.every((r) => r.priceApproved),
    confidence: worstConfidence,
    seriesUncertain: rows.some((r) => r.seriesUncertain),
    recheckUsed: rows.some((r) => r.recheckUsed),
    recheckReason: joinDistinct(
      rows.map((r) => r.recheckReason),
      "; ",
    ),
    originalIdentification: joinDistinct(
      rows.map((r) => r.originalIdentification),
      "; ",
    ),
    onEbay: rows.some((r) => r.onEbay),
    onVinted: rows.some((r) => r.onVinted),
    sold: rows.every((r) => r.sold),
    soldOn: joinDistinct(
      rows.map((r) => r.soldOn),
      " / ",
    ),
    listedDate: listedDates[0] ?? null,
    listedState,
    draftState: rows.some((r) => r.draftState === "draft_uploaded")
      ? "draft_uploaded"
      : "not_sent",
    draftRequestedAt: null,
    listingId: null,
    dropped: rows.every((r) => r.dropped),
  };
  await db
    .update(schema.items)
    .set(patch)
    .where(eq(schema.items.id, keeper.id));

  // Photos of the merged-away items belong to the combined item now.
  const listingIds = new Set(
    rows.map((r) => r.listingId).filter((id): id is number => id != null),
  );
  for (const row of rest) {
    await db
      .update(schema.photos)
      .set({ itemId: keeper.id })
      .where(eq(schema.photos.itemId, row.id));
    await db.delete(schema.items).where(eq(schema.items.id, row.id));
  }
  // Any combined-listing grouping the merged items belonged to is gone:
  // the merged item IS the listing now. Delete the grouping row once no
  // remaining item references it.
  for (const lid of listingIds) {
    const remaining = await db
      .select({ id: schema.items.id })
      .from(schema.items)
      .where(eq(schema.items.listingId, lid))
      .limit(1);
    if (remaining.length === 0) {
      await db.delete(schema.listings).where(eq(schema.listings.id, lid));
    }
  }

  // Regenerate listing copy from the merged fields for any platform Josh
  // hasn't taken manual control of on the surviving item.
  const mergedRows = await db
    .select()
    .from(schema.items)
    .where(eq(schema.items.id, keeper.id))
    .limit(1);
  const merged = mergedRows[0];
  if (merged && (!merged.ebayCopyManual || !merged.vintedCopyManual)) {
    const copy = generatedCopy(merged);
    const copyPatch: Partial<typeof schema.items.$inferInsert> = {};
    if (!merged.ebayCopyManual) {
      copyPatch.ebayTitle = copy.ebayTitle;
      copyPatch.ebayDescription = copy.ebayDescription;
    }
    if (!merged.vintedCopyManual) {
      copyPatch.vintedTitle = copy.vintedTitle;
      copyPatch.vintedDescription = copy.vintedDescription;
    }
    await db
      .update(schema.items)
      .set(copyPatch)
      .where(eq(schema.items.id, keeper.id));
  }
  await syncDraftQueue(ctx, keeper.id);
  await logItemEvent(
    ctx,
    keeper.id,
    "merged_into",
    `Combined from ${mergedIn.length} items into one: ${mergedIn
      .map((m) => `${m.name} (${m.ref})`)
      .join(", ")} — the separate items no longer exist and can't be split back. Prices that were split across them were summed back together.`,
  );
  return { keeperId: keeper.id, deletedIds: rest.map((r) => r.id) };
}

const okResponse = z.object({ ok: z.literal(true) });

export const Actions = {
  listItems: defineAction({
    description:
      "Lists all bundles, items, listings and photos across the four flipping stages.",
    request: z.object({}),
    response: z.object({
      bundles: z.array(
        z.object({
          id: z.number(),
          ref: z.string().nullable(),
          title: z.string(),
          source: z.string(),
          sourceUrl: z.string().nullable(),
          stage: stageEnum,
          purchasePrice: z.number().nullable(),
          purchaseNote: z.string().nullable(),
          listingType: z.string().nullable(),
          endsAt: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
      items: z.array(itemOutWithDays),
      listings: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          listedPrice: z.number().nullable(),
          listedDate: z.string().nullable(),
          onEbay: z.boolean(),
          onVinted: z.boolean(),
          state: z.enum(["draft", "live", "ended", "sold"]),
          itemIds: z.array(z.number()),
        }),
      ),
      photos: z.array(
        z.object({
          id: z.number(),
          bundleId: z.number().nullable(),
          itemId: z.number().nullable(),
          url: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const bundleRows = await db
        .select()
        .from(schema.bundles)
        .orderBy(asc(schema.bundles.id));
      const itemRows = await db
        .select()
        .from(schema.items)
        .orderBy(asc(schema.items.id));
      const listingRows = await db
        .select()
        .from(schema.listings)
        .orderBy(asc(schema.listings.id));
      const photoRows = await db
        .select()
        .from(schema.photos)
        .orderBy(asc(schema.photos.id));

      const photoUrlsByItem = new Map<number, string[]>();
      const photos = [];
      for (const p of photoRows) {
        const url = await ctx.blobs.getUrl(p.blobKey);
        photos.push({
          id: p.id,
          bundleId: p.bundleId,
          itemId: p.itemId,
          url,
        });
        if (p.itemId != null) {
          const arr = photoUrlsByItem.get(p.itemId) ?? [];
          arr.push(url);
          photoUrlsByItem.set(p.itemId, arr);
        }
      }

      const items = [];
      for (const row of itemRows) {
        items.push(await toItemOut(ctx, row, photoUrlsByItem));
      }

      return {
        bundles: bundleRows.map((b) => ({
          id: b.id,
          ref: b.ref,
          title: b.title,
          source: b.source,
          sourceUrl: b.sourceUrl,
          stage: b.stage,
          purchasePrice: b.purchasePrice,
          purchaseNote: b.purchaseNote,
          listingType: b.listingType,
          endsAt: b.endsAt,
          createdAt: b.createdAt.toISOString(),
        })),
        items,
        listings: listingRows.map((l) => ({
          id: l.id,
          title: l.title,
          listedPrice: l.listedPrice,
          listedDate: l.listedDate,
          onEbay: l.onEbay,
          onVinted: l.onVinted,
          state: l.state,
          itemIds: itemRows
            .filter((i) => i.listingId === l.id)
            .map((i) => i.id),
        })),
        photos,
      };
    },
  }),

  seedBoughtBaseline: defineAction({
    description:
      "Seeds the 7 Dec 2026 Transformers baseline bundle into Bought, expanded to individual items. Runs only when no bundles exist.",
    request: z.object({}),
    response: z.object({ seeded: z.boolean(), itemCount: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.bundles.id })
        .from(schema.bundles)
        .limit(1);
      if (existing.length > 0) {
        return { seeded: false, itemCount: 0 };
      }
      // Guard against the delete-and-reseed loop: deleting a bundle unlinks
      // its items rather than deleting them, so baseline items (recognisable
      // by their recorded original identification) can still be present with
      // no bundle. Never seed a second copy over them.
      const baselineItems = await db
        .select({ id: schema.items.id })
        .from(schema.items)
        .where(isNotNull(schema.items.originalIdentification))
        .limit(1);
      if (baselineItems.length > 0) {
        return { seeded: false, itemCount: 0 };
      }
      const inserted = await db
        .insert(schema.bundles)
        .values({
          title: "Transformers huge lot — Siege / Earthrise / Kingdom",
          source: "eBay",
          sourceUrl: "https://www.ebay.co.uk/itm/307224693832",
          stage: "bought",
          purchasePrice: 493.48,
          purchaseNote:
            "Baseline 7 Dec 2026. A later page read showed £496.20 — check against the order. Muse's suggested total £887.70 from public asking prices (not sold prices); Josh's quick-note total £793.",
          seedKey: "baseline-transformers-2026-12-07",
        })
        .returning({ id: schema.bundles.id });
      const bundle = inserted[0];
      if (!bundle) throw new Error("seed: bundle insert returned no rows");
      await db
        .update(schema.bundles)
        .set({ ref: refForBundle(bundle.id) })
        .where(eq(schema.bundles.id, bundle.id));

      const values: (typeof schema.items.$inferInsert)[] = [];
      const rationale =
        "Baseline 7 Dec 2026: Muse's suggested price from public eBay asking prices. Josh's quick-note price is alongside for comparison.";
      for (const e of SEED_ENTRIES) {
        if (e.splitInto) {
          for (const part of e.splitInto) {
            values.push({
              bundleId: bundle.id,
              item: part.name,
              character: part.name,
              series: e.identification,
              stage: "bought",
              confidence: e.confidence,
              originalIdentification: `${e.name} — ${e.identification}`,
              originalPrice: part.muse,
              priceMid: part.muse,
              priceBasis: "Asking prices (public listings), not sold prices",
              priceRationale: rationale,
              joshPrice: part.josh,
              additionalComments: part.note,
            });
          }
        } else if (e.qty && e.qty > 1) {
          const museParts = splitEven(e.muse, e.qty);
          const joshParts = splitEven(e.josh, e.qty);
          for (let i = 0; i < e.qty; i++) {
            values.push({
              bundleId: bundle.id,
              item: `${e.name} (${i + 1} of ${e.qty})`,
              character: e.name,
              series: e.identification,
              stage: "bought",
              confidence: e.confidence,
              originalIdentification: `${e.name} — ${e.identification} (one of ${e.qty})`,
              originalPrice: museParts[i] ?? null,
              priceMid: museParts[i] ?? null,
              priceBasis: "Asking prices (public listings), not sold prices",
              priceRationale: rationale,
              joshPrice: joshParts[i] ?? null,
              additionalComments: `One of ${e.qty} in the bundle; combined baseline price £${e.muse.toFixed(2)} (Muse) / £${e.josh.toFixed(2)} (Josh) split evenly.`,
            });
          }
        } else {
          values.push({
            bundleId: bundle.id,
            item: e.name,
            character: e.name.replace(/ \d+$/, ""),
            series: e.identification.replace(/ \(probable\)$/, ""),
            stage: "bought",
            confidence: e.confidence,
            seriesUncertain: e.seriesUncertain ?? false,
            originalIdentification: `${e.name} — ${e.identification}`,
            originalPrice: e.muse,
            priceMid: e.muse,
            priceBasis: "Asking prices (public listings), not sold prices",
            priceRationale: rationale,
            joshPrice: e.josh,
            accessories: e.accessories ?? null,
          });
        }
      }
      for (const v of values) {
        const copy = generatedCopy({
          item: v.item ?? "",
          manufacturer: v.manufacturer ?? null,
          brand: v.brand ?? null,
          character: v.character ?? null,
          series: v.series ?? null,
          year: v.year ?? null,
          accessories: v.accessories ?? null,
          packaging: v.packaging ?? null,
          condition: v.condition ?? null,
          conditionNotes: v.conditionNotes ?? null,
          additionalComments: v.additionalComments ?? null,
        });
        v.ebayTitle = copy.ebayTitle;
        v.ebayDescription = copy.ebayDescription;
        v.vintedTitle = copy.vintedTitle;
        v.vintedDescription = copy.vintedDescription;
      }
      await db.insert(schema.items).values(values);
      // Stable IDs for the seeded items, assigned from their row ids.
      const seededItems = await db
        .select({ id: schema.items.id })
        .from(schema.items)
        .where(eq(schema.items.bundleId, bundle.id));
      for (const si of seededItems) {
        await db
          .update(schema.items)
          .set({ ref: refForItem(si.id) })
          .where(eq(schema.items.id, si.id));
      }
      ctx.invalidateQueries();
      return { seeded: true, itemCount: values.length };
    },
  }),

  addBundle: defineAction({
    description: "Adds a bundle/lot at the given stage.",
    request: z.object({
      title: z.string().max(300).default(""),
      source: z.string().max(120).default(""),
      sourceUrl: z.string().max(1000).nullable().default(null),
      stage: stageEnum.default("prospects"),
      purchasePrice: z.number().min(0).max(1000000).nullable().default(null),
      listingType: z.string().max(40).nullable().default(null),
      endsAt: z.string().max(40).nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .insert(schema.bundles)
        .values({
          title: args.title,
          source: args.source,
          sourceUrl: args.sourceUrl,
          stage: args.stage,
          purchasePrice: args.purchasePrice,
          listingType: args.listingType,
          endsAt: args.endsAt,
        })
        .returning({ id: schema.bundles.id });
      const row = rows[0];
      if (!row) throw new Error("addBundle: insert returned no rows");
      // The stable lot ID is derived from the row id and never changes.
      await db
        .update(schema.bundles)
        .set({ ref: refForBundle(row.id) })
        .where(eq(schema.bundles.id, row.id));
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateBundle: defineAction({
    description: "Updates a bundle's stage or details.",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().max(300).optional(),
      source: z.string().max(120).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      stage: stageEnum.optional(),
      purchasePrice: z.number().min(0).max(1000000).nullable().optional(),
      purchaseNote: z.string().max(2000).nullable().optional(),
      listingType: z.string().max(40).nullable().optional(),
      endsAt: z.string().max(40).nullable().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const { id, ...fields } = args;
      const patch: Partial<typeof schema.bundles.$inferInsert> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) {
          (patch as Record<string, unknown>)[k] = v;
        }
      }
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.bundles)
          .set(patch)
          .where(eq(schema.bundles.id, id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteBundle: defineAction({
    description:
      "Deletes a bundle. By default its items and photos are unlinked, not deleted; with deleteItems they are deleted too.",
    request: z.object({
      id: z.number().int().positive(),
      deleteItems: z.boolean().default(false),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      if (args.deleteItems) {
        const itemRows = await db
          .select({ id: schema.items.id })
          .from(schema.items)
          .where(eq(schema.items.bundleId, args.id));
        for (const it of itemRows) {
          const photoRows = await db
            .select()
            .from(schema.photos)
            .where(eq(schema.photos.itemId, it.id));
          for (const p of photoRows) {
            await ctx.blobs.delete(p.blobKey);
          }
          await db
            .delete(schema.photos)
            .where(eq(schema.photos.itemId, it.id));
        }
        await db
          .delete(schema.items)
          .where(eq(schema.items.bundleId, args.id));
      } else {
        await db
          .update(schema.items)
          .set({ bundleId: null })
          .where(eq(schema.items.bundleId, args.id));
      }
      await db
        .update(schema.photos)
        .set({ bundleId: null })
        .where(eq(schema.photos.bundleId, args.id));
      await db.delete(schema.bundles).where(eq(schema.bundles.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  addItem: defineAction({
    description: "Adds one individual item, optionally inside a bundle.",
    request: z.object({
      bundleId: z.number().int().positive().nullable().default(null),
      item: z.string().max(300).default(""),
      stage: stageEnum.default("prospects"),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .insert(schema.items)
        .values({
          bundleId: args.bundleId,
          item: args.item,
          stage: args.stage,
        })
        .returning({ id: schema.items.id });
      const row = rows[0];
      if (!row) throw new Error("addItem: insert returned no rows");
      // The stable item ID is derived from the row id and never changes —
      // it follows the item through every stage, its photos, its Taxes row
      // and both platform listings.
      await db
        .update(schema.items)
        .set({ ref: refForItem(row.id) })
        .where(eq(schema.items.id, row.id));
      await logItemEvent(
        ctx,
        row.id,
        "created",
        `Item added in ${STAGE_LABELS[args.stage] ?? args.stage} as ${refForItem(row.id)}.`,
      );
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateItem: defineAction({
    description:
      "Updates any subset of an item's fields (Taxes Listings fields plus approval, pricing and listing state). No field is mandatory. On a Bought item, price approval approves the listed price (started from Josh's price where present, otherwise the suggested price), and editing the listed price afterwards removes the price approval until it is re-approved.",
    request: z.object({
      id: z.number().int().positive(),
      fields: z.object({
        item: z.string().max(300).optional(),
        manufacturer: z.string().max(200).nullable().optional(),
        brand: z.string().max(200).nullable().optional(),
        character: z.string().max(200).nullable().optional(),
        series: z.string().max(300).nullable().optional(),
        year: z.number().int().min(1900).max(2100).nullable().optional(),
        accessories: z.string().max(2000).nullable().optional(),
        packaging: z.string().max(500).nullable().optional(),
        condition: z.string().max(200).nullable().optional(),
        conditionNotes: z.string().max(4000).nullable().optional(),
        additionalComments: z.string().max(4000).nullable().optional(),
        ebayTitle: z.string().max(500).nullable().optional(),
        ebayDescription: z.string().max(8000).nullable().optional(),
        vintedTitle: z.string().max(500).nullable().optional(),
        vintedDescription: z.string().max(8000).nullable().optional(),
        description: z.string().max(8000).nullable().optional(),
        listedDate: z.string().max(10).nullable().optional(),
        onEbay: z.boolean().optional(),
        onVinted: z.boolean().optional(),
        listedPrice: z.number().min(0).max(1000000).nullable().optional(),
        sold: z.boolean().optional(),
        soldPrice: z.number().min(0).max(1000000).nullable().optional(),
        soldDate: z.string().max(10).nullable().optional(),
        shippingCosts: z.number().min(0).max(100000).nullable().optional(),
        protection: z.number().min(0).max(100000).nullable().optional(),
        vat: z.number().min(0).max(100000).nullable().optional(),
        soldOn: z.string().max(120).nullable().optional(),
        taxesRow: z.number().int().min(1).max(100000).nullable().optional(),
        ebayListingId: z.string().max(64).nullable().optional(),
        vintedListingId: z.string().max(64).nullable().optional(),
        payoutDate: z.string().max(10).nullable().optional(),
        stage: stageEnum.optional(),
        listedState: listedStateEnum.optional(),
        draftState: draftStateEnum.optional(),
        confidence: confidenceEnum.nullable().optional(),
        seriesUncertain: z.boolean().optional(),
        idApproved: z.boolean().optional(),
        priceApproved: z.boolean().optional(),
        priceLow: z.number().min(0).max(1000000).nullable().optional(),
        priceMid: z.number().min(0).max(1000000).nullable().optional(),
        priceHigh: z.number().min(0).max(1000000).nullable().optional(),
        priceRationale: z.string().max(4000).nullable().optional(),
        priceBasis: z.string().max(300).nullable().optional(),
        joshPrice: z.number().min(0).max(1000000).nullable().optional(),
        referenceImageUrl: z.string().max(2000).nullable().optional(),
        ebayCopyManual: z.boolean().optional(),
        vintedCopyManual: z.boolean().optional(),
        dropped: z.boolean().optional(),
        bundleId: z.number().int().positive().nullable().optional(),
      }),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const patch: Partial<typeof schema.items.$inferInsert> = {};
      for (const [k, v] of Object.entries(args.fields)) {
        if (v !== undefined) {
          (patch as Record<string, unknown>)[k] = v;
        }
      }
      // Bought price approval approves the Listed price. The listed price
      // starts from Josh's price where he set one, otherwise Muse's
      // suggested (median) price: approving the price while no listed price
      // is stored yet records that figure as the listed price. Editing the
      // listed price to a different figure afterwards takes the price
      // approval back off until Josh re-approves it.
      const beforeRows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      const before = beforeRows[0];
      if (before && before.stage === "bought") {
        const effectivePrice =
          before.listedPrice ?? before.joshPrice ?? before.priceMid;
        if (
          patch.priceApproved === true &&
          patch.listedPrice === undefined &&
          before.listedPrice == null &&
          effectivePrice != null
        ) {
          patch.listedPrice = effectivePrice;
        }
        if (
          patch.listedPrice !== undefined &&
          patch.priceApproved === undefined &&
          before.priceApproved &&
          patch.listedPrice !== effectivePrice
        ) {
          patch.priceApproved = false;
        }
      }
      // Moving an item to Sold keeps the sold flag in step.
      if (patch.stage === "sold") patch.sold = true;
      // Cancelling a draft-upload request clears its timestamp.
      if (patch.draftState === "not_sent") patch.draftRequestedAt = null;
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.items)
          .set(patch)
          .where(eq(schema.items.id, args.id));
      }
      // Regenerate eBay/Vinted copy from the item's fields for any platform
      // Josh hasn't taken manual control of.
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      const row = rows[0];
      if (row && (!row.ebayCopyManual || !row.vintedCopyManual)) {
        const copy = generatedCopy(row);
        const copyPatch: Partial<typeof schema.items.$inferInsert> = {};
        if (!row.ebayCopyManual) {
          copyPatch.ebayTitle = copy.ebayTitle;
          copyPatch.ebayDescription = copy.ebayDescription;
        }
        if (!row.vintedCopyManual) {
          copyPatch.vintedTitle = copy.vintedTitle;
          copyPatch.vintedDescription = copy.vintedDescription;
        }
        await db
          .update(schema.items)
          .set(copyPatch)
          .where(eq(schema.items.id, args.id));
      }
      // Audit trail: record what this edit changed — approval flips,
      // identification/price corrections, stage moves, recorded sales —
      // against the row as it stood before the edit.
      if (before && row) await logItemChanges(ctx, before, row);
      // Any edit can complete or break the draft-upload gate (approvals,
      // condition, packaging, stage) — keep the queue in step automatically.
      await syncDraftQueue(ctx, args.id);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteItem: defineAction({
    description: "Deletes one item and its photo assignments.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const photoRows = await db
        .select()
        .from(schema.photos)
        .where(eq(schema.photos.itemId, args.id));
      for (const p of photoRows) {
        await ctx.blobs.delete(p.blobKey);
      }
      await db.delete(schema.photos).where(eq(schema.photos.itemId, args.id));
      await db.delete(schema.items).where(eq(schema.items.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  batchApprove: defineAction({
    description:
      "Batch-sets identification and/or price approval for many items at once — approve (true) or unapprove (false).",
    request: z.object({
      itemIds: z.array(z.number().int().positive()).min(1).max(500),
      approveId: z.boolean().default(true),
      approvePrice: z.boolean().default(true),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(inArray(schema.items.id, args.itemIds));
      const statements: BatchItem<"sqlite">[] = rows.map((row) => {
        const set: Partial<typeof schema.items.$inferInsert> = {
          idApproved: args.approveId,
          priceApproved: args.approvePrice,
        };
        // Approving a Bought item's price approves its listed price —
        // record the starting figure (Josh's price where present,
        // otherwise the suggested price) when none is stored yet.
        if (args.approvePrice && row.stage === "bought" && row.listedPrice == null) {
          const start = row.joshPrice ?? row.priceMid;
          if (start != null) set.listedPrice = start;
        }
        return db
          .update(schema.items)
          .set(set)
          .where(eq(schema.items.id, row.id));
      });
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Approving can complete the draft-upload gate; unapproving breaks it.
      // The approval flips themselves go on each item's audit trail.
      const beforeById = new Map(rows.map((r) => [r.id, r]));
      for (const id of args.itemIds) {
        const beforeRow = beforeById.get(id);
        if (beforeRow) {
          const afterRows = await db
            .select()
            .from(schema.items)
            .where(eq(schema.items.id, id))
            .limit(1);
          const afterRow = afterRows[0];
          if (afterRow) await logItemChanges(ctx, beforeRow, afterRow);
        }
        await syncDraftQueue(ctx, id);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  requestRecheck: defineAction({
    description:
      "Records Josh's one recheck request for an item, with his reason. A second request is refused.",
    request: z.object({
      id: z.number().int().positive(),
      reason: z.string().max(1000).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) return { ok: false, error: "Item not found." };
      if (row.recheckUsed) {
        return {
          ok: false,
          error:
            "This item has already had its one recheck — edit the identification or price directly instead.",
        };
      }
      await db
        .update(schema.items)
        .set({
          recheckUsed: true,
          recheckReason: args.reason,
          idApproved: false,
          priceApproved: false,
        })
        .where(eq(schema.items.id, args.id));
      await logItemEvent(
        ctx,
        args.id,
        "recheck_requested",
        args.reason.trim() !== ""
          ? `Recheck requested: "${args.reason.trim()}" — identification and price approvals were reset for the recheck.`
          : "Recheck requested — identification and price approvals were reset for the recheck.",
      );
      // A recheck unapproves both — a queued item comes back out of the queue.
      await syncDraftQueue(ctx, args.id);
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  queueDraftUpload: defineAction({
    description:
      "Re-checks one Bought item against the draft-upload gate and queues it if the gate is complete. Queueing is normally automatic — items queue themselves the moment the identification and price are both approved, at least one photo is uploaded, and the condition and packaging are filled in — so this exists only as a manual re-check. Muse then fills in the Taxes spreadsheet row, pulls the generated descriptions back in and creates the eBay/Vinted drafts outside the app.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) return { ok: false, error: "Item not found." };
      if (row.stage !== "bought") {
        return {
          ok: false,
          error: "Only items in Bought can be sent for draft upload.",
        };
      }
      if (row.draftState === "queued") {
        return {
          ok: false,
          error: "This item is already queued for Muse draft upload.",
        };
      }
      if (row.draftState === "draft_uploaded") {
        return {
          ok: false,
          error: "Muse has already created the drafts for this item.",
        };
      }
      if (!row.idApproved || !row.priceApproved) {
        return {
          ok: false,
          error:
            "Approve the identification and the price first — then this can go to Muse for draft upload.",
        };
      }
      const missingYours: string[] = [];
      if (!row.condition || row.condition.trim() === "") {
        missingYours.push("the condition");
      }
      if (!row.packaging || row.packaging.trim() === "") {
        missingYours.push("the packaging");
      }
      if (missingYours.length > 0) {
        return {
          ok: false,
          error: `Fill in ${missingYours.join(" and ")} first — those are yours to set, and the drafts need them.`,
        };
      }
      const itemPhotos = await db
        .select({ id: schema.photos.id })
        .from(schema.photos)
        .where(eq(schema.photos.itemId, args.id))
        .limit(1);
      if (itemPhotos.length === 0) {
        return {
          ok: false,
          error:
            "Upload at least one photo of this item first — the drafts need your photos.",
        };
      }
      await db
        .update(schema.items)
        .set({ draftState: "queued", draftRequestedAt: new Date() })
        .where(eq(schema.items.id, args.id));
      await logItemEvent(
        ctx,
        args.id,
        "draft_queued",
        "Queued for Muse draft upload — the gate was re-checked by hand and is complete.",
      );
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  markDraftUploaded: defineAction({
    description:
      "Records that Muse has created the eBay/Vinted drafts for a queued item (after filling the Taxes spreadsheet and pulling the generated descriptions back in). Moves the item's draft state to draft_uploaded and its listed state to draft.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      const row = rows[0];
      if (row && row.listedState === "unlisted") {
        await db
          .update(schema.items)
          .set({ draftState: "draft_uploaded", listedState: "draft" })
          .where(eq(schema.items.id, args.id));
      } else {
        await db
          .update(schema.items)
          .set({ draftState: "draft_uploaded" })
          .where(eq(schema.items.id, args.id));
      }
      if (row && row.draftState !== "draft_uploaded") {
        await logItemEvent(
          ctx,
          args.id,
          "draft_uploaded",
          "Muse created the eBay/Vinted drafts for this item (Taxes row filled in and generated descriptions pulled back).",
        );
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  backfillDraftState: defineAction({
    description:
      "One-off repair: items whose listed state is already 'draft' from the old manual flow (Josh prepared the drafts himself) are marked draft_uploaded in the new queue, so they don't show as never sent. Items never marked draft are untouched. Safe to run again.",
    request: z.object({}),
    response: z.object({ updated: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.listedState, "draft"));
      let updated = 0;
      for (const row of rows) {
        if (row.draftState !== "not_sent") continue;
        await db
          .update(schema.items)
          .set({ draftState: "draft_uploaded" })
          .where(eq(schema.items.id, row.id));
        updated += 1;
      }
      ctx.invalidateQueries();
      return { updated };
    },
  }),

  syncAllDraftQueues: defineAction({
    description:
      "Runs the automatic draft-upload queue check over every item: Bought items whose gate is complete (identification and price approved, at least one photo, condition and packaging filled in) are queued for Muse draft upload, and queued items whose gate is no longer complete are unqueued. Items already draft_uploaded are untouched. Safe to run again.",
    request: z.object({}),
    response: z.object({ checked: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select({ id: schema.items.id }).from(schema.items);
      for (const row of rows) await syncDraftQueue(ctx, row.id);
      ctx.invalidateQueries();
      return { checked: rows.length };
    },
  }),

  createListing: defineAction({
    description:
      "Combines two or more items into one sale listing (e.g. a two-pack). Items stay individually tracked.",
    request: z.object({
      itemIds: z.array(z.number().int().positive()).min(2).max(100),
      title: z.string().max(300).default(""),
      listedPrice: z.number().min(0).max(1000000).nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // A combined listing must stay within one bundle: check every item
      // belongs to the same bundle (or all are ungrouped) before combining.
      const itemRows = await db.select().from(schema.items);
      const chosen = itemRows.filter((i) => args.itemIds.includes(i.id));
      const bundleIds = new Set(chosen.map((i) => i.bundleId ?? 0));
      if (chosen.length !== args.itemIds.length || bundleIds.size > 1) {
        throw new Error(
          "Combined listings have to stay within one bundle — select items from a single bundle.",
        );
      }
      const rows = await db
        .insert(schema.listings)
        .values({ title: args.title, listedPrice: args.listedPrice })
        .returning({ id: schema.listings.id });
      const listing = rows[0];
      if (!listing) throw new Error("createListing: insert returned no rows");
      const statements: BatchItem<"sqlite">[] = args.itemIds.map((id) =>
        db
          .update(schema.items)
          .set({ listingId: listing.id })
          .where(eq(schema.items.id, id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { id: listing.id };
    },
  }),

  updateListing: defineAction({
    description: "Updates a combined listing's price, platforms or state.",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().max(300).optional(),
      listedPrice: z.number().min(0).max(1000000).nullable().optional(),
      listedDate: z.string().max(10).nullable().optional(),
      onEbay: z.boolean().optional(),
      onVinted: z.boolean().optional(),
      state: z.enum(["draft", "live", "ended", "sold"]).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const { id, ...fields } = args;
      const patch: Partial<typeof schema.listings.$inferInsert> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) {
          (patch as Record<string, unknown>)[k] = v;
        }
      }
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.listings)
          .set(patch)
          .where(eq(schema.listings.id, id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  dissolveListing: defineAction({
    description:
      "Splits a combined listing back into individually-listed items.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.items)
        .set({ listingId: null })
        .where(eq(schema.items.listingId, args.id));
      await db
        .delete(schema.listings)
        .where(eq(schema.listings.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  uploadPhoto: defineAction({
    description:
      "Uploads a photo (base64) against a bundle, or directly against one item when itemId is given.",
    request: z.object({
      bundleId: z.number().int().positive().nullable().default(null),
      itemId: z.number().int().positive().nullable().default(null),
      dataBase64: z.string().min(1),
      mimeType: z.string().max(100).default("image/jpeg"),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const key = `photos/${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const bytes = Buffer.from(args.dataBase64, "base64");
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      const rows = await db
        .insert(schema.photos)
        .values({
          bundleId: args.bundleId,
          itemId: args.itemId,
          blobKey: key,
          contentType: args.mimeType,
        })
        .returning({ id: schema.photos.id });
      const row = rows[0];
      if (!row) throw new Error("uploadPhoto: insert returned no rows");
      // A first photo can complete the draft-upload gate.
      if (args.itemId != null) await syncDraftQueue(ctx, args.itemId);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  assignPhoto: defineAction({
    description: "Assigns an uploaded photo to an item, or unassigns it.",
    request: z.object({
      photoId: z.number().int().positive(),
      itemId: z.number().int().positive().nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.photos)
        .where(eq(schema.photos.id, args.photoId))
        .limit(1);
      const previousItemId = existing[0]?.itemId ?? null;
      await db
        .update(schema.photos)
        .set({ itemId: args.itemId })
        .where(eq(schema.photos.id, args.photoId));
      // Moving a photo can complete one item's gate and break another's.
      if (previousItemId != null) await syncDraftQueue(ctx, previousItemId);
      if (args.itemId != null && args.itemId !== previousItemId) {
        await syncDraftQueue(ctx, args.itemId);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deletePhoto: defineAction({
    description: "Deletes an uploaded photo and its blob.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.photos)
        .where(eq(schema.photos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (row) await ctx.blobs.delete(row.blobKey);
      await db.delete(schema.photos).where(eq(schema.photos.id, args.id));
      // Deleting an item's last photo breaks the draft-upload gate.
      if (row?.itemId != null) await syncDraftQueue(ctx, row.itemId);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  setReferenceImage: defineAction({
    description:
      "Sets an item's reference image from an uploaded photo (base64). The reference shows what Muse thinks the figure is — it is not a photo of Josh's item.",
    request: z.object({
      itemId: z.number().int().positive(),
      dataBase64: z.string().min(1),
      mimeType: z.string().max(100).default("image/jpeg"),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const key = `refs/${args.itemId}-${Date.now()}`;
      const bytes = Buffer.from(args.dataBase64, "base64");
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      await db
        .update(schema.items)
        .set({ referenceBlobKey: key, referenceImageUrl: null })
        .where(eq(schema.items.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  clearBaselineComments: defineAction({
    description:
      "One-off repair: clears Muse's own baseline working notes out of Additional Comments on the seeded Transformers items (split-price and pair-pricing notes Muse wrote at seed time). Additional Comments is Josh's field for his own notes (e.g. 'missing an item'); only comments matching the exact seed-generated patterns are cleared — anything Josh typed is left untouched. Regenerates listing copy afterwards so the cleared text also leaves the generated descriptions. Safe to run again.",
    request: z.object({}),
    response: z.object({ cleared: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // The exact shapes of comment the seed itself wrote. Anything else —
      // including anything Josh has typed or edited — is preserved.
      const isSeedComment = (c: string): boolean =>
        c.includes("split evenly") ||
        c.startsWith("Split from the combined Blaster + Eject baseline price") ||
        c.startsWith("Josh priced the pair with");
      const baseline = await db
        .select()
        .from(schema.items)
        .where(isNotNull(schema.items.originalIdentification));
      let cleared = 0;
      for (const row of baseline) {
        const comment = row.additionalComments;
        if (!comment || !isSeedComment(comment.trim())) continue;
        await db
          .update(schema.items)
          .set({ additionalComments: null })
          .where(eq(schema.items.id, row.id));
        cleared += 1;
        // The generated descriptions embed Additional Comments, so refresh
        // the copy for any platform Josh hasn't taken manual control of.
        if (!row.ebayCopyManual || !row.vintedCopyManual) {
          const copy = generatedCopy({ ...row, additionalComments: null });
          const patch: Partial<typeof schema.items.$inferInsert> = {};
          if (!row.ebayCopyManual) {
            patch.ebayTitle = copy.ebayTitle;
            patch.ebayDescription = copy.ebayDescription;
          }
          if (!row.vintedCopyManual) {
            patch.vintedTitle = copy.vintedTitle;
            patch.vintedDescription = copy.vintedDescription;
          }
          await db
            .update(schema.items)
            .set(patch)
            .where(eq(schema.items.id, row.id));
        }
      }
      ctx.invalidateQueries();
      return { cleared };
    },
  }),

  mergeItems: defineAction({
    description:
      "Combines two or more items into ONE single item: the selected rows merge into one item record (character + series name, split prices summed back together, photos moved over, approval kept only when every item had it, bundle preserved) and the merged-away rows are deleted. This replaces the old grouping behaviour — there is no separate listing and no split-back afterwards.",
    request: z.object({
      itemIds: z.array(z.number().int().positive()).min(2).max(100),
      title: z.string().max(300).default(""),
    }),
    response: z.object({ id: z.number(), deletedIds: z.array(z.number()) }),
    async handler(ctx, args) {
      const result = await mergeItemRows(ctx, args.itemIds, args.title);
      ctx.invalidateQueries();
      return { id: result.keeperId, deletedIds: result.deletedIds };
    },
  }),

  condenseCombinedListing: defineAction({
    description:
      "One-off condense: merges every item grouped under the given combined listing into ONE single item (split prices summed back together, photos moved over) and deletes the listing grouping. Used to turn the Reflector listing (id 2, items 67/68/69) into one Reflector Siege Deluxe item at £80 Josh / £74.99 Muse. Safe to run again — once the listing is gone or has fewer than two items it does nothing.",
    request: z.object({ listingId: z.number().int().positive() }),
    response: z.object({
      merged: z.boolean(),
      itemId: z.number().nullable(),
      deletedIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.listingId, args.listingId));
      if (rows.length < 2) {
        // Already condensed (or never grouped): make sure no empty
        // grouping row is left behind.
        if (rows.length <= 1) {
          const listingRows = await db
            .select({ id: schema.listings.id })
            .from(schema.listings)
            .where(eq(schema.listings.id, args.listingId));
          if (listingRows.length > 0 && rows.length === 0) {
            await db
              .delete(schema.listings)
              .where(eq(schema.listings.id, args.listingId));
          }
        }
        ctx.invalidateQueries();
        return {
          merged: false,
          itemId: rows[0]?.id ?? null,
          deletedIds: [] as number[],
        };
      }
      const result = await mergeItemRows(
        ctx,
        rows.map((r) => r.id),
        "",
      );
      ctx.invalidateQueries();
      return {
        merged: true,
        itemId: result.keeperId,
        deletedIds: result.deletedIds,
      };
    },
  }),

  getItemHistory: defineAction({
    description:
      "Returns one item's audit trail — approvals, unapprovals, identification and price corrections, rechecks, stage moves, draft-queue transitions, draft uploads, sales and merges — newest first.",
    request: z.object({ itemId: z.number().int().positive() }),
    response: z.object({
      events: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          detail: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.itemEvents)
        .where(eq(schema.itemEvents.itemId, args.itemId))
        .orderBy(desc(schema.itemEvents.id));
      return {
        events: rows.map((e) => ({
          id: e.id,
          kind: e.kind,
          detail: e.detail,
          createdAt: e.createdAt.toISOString(),
        })),
      };
    },
  }),

  backfillHardening: defineAction({
    description:
      "One-off data-hardening backfill: assigns the stable FLIP-/LOT- IDs to any item or bundle that doesn't have one yet, and opens every item's audit trail with a single entry recording the state the item was in when the trail was added (stage, approvals, Muse's original identification and price, draft state) — earlier history isn't invented, the trail is live from that entry on. No existing field on any item or bundle is changed. Safe to run again.",
    request: z.object({}),
    response: z.object({
      itemRefsAssigned: z.number(),
      bundleRefsAssigned: z.number(),
      stateRecorded: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      let itemRefsAssigned = 0;
      let bundleRefsAssigned = 0;
      let stateRecorded = 0;

      const bundleRows = await db.select().from(schema.bundles);
      for (const b of bundleRows) {
        if (b.ref != null) continue;
        await db
          .update(schema.bundles)
          .set({ ref: refForBundle(b.id) })
          .where(eq(schema.bundles.id, b.id));
        bundleRefsAssigned += 1;
      }

      const itemRows = await db.select().from(schema.items);
      for (const row of itemRows) {
        if (row.ref == null) {
          await db
            .update(schema.items)
            .set({ ref: refForItem(row.id) })
            .where(eq(schema.items.id, row.id));
          itemRefsAssigned += 1;
        }
        const existing = await db
          .select({ id: schema.itemEvents.id })
          .from(schema.itemEvents)
          .where(eq(schema.itemEvents.itemId, row.id))
          .limit(1);
        if (existing.length > 0) continue;
        const parts: string[] = [
          `State recorded when the audit trail was added: in ${STAGE_LABELS[row.stage] ?? row.stage}`,
          `identification ${row.idApproved ? "approved" : "not approved"}`,
          `price ${row.priceApproved ? "approved" : "not approved"}`,
        ];
        if (row.originalIdentification) {
          parts.push(
            `Muse's original identification "${row.originalIdentification}"`,
          );
        }
        if (row.originalPrice != null) {
          parts.push(
            `original suggested price ${gbpText(row.originalPrice)}`,
          );
        }
        if (row.draftState === "queued") {
          parts.push("queued for Muse draft upload");
        } else if (row.draftState === "draft_uploaded") {
          parts.push("drafts already uploaded");
        }
        if (row.sold) parts.push("recorded as sold");
        await logItemEvent(
          ctx,
          row.id,
          "state_recorded",
          `${parts.join("; ")}.`,
        );
        stateRecorded += 1;
      }
      ctx.invalidateQueries();
      return { itemRefsAssigned, bundleRefsAssigned, stateRecorded };
    },
  }),

  cleanupBaselineDuplicates: defineAction({
    description:
      "One-off repair: deletes unlinked duplicate baseline items left behind when the seed bundle was deleted and reseeded (the seed unlinks items instead of deleting them, so each reseed added another 33). Keeps only baseline items still linked to the seed bundle, and backfills generated eBay/Vinted copy on the items that remain. Safe to run again — it does nothing once cleaned.",
    request: z.object({}),
    response: z.object({
      deletedDuplicates: z.number(),
      keptBaseline: z.number(),
      copyBackfilled: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const seedBundles = await db
        .select({ id: schema.bundles.id })
        .from(schema.bundles)
        .where(eq(schema.bundles.seedKey, "baseline-transformers-2026-12-07"));
      const seedBundleIds = new Set(seedBundles.map((b) => b.id));
      const baseline = await db
        .select()
        .from(schema.items)
        .where(isNotNull(schema.items.originalIdentification));
      const duplicates = baseline.filter(
        (i) => i.bundleId == null || !seedBundleIds.has(i.bundleId),
      );
      let deleted = 0;
      for (const dup of duplicates) {
        const photoRows = await db
          .select()
          .from(schema.photos)
          .where(eq(schema.photos.itemId, dup.id));
        for (const p of photoRows) {
          await ctx.blobs.delete(p.blobKey);
        }
        await db
          .delete(schema.photos)
          .where(eq(schema.photos.itemId, dup.id));
        await db.delete(schema.items).where(eq(schema.items.id, dup.id));
        deleted += 1;
      }
      // Backfill generated listing copy on everything left that Josh hasn't
      // taken manual control of and that has no copy yet.
      const remaining = await db.select().from(schema.items);
      let backfilled = 0;
      for (const row of remaining) {
        const needsEbay =
          !row.ebayCopyManual &&
          (row.ebayTitle == null || row.ebayDescription == null);
        const needsVinted =
          !row.vintedCopyManual &&
          (row.vintedTitle == null || row.vintedDescription == null);
        if (!needsEbay && !needsVinted) continue;
        const copy = generatedCopy(row);
        const patch: Partial<typeof schema.items.$inferInsert> = {};
        if (needsEbay) {
          patch.ebayTitle = row.ebayTitle ?? copy.ebayTitle;
          patch.ebayDescription = row.ebayDescription ?? copy.ebayDescription;
        }
        if (needsVinted) {
          patch.vintedTitle = row.vintedTitle ?? copy.vintedTitle;
          patch.vintedDescription =
            row.vintedDescription ?? copy.vintedDescription;
        }
        await db
          .update(schema.items)
          .set(patch)
          .where(eq(schema.items.id, row.id));
        backfilled += 1;
      }
      ctx.invalidateQueries();
      return {
        deletedDuplicates: deleted,
        keptBaseline: baseline.length - deleted,
        copyBackfilled: backfilled,
      };
    },
  }),
} satisfies ActionsModule;
