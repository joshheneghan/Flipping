// Actions for the flipping management app.
//
// Data model: bundles (a lot at one stage) -> items (every individual
// figure, Taxes Listings fields) -> listings (a sale grouping of items).
// Photos are blobs assigned to a bundle (unassigned) or an item.
// No field on an item is mandatory: partial records save and progress.

import {
  defineAction,
  finishBackgroundRefresh,
  refreshData,
  refreshStatus,
  refreshStatusSchema,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { Privileged } from "@space/privileged";
import { asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const stageEnum = z.enum(["prospects", "potential", "bought", "uploaded", "sold"]);
const confidenceEnum = z.enum(["high", "medium", "low", "uncertain"]);
const listedStateEnum = z.enum(["unlisted", "draft", "live", "ended"]);
const draftStateEnum = z.enum(["not_sent", "queued", "draft_uploaded"]);

// Josh's Taxes workbook (Google Sheets), found by name in his Drive and
// verified by reading it: the "Taxes" spreadsheet whose Listings tab holds
// the Vault 27 flipping records. The sync task reads this exact workbook
// rather than hunting for it by name each time.
const TAXES_SPREADSHEET_ID = "1LA5cPW1NrcsvHfMA0D-ePfUJsGlP038Fax55LAx5as8";

// The Listings tab's columns, in sheet order (A..AF). The sync task hands
// the app the raw values grid from the Sheets read (as a file, so no cell
// is ever retyped by hand) and the server maps each row positionally onto
// these fields.
const taxesSheetColumns = [
  "item",
  "manufacturer",
  "brand",
  "character",
  "series",
  "year",
  "accessories",
  "packaging",
  "condition",
  "conditionNotes",
  "additionalComments",
  "ebayTitle",
  "ebayDescription",
  "vintedTitle",
  "vintedDescription",
  "description",
  "listedDate",
  "daysSinceListing",
  "onEbay",
  "onVinted",
  "listedPrice",
  "sold",
  "soldPrice",
  "soldDate",
  "shippingCosts",
  "protection",
  "vat",
  "total",
  "soldOn",
  "moneyReceivedDate",
  "bundleName",
  "invoice",
] as const;

type TaxesSheetColumn = (typeof taxesSheetColumns)[number];
type TaxesSheetRowIn = { row: number } & Partial<
  Record<TaxesSheetColumn, string | null>
>;

// Two kinds of Listings line are NOT items and are never pulled out of
// the sheet (Josh, 9 Dec 2026): the "Total" summary line at the bottom
// (its Item cell reads "Total" and its price cells hold the column
// sums), and unnamed rows — rows with no Item name on them (blank or
// half-filled lines). Every path that brings sheet rows into the app —
// the mirror, the matching, the imports — drops both, and
// removeSpreadsheetNonItemRows cleans up the ones an earlier sync had
// already brought in.
function isSpreadsheetNonItem(item: string | null | undefined): boolean {
  const t = (item ?? "").trim().toLowerCase();
  return t === "" || t === "total";
}

// Parses the JSON a Sheets values read returns — either the CLI's output
// object ({ values: [[...], ...] }) or a bare array of row arrays — into
// mirror rows. Row 1 is the header; blank rows are skipped but keep the
// row numbers of the rows around them.
function parseTaxesSheetValues(text: string): TaxesSheetRowIn[] {
  const parsed: unknown = JSON.parse(text);
  const values: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed as { values?: unknown } | null)?.values;
  if (!Array.isArray(values)) return [];
  const out: TaxesSheetRowIn[] = [];
  values.forEach((rawRow, idx) => {
    if (!Array.isArray(rawRow)) return;
    const cells = rawRow.map((c) => (c == null ? "" : String(c)));
    if (idx === 0 && (cells[0] ?? "").trim().toLowerCase() === "item") {
      return; // the header row
    }
    if (cells.every((c) => c.trim() === "")) return; // a blank sheet row
    // The sheet's Total line and unnamed rows are not items — never
    // pull them out (Josh, 9 Dec 2026).
    if (isSpreadsheetNonItem(cells[0])) return;
    const row: TaxesSheetRowIn = { row: idx + 1 };
    taxesSheetColumns.forEach((col, i) => {
      const v = cells[i];
      row[col] = v != null && v !== "" ? v : null;
    });
    out.push(row);
  });
  return out;
}

// The rows a sync report actually delivers: the raw sheet file when one
// was passed (parsed here), otherwise the rows listed in the report
// itself. A report whose checker claims to have seen rows but delivers
// none yields an empty list here, which the refresh records as a failed
// sync rather than a successful one that pulled nothing.
function taxesSyncRows(data: {
  rows: TaxesSheetRowIn[];
  sheetValuesBase64?: string | null;
}): TaxesSheetRowIn[] {
  if (data.sheetValuesBase64) {
    try {
      const text = Buffer.from(data.sheetValuesBase64, "base64").toString(
        "utf8",
      );
      return parseTaxesSheetValues(text);
    } catch {
      return [];
    }
  }
  return data.rows;
}

// Removes the spreadsheet's non-item lines from the app: the mirror
// rows for the Total line and for unnamed rows, plus any app item that
// was imported from one of those lines (recognised by its own blank /
// "Total" name together with its recorded Taxes row pointing at such a
// line, or — for a Total line whose mirror row has already gone — the
// imported shape of no character/series/manufacturer/brand at all).
// A real item Josh named himself is never touched: an item is only
// removed when it carries a Taxes row link AND its name is blank or
// "Total". Runs inside every sync save so the app self-heals, and as
// the removeSpreadsheetNonItemRows action for a one-off clean-up.
async function removeSpreadsheetNonItemRows(
  ctx: Ctx,
): Promise<{ removedItems: number; removedMirrorRows: number }> {
  const db = ctx.db<typeof schema>();
  const mirror = await db.select().from(schema.taxesSheetRows);
  const badMirror = mirror.filter((r) => isSpreadsheetNonItem(r.item));
  const badRowNumbers = new Set(badMirror.map((r) => r.row));
  const allItems = await db.select().from(schema.items);
  const badItems = allItems.filter(
    (it) =>
      isSpreadsheetNonItem(it.item) &&
      it.taxesRow != null &&
      (badRowNumbers.has(it.taxesRow) ||
        (it.character == null &&
          it.series == null &&
          it.manufacturer == null &&
          it.brand == null)),
  );
  for (const it of badItems) {
    const photoRows = await db
      .select()
      .from(schema.photos)
      .where(eq(schema.photos.itemId, it.id));
    for (const p of photoRows) await ctx.blobs.delete(p.blobKey);
    await db.delete(schema.photos).where(eq(schema.photos.itemId, it.id));
    await db
      .delete(schema.itemEvents)
      .where(eq(schema.itemEvents.itemId, it.id));
    await db.delete(schema.items).where(eq(schema.items.id, it.id));
  }
  for (const r of badMirror) {
    await db
      .delete(schema.taxesSheetRows)
      .where(eq(schema.taxesSheetRows.id, r.id));
  }
  if (badItems.length > 0 || badMirror.length > 0) ctx.invalidateQueries();
  return { removedItems: badItems.length, removedMirrorRows: badMirror.length };
}

// Saves one sync's result: clears false matches an earlier, looser sync
// recorded (only when the sheet row itself contradicts the link),
// restores links for items that were imported from a sheet row,
// records each matched item's Taxes row, replaces the mirror
// of the spreadsheet with the rows this sync delivered, and brings each
// linked item's listing and sale details — and the sheet-generated
// eBay/Vinted titles and descriptions — up to date with its sheet row
// (Josh, 9 Dec 2026: he records sales on the sheet and expects the app
// item to show them, and the sheet's generated copy is pulled back in).
// Shared by syncTaxesSheet (which reads the sheet
// directly) and applyTaxesSync (the background-task report path, kept
// for compatibility).
async function saveTaxesSyncResult(
  ctx: Ctx,
  deliveredRows: TaxesSheetRowIn[],
  matches: { itemRef: string; taxesRow: number }[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  // The Total line and unnamed rows are not items: drop any a report
  // still delivers, and remove the ones an earlier sync brought in.
  deliveredRows = deliveredRows.filter((r) => !isSpreadsheetNonItem(r.item));
  await removeSpreadsheetNonItemRows(ctx);
  const claimedRows = new Set<number>();
  const refByRow = new Map<number, string>();
  for (const m of matches) {
    if (claimedRows.has(m.taxesRow)) continue;
    const found = await db
      .select()
      .from(schema.items)
      .where(eq(schema.items.ref, m.itemRef))
      .limit(1);
    const item = found[0];
    if (!item) continue;
    // An item that has never been listed and never sold cannot be on the
    // Listings tab — refuse the match rather than record another false
    // row against an older listing.
    if (item.listedDate == null && !item.sold) continue;
    claimedRows.add(m.taxesRow);
    refByRow.set(m.taxesRow, m.itemRef);
    const changed = item.taxesRow !== m.taxesRow;
    await db
      .update(schema.items)
      .set({ taxesRow: m.taxesRow, taxesSyncedAt: now })
      .where(eq(schema.items.id, item.id));
    if (changed) {
      await logItemEvent(
        ctx,
        item.id,
        "taxes_synced",
        item.taxesRow == null
          ? `Found on the Taxes spreadsheet by the sheet sync: Listings row ${m.taxesRow}.`
          : `Taxes spreadsheet row corrected from ${item.taxesRow} to ${m.taxesRow} by the sheet sync.`,
      );
    }
  }
  // Bring each linked item's listing and sale details up to date with
  // its spreadsheet row (Josh, 9 Dec 2026). He records sales on the
  // sheet — Sold?, sold price, sold date, Sold On, shipping, protection,
  // VAT — and expects the app item to show them; until now the sync
  // only replaced the mirror, so an item imported while it was merely
  // listed kept saying "not sold, no price, no date" in the app even
  // after its sheet row was marked sold (his six Goku figures, rows
  // 38–43). Only items already linked to a delivered row are updated:
  // rows recorded by the matcher above, by an import from the sheet, by
  // a write to the sheet, or typed in by Josh himself. Only values the
  // sheet actually holds are applied — a blank sheet cell never clears
  // a value in the app, and a row that doesn't show a sale never
  // un-marks one — and the item's identity fields (name, manufacturer,
  // character, series, condition…) stay app-owned and untouched.
  const deliveredByRow = new Map<number, TaxesSheetRowIn>();
  for (const r of deliveredRows) {
    if (!deliveredByRow.has(r.row)) deliveredByRow.set(r.row, r);
  }
  // The mirror as it stood before this update. A linked item whose
  // titles/descriptions still read exactly what the sheet last showed
  // (or are blank) hasn't been reworded by Josh since, so the sheet's
  // freshly generated wording can be pulled back in over it (below);
  // wording he has typed himself in the meantime is left alone.
  const oldMirrorRows = await db.select().from(schema.taxesSheetRows);
  const oldMirrorByRow = new Map(
    oldMirrorRows.map((r) => [r.row, r] as const),
  );
  const sheetText = (v: string | null | undefined): string | null => {
    const t = (v ?? "").trim();
    return t === "" ? null : t;
  };
  const sheetPrice = (v: string | null | undefined): number | null => {
    const t = (v ?? "").trim();
    if (t === "" || t === "—" || t === "-") return null;
    return parseSheetPrice(v);
  };
  const linkedItems = await db
    .select()
    .from(schema.items)
    .where(isNotNull(schema.items.taxesRow));
  for (const item of linkedItems) {
    if (item.dropped || item.taxesRow == null) continue;
    const row = deliveredByRow.get(item.taxesRow);
    if (!row) continue;
    // The row must actually be this item: the wording has to correspond
    // the way the matcher checks it (Item name, or Character + Series).
    // A recorded row whose wording doesn't correspond at all is a stale
    // link, not a source of truth — its values are never applied.
    if (!itemRowNamesCorrespond(item, row)) continue;
    // A linked row keeps its link in the mirror even when this sync's
    // matcher didn't re-match it (Josh may have changed the row's
    // listed price or date on the sheet since it was matched).
    if (item.ref != null && !refByRow.has(item.taxesRow)) {
      refByRow.set(item.taxesRow, item.ref);
    }
    const patch: Partial<ItemRow> = {};
    const notes: string[] = [];
    const sheetListedDate = parseSheetDate(row.listedDate);
    if (sheetListedDate != null && sheetListedDate !== item.listedDate) {
      patch.listedDate = sheetListedDate;
      notes.push(`listed date ${sheetListedDate}`);
    }
    const sheetListedPrice = sheetPrice(row.listedPrice);
    if (sheetListedPrice != null && sheetListedPrice !== item.listedPrice) {
      patch.listedPrice = sheetListedPrice;
      notes.push(`listed price ${gbpText(sheetListedPrice)}`);
    }
    const sheetOnEbay = sheetBool(row.onEbay);
    if (sheetOnEbay != null && sheetOnEbay !== item.onEbay) {
      patch.onEbay = sheetOnEbay;
    }
    const sheetOnVinted = sheetBool(row.onVinted);
    if (sheetOnVinted != null && sheetOnVinted !== item.onVinted) {
      patch.onVinted = sheetOnVinted;
    }
    let saleChanged = false;
    if (sheetBool(row.sold) === true && !item.sold) {
      patch.sold = true;
      saleChanged = true;
      if (item.listedState !== "ended") patch.listedState = "ended";
      notes.push("marked sold");
    }
    const sheetSoldPrice = sheetPrice(row.soldPrice);
    if (sheetSoldPrice != null && sheetSoldPrice !== item.soldPrice) {
      patch.soldPrice = sheetSoldPrice;
      saleChanged = true;
      notes.push(`sold price ${gbpText(sheetSoldPrice)}`);
    }
    const sheetSoldDate = parseSheetDate(row.soldDate);
    if (sheetSoldDate != null && sheetSoldDate !== item.soldDate) {
      patch.soldDate = sheetSoldDate;
      saleChanged = true;
      notes.push(`sold date ${sheetSoldDate}`);
    }
    const sheetSoldOn = sheetText(row.soldOn);
    if (sheetSoldOn != null && sheetSoldOn !== item.soldOn) {
      patch.soldOn = sheetSoldOn;
      saleChanged = true;
      notes.push(`sold on ${sheetSoldOn}`);
    }
    const sheetShipping = sheetPrice(row.shippingCosts);
    if (sheetShipping != null && sheetShipping !== item.shippingCosts) {
      patch.shippingCosts = sheetShipping;
      saleChanged = true;
      notes.push(`shipping ${gbpText(sheetShipping)}`);
    }
    const sheetProtection = sheetPrice(row.protection);
    if (sheetProtection != null && sheetProtection !== item.protection) {
      patch.protection = sheetProtection;
      saleChanged = true;
      notes.push(`protection ${gbpText(sheetProtection)}`);
    }
    const sheetVat = sheetPrice(row.vat);
    if (sheetVat != null && sheetVat !== item.vat) {
      patch.vat = sheetVat;
      saleChanged = true;
      notes.push(`VAT ${gbpText(sheetVat)}`);
    }
    // AD–AF (10 Dec 2026): money received date, bundle name, invoice.
    // A blank sheet cell never clears an app value, as everywhere here.
    const sheetMoneyReceived = parseSheetDate(row.moneyReceivedDate);
    if (sheetMoneyReceived != null && sheetMoneyReceived !== item.payoutDate) {
      patch.payoutDate = sheetMoneyReceived;
      saleChanged = true;
      notes.push(`money received ${sheetMoneyReceived}`);
    }
    // The bundle name is stored on the item only when it has no bundle
    // of its own — for a bundled item the bundle's title is the name.
    const sheetBundleName = sheetText(row.bundleName);
    if (
      sheetBundleName != null &&
      item.bundleId == null &&
      sheetBundleName !== item.bundleName
    ) {
      patch.bundleName = sheetBundleName;
      notes.push(`bundle name ${sheetBundleName}`);
    }
    const sheetInvoice = sheetText(row.invoice);
    if (sheetInvoice != null && sheetInvoice !== item.invoice) {
      patch.invoice = sheetInvoice;
      notes.push(`invoice ${sheetInvoice}`);
    }
    // Pull the sheet-generated titles and descriptions back in (Josh,
    // 9 Dec 2026): the app doesn't populate those itself — when an
    // item is written to the spreadsheet only its own columns are
    // sent, the sheet's formulas generate the eBay/Vinted title and
    // description from them, and the app pulls that wording back so
    // it's here in the app when the item is uploaded to eBay/Vinted.
    // A value is pulled only when the sheet actually holds wording
    // AND the item's current wording is blank or still exactly what
    // the sheet last showed (the old mirror above): wording Josh has
    // typed into the app himself since then is never overwritten.
    // Pulled copy is marked as the sheet's wording (copy-manual), the
    // same as copy pulled in by an import or a write, so field edits
    // never regenerate different wording over it.
    const oldMirror = oldMirrorByRow.get(item.taxesRow);
    const pullCopy = (
      sheetVal: string | null | undefined,
      itemVal: string | null,
      oldVal: string | null | undefined,
    ): string | null => {
      const sv = (sheetVal ?? "").trim();
      if (sv === "") return null;
      const iv = (itemVal ?? "").trim();
      if (sv === iv) return null;
      if (iv === "") return sv;
      const ov = (oldVal ?? "").trim();
      return ov !== "" && iv === ov ? sv : null;
    };
    const pulledEbayTitle = pullCopy(
      row.ebayTitle,
      item.ebayTitle,
      oldMirror?.ebayTitle,
    );
    const pulledEbayDescription = pullCopy(
      row.ebayDescription,
      item.ebayDescription,
      oldMirror?.ebayDescription,
    );
    if (pulledEbayTitle != null) patch.ebayTitle = pulledEbayTitle;
    if (pulledEbayDescription != null)
      patch.ebayDescription = pulledEbayDescription;
    if (pulledEbayTitle != null || pulledEbayDescription != null) {
      patch.ebayCopyManual = true;
      notes.push(
        pulledEbayTitle != null && pulledEbayDescription != null
          ? "eBay title and description pulled in from the spreadsheet"
          : pulledEbayTitle != null
            ? "eBay title pulled in from the spreadsheet"
            : "eBay description pulled in from the spreadsheet",
      );
    }
    const pulledVintedTitle = pullCopy(
      row.vintedTitle,
      item.vintedTitle,
      oldMirror?.vintedTitle,
    );
    const pulledVintedDescription = pullCopy(
      row.vintedDescription,
      item.vintedDescription,
      oldMirror?.vintedDescription,
    );
    if (pulledVintedTitle != null) patch.vintedTitle = pulledVintedTitle;
    if (pulledVintedDescription != null)
      patch.vintedDescription = pulledVintedDescription;
    if (pulledVintedTitle != null || pulledVintedDescription != null) {
      patch.vintedCopyManual = true;
      notes.push(
        pulledVintedTitle != null && pulledVintedDescription != null
          ? "Vinted title and description pulled in from the spreadsheet"
          : pulledVintedTitle != null
            ? "Vinted title pulled in from the spreadsheet"
            : "Vinted description pulled in from the spreadsheet",
      );
    }
    if (Object.keys(patch).length === 0) continue;
    if (saleChanged) patch.soldSyncedAt = now;
    await db
      .update(schema.items)
      .set(patch)
      .where(eq(schema.items.id, item.id));
    await logItemEvent(
      ctx,
      item.id,
      saleChanged ? "sold_recorded" : "taxes_synced",
      `Updated from the Taxes spreadsheet (Listings row ${item.taxesRow}): ${notes.join(", ")}.`,
    );
  }
  // Clear false matches an earlier, looser sync recorded — this runs
  // AFTER the apply step above, on the items' updated state. A row the
  // sync's matcher itself recorded (taxesSyncedAt is only ever written
  // by the matcher — imports, writes to the sheet and rows Josh typed
  // in himself never set it) is only cleared when the spreadsheet row
  // itself contradicts the link: the row shows a listing or a sale the
  // item has never had (the false matches were his older, already-sold
  // listings of the same characters), or the wording doesn't
  // correspond, or the prices disagree. An unlisted, unsold row whose
  // wording and price agree with the item does NOT contradict it —
  // Josh's spreadsheet holds rows for items he hasn't listed yet (the
  // Shaun of the Dead Funkos sit on rows 2–3 unlisted), and clearing
  // those links on the old "never listed ⇒ not on the spreadsheet"
  // premise is what made 34 imported items show in BOTH spreadsheet
  // sections at once (Josh, 9 Dec 2026). A deliberate link carries no
  // matcher timestamp and is never cleared here; a row this update
  // didn't deliver can't be judged and is left alone.
  const recorded = await db
    .select()
    .from(schema.items)
    .where(isNotNull(schema.items.taxesRow));
  for (const item of recorded) {
    if (item.taxesSyncedAt == null) continue;
    if (item.listedDate != null || item.sold) continue;
    if (item.taxesRow == null) continue;
    const row = deliveredByRow.get(item.taxesRow);
    if (!row) continue;
    const rowShowsActivity =
      sheetBool(row.sold) === true || parseSheetDate(row.listedDate) != null;
    const rowPrice = parseSheetPrice(row.listedPrice);
    const pricesAgree =
      rowPrice == null || item.listedPrice == null || rowPrice === item.listedPrice;
    if (!rowShowsActivity && pricesAgree && itemRowNamesCorrespond(item, row))
      continue;
    await db
      .update(schema.items)
      .set({ taxesRow: null, taxesSyncedAt: null })
      .where(eq(schema.items.id, item.id));
    await logItemEvent(
      ctx,
      item.id,
      "taxes_synced",
      `Removed the Taxes spreadsheet row ${item.taxesRow} the sync had recorded for this item: that row on the spreadsheet shows a listing or sale this item has never had (or different wording/pricing), so it belongs to an older listing of a similar item, not to this one.`,
    );
  }
  // Restore links an earlier update wrongly removed: items that were
  // added to the app FROM a spreadsheet row (their audit trail says
  // which row) are on the spreadsheet by definition, so if such an
  // item currently holds no row, give it its row back. This is what
  // puts the 34 Bought items the old clearing rule unlinked (the
  // Shaun of the Dead Funkos among them) back in "Already on
  // spreadsheet" only, instead of in both sections at once.
  await relinkImportedSheetItems(ctx, deliveredRows, refByRow);
  // Replace the mirror of the spreadsheet with what this sync actually
  // read, so the app shows the sheet as it is now. Callers only invoke
  // this with a non-empty read (an empty one is recorded as a failed
  // sync before saving), so a failed read can't wipe the last good
  // mirror.
  if (deliveredRows.length > 0) {
    await db.delete(schema.taxesSheetRows);
    const seenRows = new Set<number>();
    for (const r of deliveredRows) {
      if (seenRows.has(r.row)) continue;
      seenRows.add(r.row);
      await db.insert(schema.taxesSheetRows).values({
        row: r.row,
        itemRef: refByRow.get(r.row) ?? null,
        item: r.item ?? null,
        manufacturer: r.manufacturer ?? null,
        brand: r.brand ?? null,
        character: r.character ?? null,
        series: r.series ?? null,
        year: r.year ?? null,
        accessories: r.accessories ?? null,
        packaging: r.packaging ?? null,
        condition: r.condition ?? null,
        conditionNotes: r.conditionNotes ?? null,
        additionalComments: r.additionalComments ?? null,
        ebayTitle: r.ebayTitle ?? null,
        ebayDescription: r.ebayDescription ?? null,
        vintedTitle: r.vintedTitle ?? null,
        vintedDescription: r.vintedDescription ?? null,
        description: r.description ?? null,
        listedDate: r.listedDate ?? null,
        daysSinceListing: r.daysSinceListing ?? null,
        onEbay: r.onEbay ?? null,
        onVinted: r.onVinted ?? null,
        listedPrice: r.listedPrice ?? null,
        sold: r.sold ?? null,
        soldPrice: r.soldPrice ?? null,
        soldDate: r.soldDate ?? null,
        shippingCosts: r.shippingCosts ?? null,
        protection: r.protection ?? null,
        vat: r.vat ?? null,
        total: r.total ?? null,
        soldOn: r.soldOn ?? null,
        moneyReceivedDate: r.moneyReceivedDate ?? null,
        bundleName: r.bundleName ?? null,
        invoice: r.invoice ?? null,
        syncedAt: now,
      });
    }
  }
  // Stock stages follow each item's own state (Josh, 9 Dec 2026): sold
  // items belong in Sold, items that aren't sold but have a listed date
  // (they've gone live) belong in Uploaded, and everything else stock
  // belongs in Bought. This sweep runs after the linked items above
  // have picked up their sheet rows' listing and sale details, so an
  // item the sheet now shows as sold lands in Sold here; it also puts
  // every other stock item in the tab its state says, including items
  // the sync didn't match.
  const stockItems = await db.select().from(schema.items);
  for (const item of stockItems) {
    if (!STOCK_STAGES.has(item.stage)) continue;
    const derived = deriveStockStage(item);
    if (derived === item.stage) continue;
    await db
      .update(schema.items)
      .set({ stage: derived as ItemRow["stage"] })
      .where(eq(schema.items.id, item.id));
    await logItemEvent(
      ctx,
      item.id,
      "stage_changed",
      `Moved from ${STAGE_LABELS[item.stage] ?? item.stage} to ${STAGE_LABELS[derived] ?? derived} — stock tabs follow the item's state: sold goes to Sold, live with a listed date goes to Uploaded, everything else stays in Bought.`,
    );
  }
  ctx.invalidateQueries();
}

// Restores the spreadsheet link for items that were added to the app
// FROM a spreadsheet row but currently hold no row — the 34 Bought
// items (Shaun of the Dead Funkos among them) an earlier sheet update
// unlinked under the mistaken "never listed ⇒ not on the spreadsheet"
// premise, which left each of them showing in BOTH spreadsheet
// sections at once: its sheet row under "Already on spreadsheet" and
// the item itself under "to be uploaded" (Josh, 9 Dec 2026). The
// item's own audit trail is the evidence: importing a row records a
// "created" event naming the Listings row it came from, and only an
// item carrying that event, whose wording still corresponds to that
// row, with the row itself unclaimed, is re-linked — no name-guessing
// against other rows, so a genuinely unlisted lot item (the
// Transformers bundle) is never linked to an older row of the same
// character. The restored link is a deliberate one (no matcher
// timestamp), exactly as the import recorded it. When `refByRow` is
// given (a sync save, about to replace the mirror) the restored link
// is recorded there; otherwise the stored mirror row is linked
// directly. Returns what was re-linked.
async function relinkImportedSheetItems(
  ctx: Ctx,
  rows: TaxesSheetRowIn[],
  refByRow?: Map<number, string>,
): Promise<{ itemRef: string | null; taxesRow: number }[]> {
  const db = ctx.db<typeof schema>();
  const rowsByNumber = new Map<number, TaxesSheetRowIn>();
  for (const r of rows) {
    if (isSpreadsheetNonItem(r.item)) continue;
    if (!rowsByNumber.has(r.row)) rowsByNumber.set(r.row, r);
  }
  if (rowsByNumber.size === 0) return [];
  const linkedItems = await db
    .select({ taxesRow: schema.items.taxesRow })
    .from(schema.items)
    .where(isNotNull(schema.items.taxesRow));
  const claimed = new Set<number>();
  for (const li of linkedItems) {
    if (li.taxesRow != null) claimed.add(li.taxesRow);
  }
  const unlinked = await db
    .select()
    .from(schema.items)
    .where(isNull(schema.items.taxesRow));
  const relinked: { itemRef: string | null; taxesRow: number }[] = [];
  for (const item of unlinked) {
    if (item.dropped) continue;
    const events = await db
      .select()
      .from(schema.itemEvents)
      .where(eq(schema.itemEvents.itemId, item.id));
    let fromRow: number | null = null;
    for (const ev of events) {
      if (ev.kind !== "created") continue;
      const m =
        /Added to the app from Taxes spreadsheet Listings row (\d+)/.exec(
          ev.detail,
        );
      if (m) {
        fromRow = Number(m[1]);
        break;
      }
    }
    if (fromRow == null) continue;
    if (claimed.has(fromRow)) continue;
    const row = rowsByNumber.get(fromRow);
    if (!row) continue;
    if (!itemRowNamesCorrespond(item, row)) continue;
    await db
      .update(schema.items)
      .set({ taxesRow: fromRow })
      .where(eq(schema.items.id, item.id));
    claimed.add(fromRow);
    if (refByRow) {
      if (item.ref != null) refByRow.set(fromRow, item.ref);
    } else {
      await db
        .update(schema.taxesSheetRows)
        .set({ itemRef: item.ref })
        .where(eq(schema.taxesSheetRows.row, fromRow));
    }
    await logItemEvent(
      ctx,
      item.id,
      "taxes_synced",
      `Re-linked to Taxes spreadsheet Listings row ${fromRow}: this item was added to the app from that row, so it is on the spreadsheet — an earlier sheet update had wrongly removed the link, which is why it showed both as on the spreadsheet and as still to be uploaded.`,
    );
    relinked.push({ itemRef: item.ref, taxesRow: fromRow });
  }
  if (relinked.length > 0) ctx.invalidateQueries();
  return relinked;
}

// --- Deterministic sheet-row matching (used by the direct sync) ---------
//
// The same strict rules the background checker was given, applied in
// code: an item can only be on the Listings tab once it has actually
// been listed (or sold), and a row is only the same item when the
// Item / Character / Series wording, the listed price AND the listed
// date all agree — and the row is the item's ONLY such row. Anything
// less stays unmatched, so an older listing of the same character can
// never be claimed for a newer copy again.

function normForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// True when an app item and a spreadsheet row are worded as the same
// item — the Item name matches, or Character + Series does. This is
// the correspondence test the sync applies before it lets a sheet row
// say anything about an app item (pulling its details or copy in,
// keeping its link, or judging a recorded link false).
function itemRowNamesCorrespond(
  item: {
    item: string;
    character: string | null;
    series: string | null;
  },
  row: {
    item?: string | null;
    character?: string | null;
    series?: string | null;
  },
): boolean {
  const itemNames = new Set<string>();
  const itemFromFields = [item.character ?? item.item, item.series]
    .filter((p) => p != null && p !== "")
    .join(" ");
  if (itemFromFields !== "") itemNames.add(normForMatch(itemFromFields));
  if (item.item !== "") itemNames.add(normForMatch(item.item));
  const rowNames = new Set<string>();
  const rowFromFields = [row.character ?? row.item ?? "", row.series ?? ""]
    .filter((p) => p !== "")
    .join(" ");
  if (rowFromFields !== "") rowNames.add(normForMatch(rowFromFields));
  if (row.item != null && row.item !== "")
    rowNames.add(normForMatch(row.item));
  for (const n of itemNames) if (rowNames.has(n)) return true;
  return false;
}

function parseSheetPrice(v: string | null | undefined): number | null {
  if (v == null) return null;
  const n = Number(v.replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

// The sheet displays dates US-style (e.g. "08/17/26", "12/9/2026") and a
// few cells hold raw Excel serials; app dates are YYYY-MM-DD. Normalise
// a sheet date cell to YYYY-MM-DD, or null when it can't be read as one.
function parseSheetDate(v: string | null | undefined): string | null {
  if (v == null) return null;
  const t = v.trim();
  if (t === "") return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  if (slash) {
    let month = Number(slash[1]);
    let day = Number(slash[2]);
    // A few cells are day-first (e.g. "30/11/26" — Josh typing a date
    // the UK way into a sheet that displays US-style). When the first
    // number can't be a month and the second can, read it day-first
    // instead of failing: an unparseable date never matches the app's,
    // so the row was rewritten on every update and the write would
    // have cleared the date the sheet actually holds.
    if (month > 12 && day >= 1 && day <= 12) {
      const swap = month;
      month = day;
      day = swap;
    }
    let year = Number(slash[3]);
    if (year < 100) year += 2000;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    return `${year}-${mm}-${dd}`;
  }
  if (/^\d{5}$/.test(t)) {
    // Excel serial day count (1899-12-30 epoch, as Sheets displays it).
    const ms = Date.UTC(1899, 11, 30) + Number(t) * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}

function matchTaxesSheetRows(
  allItems: ItemRow[],
  rows: TaxesSheetRowIn[],
): { itemRef: string; taxesRow: number }[] {
  const candidates = allItems.filter(
    (r) =>
      r.ref != null &&
      (r.listedDate != null || r.sold) &&
      (!r.dropped || r.taxesRow != null),
  );
  const matches: { itemRef: string; taxesRow: number }[] = [];
  const claimed = new Set<number>();
  for (const item of candidates) {
    const itemRef = item.ref;
    if (itemRef == null || item.listedPrice == null) continue;
    const names = new Set<string>();
    const fromFields = [item.character ?? item.item, item.series]
      .filter((p) => p != null && p !== "")
      .join(" ");
    if (fromFields !== "") names.add(normForMatch(fromFields));
    if (item.item !== "") names.add(normForMatch(item.item));
    const hits = rows.filter((row) => {
      if (claimed.has(row.row)) return false;
      // The Total line and unnamed rows are not items and never match.
      if (isSpreadsheetNonItem(row.item)) return false;
      const rowNames = new Set<string>();
      const rowFromFields = [row.character ?? row.item ?? "", row.series ?? ""]
        .filter((p) => p !== "")
        .join(" ");
      if (rowFromFields !== "") rowNames.add(normForMatch(rowFromFields));
      if (row.item != null && row.item !== "")
        rowNames.add(normForMatch(row.item));
      let nameOk = false;
      for (const n of names) if (rowNames.has(n)) nameOk = true;
      if (!nameOk) return false;
      if (parseSheetPrice(row.listedPrice) !== item.listedPrice) return false;
      if (item.listedDate != null) {
        return parseSheetDate(row.listedDate) === item.listedDate;
      }
      // A sold item with no listed date: fall back to the sale itself —
      // the row must be marked sold, at the same price, on the same date.
      return (
        (row.sold ?? "").trim().toUpperCase() === "TRUE" &&
        item.soldPrice != null &&
        parseSheetPrice(row.soldPrice) === item.soldPrice &&
        item.soldDate != null &&
        parseSheetDate(row.soldDate) === item.soldDate
      );
    });
    if (hits.length === 1 && hits[0]) {
      claimed.add(hits[0].row);
      matches.push({ itemRef, taxesRow: hits[0].row });
    }
  }
  return matches;
}

// --- Writing one approved item TO the spreadsheet -----------------------
//
// Josh's write rules (confirmed 9 Dec 2026): only Bought items are
// written, and only once he has approved BOTH the identification and the
// price. Muse fills in manufacturer / brand / year / accessories from
// the identification (already on the item as proposals he corrects), and
// Josh presses "Write to spreadsheet" himself — nothing is ever written
// automatically, and an item with a recorded Taxes row is never written
// twice. The sheet generates the eBay/Vinted titles and descriptions
// itself (columns L–O are formulas over the item's own columns), so
// after writing, the action reads that row back and stores the sheet's
// wording on the item — that copy is then what the eBay/Vinted draft
// upload uses.
//
// Sheet layout facts (verified by reading the workbook 9 Dec 2026):
// data rows run from row 2 down to a "Total" row (row 503 when last
// checked) whose SUM formulas close the table, so a new item goes in
// the first blank row above Total, or — when there is none — in a fresh
// row inserted just before Total (inserting pushes Total down; writing
// over it would destroy it). Columns L, M, N, O (titles/descriptions),
// R (Days Since Listing) and AB (Total) are formula columns: the write
// never puts values in them. An inserted row inherits the formulas from
// the row above; if they still don't produce copy on read-back (a
// reused blank row has no formulas to inherit), the action copies the
// formula templates from the nearest data row, retargeted at the new
// row, and reads back again.

// Every row of a values read, keyed by sheet row number — including
// blank rows, which parseTaxesSheetValues skips but the write target
// search needs to see. `firstRow` is the sheet row the read started at
// (1 for a whole-tab read, the row itself for a single-row read-back):
// the values array carries no row numbers of its own, so a read-back of
// row 429 must be keyed 429, not 1 — keying it 1 made every read-back
// miss, so the mirror was never refreshed after a write and the same
// items were rewritten on every "Update to spreadsheet".
function parseTaxesGrid(text: string, firstRow = 1): Map<number, string[]> {
  const parsed: unknown = JSON.parse(text);
  const values: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed as { values?: unknown } | null)?.values;
  const grid = new Map<number, string[]>();
  if (!Array.isArray(values)) return grid;
  values.forEach((rawRow, idx) => {
    if (!Array.isArray(rawRow)) return;
    grid.set(
      firstRow + idx,
      rawRow.map((c) => (c == null ? "" : String(c))),
    );
  });
  return grid;
}

// The readable reason a spreadsheet call failed, for showing to Josh:
// the privileged handlers already distil the Sheets API's own message
// into the error; keep it short and single-line.
function errDetail(e: unknown): string {
  const raw =
    e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean === "") return "unknown error";
  return clean.length > 220 ? `${clean.slice(0, 217)}…` : clean;
}

function gridRowToSheetRow(row: number, cells: string[]): TaxesSheetRowIn {
  const out: TaxesSheetRowIn = { row };
  taxesSheetColumns.forEach((col, i) => {
    const v = cells[i];
    out[col] = v != null && v !== "" ? v : null;
  });
  return out;
}

function findSpreadsheetWriteTarget(grid: Map<number, string[]>): {
  target: number;
  insertBeforeTotal: boolean;
  templateRow: number;
} {
  let totalRow: number | null = null;
  let lastDataRow = 1;
  for (const [row, cells] of grid) {
    if (row < 2) continue;
    if (
      totalRow == null &&
      (cells[0] ?? "").trim().toLowerCase() === "total"
    ) {
      totalRow = row;
      continue;
    }
    if (totalRow != null && row > totalRow) continue;
    if (cells.some((c) => c.trim() !== "")) lastDataRow = Math.max(lastDataRow, row);
  }
  const regionEnd = totalRow != null ? totalRow - 1 : lastDataRow;
  for (let r = 2; r <= regionEnd; r++) {
    const cells = grid.get(r);
    if (!cells || cells.every((c) => c.trim() === "")) {
      return { target: r, insertBeforeTotal: false, templateRow: lastDataRow };
    }
  }
  if (totalRow != null) {
    return { target: totalRow, insertBeforeTotal: true, templateRow: lastDataRow };
  }
  return {
    target: lastDataRow + 1,
    insertBeforeTotal: false,
    templateRow: lastDataRow,
  };
}

// Retargets a template row's formula at a new row: every cell reference
// to the template row (e.g. D501, AA501) becomes the same column at the
// new row. Other numbers (CHAR(10), constants) are untouched because the
// pattern requires column letters immediately before the row number.
function retargetFormula(
  formula: string,
  fromRow: number,
  toRow: number,
): string {
  return formula.replace(
    new RegExp(`([A-Z]{1,3})${fromRow}(?![0-9])`, "g"),
    `$1${toRow}`,
  );
}

// Pulls the userEnteredValue formulas out of a spreadsheets-get response
// for a single row, keyed by column index. Columns holding plain values
// (or nothing) come back null.
function extractRowFormulas(
  jsonText: string,
): Map<number, string> {
  const out = new Map<number, string>();
  try {
    const parsed = JSON.parse(jsonText) as {
      sheets?: {
        data?: {
          rowData?: {
            values?: {
              userEnteredValue?: { formulaValue?: string };
            }[];
          }[];
        }[];
      }[];
    };
    const values = parsed.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values ?? [];
    values.forEach((v, i) => {
      const f = v?.userEnteredValue?.formulaValue;
      if (typeof f === "string" && f.startsWith("=")) out.set(i, f);
    });
  } catch {
    // No formulas to extract — the caller falls back to whatever the
    // sheet produced on its own.
  }
  return out;
}

// The formula columns, by index into taxesSheetColumns / A..AF:
// L eBay Title (11), M eBay Description (12), N Vinted Title (13),
// O Vinted Description (14), R Days Since Listing (17), AB Total (27).
const FORMULA_COLUMNS = [11, 12, 13, 14, 17, 27] as const;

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
  bundleName: z.string().nullable(),
  invoice: z.string().nullable(),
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
  uploaded: "Uploaded",
  sold: "Sold",
};

// The stock stages (Bought / Uploaded / Sold) are decided by the item's
// own state, not by hand (Josh, 9 Dec 2026): an item stays in Bought
// from when it's bought until it is actually LIVE on eBay — being in
// drafts (listedState "draft", however the draft got there) does not
// count. Live (or ended after being live) moves it to Uploaded; sold
// moves it to Sold. A listed date with no draft state also counts as
// uploaded, which is the rule for rows coming from the spreadsheet:
// not sold + a listed date = Uploaded, everything else = Bought.
const STOCK_STAGES = new Set(["bought", "uploaded", "sold"]);

function deriveStockStage(row: ItemRow): string {
  if (row.sold) return "sold";
  if (
    row.listedState === "live" ||
    row.listedState === "ended" ||
    (row.listedDate != null && row.listedState !== "draft")
  ) {
    return "uploaded";
  }
  return "bought";
}

// The same stock rule applied to a mirrored spreadsheet row (Josh,
// 9 Dec 2026): a row marked sold belongs in Sold; a row that isn't sold
// but has a listed date belongs in Uploaded (it's live on eBay/Vinted);
// everything else belongs in Bought. Sheet cells are display text, so
// "sold" is the sheet's TRUE/FALSE wording and a listed date is any
// non-blank Listed Date cell.
function deriveSheetRowStage(row: {
  sold: string | null;
  listedDate: string | null;
}): "bought" | "uploaded" | "sold" {
  if (sheetBool(row.sold) === true) return "sold";
  const ld = (row.listedDate ?? "").trim();
  if (ld !== "" && ld !== "—" && ld !== "-") return "uploaded";
  return "bought";
}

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
// hasn't edited that platform's copy himself — but only for items already on
// the Taxes spreadsheet. An item still to be uploaded carries no copy in the
// app at all: the spreadsheet's own formulas generate its titles and
// descriptions when it is written there, and the write pulls them back.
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
  bundleTitleById?: Map<number, string>,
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
    // Column AE: the bundle's title for bundled items, otherwise the
    // bundle name stored on the item itself (e.g. brought in from the
    // spreadsheet). This is what "Write to spreadsheet" fills in.
    bundleName:
      row.bundleId != null
        ? (bundleTitleById?.get(row.bundleId) ?? row.bundleName)
        : row.bundleName,
    invoice: row.invoice,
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

  // Listing copy follows the same rule as updateItem: an item that isn't
  // on the Taxes spreadsheet yet carries no eBay/Vinted titles or
  // descriptions in the app (the sheet generates them on write and they
  // are pulled back then), so a merged pre-sheet item's copy is cleared;
  // a merged on-sheet item regenerates copy from the merged fields for
  // any platform Josh hasn't taken manual control of.
  const mergedRows = await db
    .select()
    .from(schema.items)
    .where(eq(schema.items.id, keeper.id))
    .limit(1);
  const merged = mergedRows[0];
  if (merged && merged.taxesRow == null) {
    await db
      .update(schema.items)
      .set({
        ebayTitle: null,
        ebayDescription: null,
        vintedTitle: null,
        vintedDescription: null,
        ebayCopyManual: false,
        vintedCopyManual: false,
      })
      .where(eq(schema.items.id, keeper.id));
  } else if (merged && (!merged.ebayCopyManual || !merged.vintedCopyManual)) {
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

// --- Bulk "Update to spreadsheet" helpers --------------------------------
//
// The values row one item writes to the Listings tab: the item's own
// columns only, with null in every formula column (L, M, N, O, R, AB) —
// the Sheets API skips nulls, so the sheet's own formulas stay untouched
// and regenerate the eBay/Vinted titles and descriptions from these
// columns. Shared by writeItemToSpreadsheet's bulk counterpart,
// updateToSpreadsheet.
// The bundle name (Listings column AE) for an item: its bundle's
// title when it belongs to a bundle, otherwise the bundle name stored
// on the item itself (brought in from the spreadsheet, or typed in).
function effectiveBundleName(
  item: ItemRow,
  bundleTitleById?: Map<number, string>,
): string {
  if (item.bundleId != null) {
    const title = bundleTitleById?.get(item.bundleId);
    if (title != null && title.trim() !== "") return title.trim();
  }
  return (item.bundleName ?? "").trim();
}

async function bundleTitleMap(
  ctx: Ctx,
): Promise<Map<number, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ id: schema.bundles.id, title: schema.bundles.title })
    .from(schema.bundles);
  return new Map(rows.map((b) => [b.id, b.title] as const));
}

function itemToSheetValues(
  item: ItemRow,
  bundleName = "",
): (string | number | boolean | null)[] {
  const cell = (v: string | null | undefined) => (v ?? "").trim();
  const price = effectivePrice(item);
  return [
    item.item,
    cell(item.manufacturer),
    cell(item.brand),
    cell(item.character) || item.item,
    cell(item.series),
    item.year ?? "",
    cell(item.accessories),
    cell(item.packaging),
    cell(item.condition),
    cell(item.conditionNotes),
    cell(item.additionalComments),
    null,
    null,
    null,
    null,
    cell(item.description),
    item.listedDate ?? "",
    null,
    item.onEbay,
    item.onVinted,
    price ?? "",
    item.sold,
    item.soldPrice ?? "",
    item.soldDate ?? "",
    item.shippingCosts ?? "",
    item.protection ?? "",
    item.vat ?? "",
    null,
    cell(item.soldOn),
    // AD Money Received Date, AE Bundle Name, AF Invoice (10 Dec 2026).
    item.payoutDate ?? "",
    bundleName,
    cell(item.invoice),
  ];
}

function sheetBool(v: string | null | undefined): boolean | null {
  if (v == null) return null;
  const t = v.trim().toUpperCase();
  if (t === "TRUE" || t === "YES" || t === "1") return true;
  if (t === "FALSE" || t === "NO" || t === "0" || t === "") return false;
  return null;
}

function sheetTextEq(
  sheetVal: string | null | undefined,
  appVal: string | null | undefined,
): boolean {
  return (sheetVal ?? "").trim() === (appVal ?? "").trim();
}

function sheetNumEq(
  sheetVal: string | null | undefined,
  appVal: number | null | undefined,
): boolean {
  const s = parseSheetPrice(sheetVal);
  if (appVal == null) return s == null && (sheetVal ?? "").trim() === "";
  return s != null && Math.abs(s - appVal) < 0.005;
}

// True when the app item's own columns differ from what the app's mirror
// of the spreadsheet says is on the sheet for its row — i.e. there are
// changes to push. Formula columns are the sheet's business and are
// never compared or written.
function itemDiffersFromSheet(
  item: ItemRow,
  mirror: typeof schema.taxesSheetRows.$inferSelect,
  bundleName = "",
): boolean {
  // A field the app holds nothing for never counts as a change on its
  // own: the sheet is where those values live until the sync brings
  // them into the app, and "pushing" the app's blank would wipe what
  // Josh typed on the sheet — the "Various Years" year on the Fodder
  // rows, or a sold date the app hadn't picked up. Only a value the
  // app actually holds, differing from the sheet's, is a change to
  // push. (Booleans are exact both ways: unticking "sold" in the app
  // is a real edit, not a blank.)
  const textDiffers = (
    sheetVal: string | null | undefined,
    appVal: string | null | undefined,
  ): boolean =>
    (appVal ?? "").trim() !== "" && !sheetTextEq(sheetVal, appVal);
  const numDiffers = (
    sheetVal: string | null | undefined,
    appVal: number | null | undefined,
  ): boolean => appVal != null && !sheetNumEq(sheetVal, appVal);
  const dateDiffers = (
    sheetVal: string | null | undefined,
    appVal: string | null | undefined,
  ): boolean => {
    if (appVal == null || appVal.trim() === "") return false;
    if (sheetTextEq(sheetVal, appVal)) return false;
    // The sheet displays dates US-style; compare normalised dates when
    // both sides parse as dates.
    const sd = parseSheetDate(sheetVal);
    return !(sd != null && sd === appVal);
  };
  if (textDiffers(mirror.item, item.item)) return true;
  if (textDiffers(mirror.manufacturer, item.manufacturer)) return true;
  if (textDiffers(mirror.brand, item.brand)) return true;
  if (textDiffers(mirror.character, item.character ?? item.item)) return true;
  if (textDiffers(mirror.series, item.series)) return true;
  if (
    item.year != null &&
    !sheetTextEq(mirror.year, String(item.year))
  )
    return true;
  if (textDiffers(mirror.accessories, item.accessories)) return true;
  if (textDiffers(mirror.packaging, item.packaging)) return true;
  if (textDiffers(mirror.condition, item.condition)) return true;
  if (textDiffers(mirror.conditionNotes, item.conditionNotes)) return true;
  if (textDiffers(mirror.additionalComments, item.additionalComments))
    return true;
  if (textDiffers(mirror.description, item.description)) return true;
  if (dateDiffers(mirror.listedDate, item.listedDate)) return true;
  if (sheetBool(mirror.onEbay) !== item.onEbay) return true;
  if (sheetBool(mirror.onVinted) !== item.onVinted) return true;
  if (numDiffers(mirror.listedPrice, effectivePrice(item))) return true;
  if (sheetBool(mirror.sold) !== item.sold) return true;
  if (numDiffers(mirror.soldPrice, item.soldPrice)) return true;
  if (dateDiffers(mirror.soldDate, item.soldDate)) return true;
  if (numDiffers(mirror.shippingCosts, item.shippingCosts)) return true;
  if (numDiffers(mirror.protection, item.protection)) return true;
  if (numDiffers(mirror.vat, item.vat)) return true;
  if (textDiffers(mirror.soldOn, item.soldOn)) return true;
  // AD–AF: money received date (the item's payout date), bundle name
  // (AE — the push must fill it in, so a blank or stale sheet value
  // counts as a change to push) and invoice.
  if (dateDiffers(mirror.moneyReceivedDate, item.payoutDate)) return true;
  if (bundleName !== "" && !sheetTextEq(mirror.bundleName, bundleName))
    return true;
  if (textDiffers(mirror.invoice, item.invoice)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// eBay sync — read-only, through Josh's V27 eBay backend
// (https://v27-ebay-backend.netlify.app), a small Netlify Functions site
// that holds the Vault 27 eBay connection: it mints eBay access tokens
// server-side from the refresh token it stores encrypted, and exposes
// only allowlisted read actions (health / listings / orders) behind
// a bearer API key. Josh enters the backend URL and that key in the
// app's eBay settings; both are stored server-side in app_settings and
// the key is never sent back to the client (actions report only whether
// one is saved) and never logged.
//
// A check pulls every live listing and order from the backend and
// works out what changed on eBay: listings say which items are live
// (→ Uploaded) or ended, orders say what sold (→ Sold). The backend's
// "listings" action is what makes this possible: eBay's offers call
// requires a SKU and cannot list all offers (the failure Josh hit on
// 10 Dec 2026), so the backend enumerates the seller's inventory SKUs,
// reads the offers for each, and merges in the Trading API's active
// listings — one call here returns every live listing, with a warnings
// list when one of its two sources couldn't be read. Matches are
// stored as proposals and NOTHING on an item changes until Josh
// approves the proposal. Matching is deliberately strict — the Taxes
// sync's false matches taught that lesson: a title on its own never
// matches. A listing matches by a shared eBay listing ID, by the
// listing's SKU being the item's FLIP- reference, or by title AND
// price both agreeing; an order line matches by listing ID, by SKU,
// or by title AND price agreeing (for an auction, whose sold price can
// legitimately differ from the listed price, title agreement plus the
// item already being marked live on eBay). Each eBay record claims at
// most one item and each item is claimed once per check, strongest
// basis first. A listing or order read failing never fails the whole
// check when the other half came through — the failure is reported as
// a warning alongside the half that worked.
// ---------------------------------------------------------------------------

const EBAY_BACKEND_URL_KEY = "ebay_backend_url";
const EBAY_API_KEY_KEY = "ebay_api_key";
const EBAY_LAST_SYNC_KEY = "ebay_last_sync";
const DEFAULT_EBAY_BACKEND_URL = "https://v27-ebay-backend.netlify.app";

async function getAppSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

async function setAppSetting(
  ctx: Ctx,
  key: string,
  value: string | null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (value == null) {
    await db
      .delete(schema.appSettings)
      .where(eq(schema.appSettings.key, key));
    return;
  }
  await db
    .insert(schema.appSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value },
    });
}

type EbaySettings = { baseUrl: string; apiKey: string | null };

async function ebaySettings(ctx: Ctx): Promise<EbaySettings> {
  const storedUrl = await getAppSetting(ctx, EBAY_BACKEND_URL_KEY);
  const baseUrl = (storedUrl ?? "").trim() || DEFAULT_EBAY_BACKEND_URL;
  const apiKey = await getAppSetting(ctx, EBAY_API_KEY_KEY);
  return { baseUrl, apiKey: apiKey && apiKey.trim() !== "" ? apiKey : null };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function strField(
  rec: Record<string, unknown> | null,
  key: string,
): string | null {
  const v = rec?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

// eBay Money objects are { value: "25.00", currency: "GBP" } — the value
// arrives as a string.
function moneyValue(v: unknown): number | null {
  const rec = asRecord(v);
  const raw = rec?.value;
  const n =
    typeof raw === "string"
      ? Number(raw)
      : typeof raw === "number"
        ? raw
        : NaN;
  return Number.isFinite(n) ? n : null;
}

function isoDatePart(v: unknown): string | null {
  const s = typeof v === "string" ? v : null;
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? (m[1] ?? null) : null;
}

// `code` carries the backend's own machine-readable error string (e.g.
// "action_not_allowed") when it sent one, so callers can recognise a
// specific refusal — an older backend build that doesn't know the
// "listings" action yet — without parsing the human-readable message.
type EbayCallResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string; code: string | null };

async function callEbayBackend(
  ctx: Ctx,
  settings: EbaySettings,
  action: "health" | "listings" | "offers" | "orders",
  limit: number,
  offset: number,
): Promise<EbayCallResult> {
  if (!settings.apiKey) {
    return {
      ok: false,
      code: null,
      error:
        "No eBay backend API key is saved in the app yet — add it in the eBay sync settings first.",
    };
  }
  let res: { status: number; body: string };
  try {
    res = await ctx.executePrivileged(Privileged.callEbayBackend, {
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      action,
      limit,
      offset,
    });
  } catch (e) {
    return {
      ok: false,
      code: null,
      error:
        e instanceof Error && e.message.trim() !== ""
          ? e.message
          : "Couldn't reach the eBay backend — try again in a moment.",
    };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    parsed = null;
  }
  const rec = asRecord(parsed);
  if (res.status === 401) {
    return {
      ok: false,
      code: strField(rec, "error"),
      error:
        "The eBay backend refused the API key saved in the app — it doesn't match the APP_API_KEY set on the backend. Re-enter the key in the eBay sync settings.",
    };
  }
  if (res.status === 403) {
    return {
      ok: false,
      code: strField(rec, "error"),
      error:
        "The eBay backend refused the request — its ALLOWED_ORIGIN setting doesn't cover calls from this app.",
    };
  }
  if (res.status === 429) {
    return {
      ok: false,
      code: strField(rec, "error"),
      error:
        "The eBay backend is rate-limiting requests — wait a minute and try again.",
    };
  }
  if (res.status !== 200 || rec == null || rec.ok !== true) {
    const msg = strField(rec, "error");
    return {
      ok: false,
      code: msg,
      error: msg
        ? `The eBay backend said: ${msg}`
        : `The eBay backend returned an unexpected response (HTTP ${res.status}).`,
    };
  }
  return { ok: true, data: rec.data };
}

// One live listing as the backend's "listings" action returns it: an
// Inventory API offer and/or a Trading API active listing, normalised
// and merged server-side. `title` comes from the inventory record or
// the Trading listing (raw eBay offers carry none); `format` is the
// Trading listing type when known.
type EbayOffer = {
  sku: string | null;
  title: string | null;
  listingId: string | null;
  legacyItemId: string | null;
  status: string | null;
  listingStatus: string | null;
  format: string | null;
  price: number | null;
  startDate: string | null;
};

function parseEbayOffers(data: unknown): { offers: EbayOffer[]; total: number } {
  const rec = asRecord(data);
  const arr = Array.isArray(rec?.offers) ? rec.offers : [];
  const offers: EbayOffer[] = [];
  for (const raw of arr) {
    const o = asRecord(raw);
    if (!o) continue;
    const listing = asRecord(o.listing);
    const pricing = asRecord(o.pricingSummary);
    offers.push({
      sku: strField(o, "sku"),
      title: strField(o, "title"),
      listingId: strField(o, "listingId") ?? strField(listing, "listingId"),
      legacyItemId: strField(o, "legacyItemId"),
      status: strField(o, "status"),
      listingStatus:
        strField(o, "listingStatus") ?? strField(listing, "listingStatus"),
      format: strField(o, "format"),
      price: moneyValue(pricing?.price),
      startDate:
        isoDatePart(o.listingStartDate) ?? isoDatePart(listing?.listingStartDate),
    });
  }
  const total = typeof rec?.total === "number" ? rec.total : offers.length;
  return { offers, total };
}

function parseEbayWarnings(data: unknown): string[] {
  const rec = asRecord(data);
  const arr = Array.isArray(rec?.warnings) ? rec.warnings : [];
  return arr.filter(
    (w): w is string => typeof w === "string" && w.trim() !== "",
  );
}

type EbayOrderLine = {
  orderId: string;
  listingId: string | null;
  legacyItemId: string | null;
  sku: string | null;
  title: string | null;
  soldFormat: string | null;
  price: number | null;
  shipping: number | null;
  soldDate: string | null;
};

function parseEbayOrderLines(data: unknown): {
  lines: EbayOrderLine[];
  total: number;
} {
  const rec = asRecord(data);
  const arr = Array.isArray(rec?.orders) ? rec.orders : [];
  const lines: EbayOrderLine[] = [];
  for (const rawOrder of arr) {
    const order = asRecord(rawOrder);
    if (!order) continue;
    const orderId = strField(order, "orderId");
    if (!orderId) continue;
    const soldDate = isoDatePart(order.creationDate);
    const items = Array.isArray(order.lineItems) ? order.lineItems : [];
    for (const rawLine of items) {
      const line = asRecord(rawLine);
      if (!line) continue;
      const delivery = asRecord(line.deliveryCost);
      lines.push({
        orderId,
        listingId: strField(line, "listingId"),
        legacyItemId: strField(line, "legacyItemId"),
        sku: strField(line, "sku"),
        title: strField(line, "title"),
        soldFormat: strField(line, "soldFormat"),
        price: moneyValue(line.lineItemCost) ?? moneyValue(line.total),
        shipping: moneyValue(delivery?.shippingCost),
        soldDate,
      });
    }
  }
  const total = typeof rec?.total === "number" ? rec.total : lines.length;
  return { lines, total };
}

const EBAY_PAGE = 50;

// Live listings come from ONE "listings" call: the backend does the
// enumeration itself (inventory SKUs → offers per SKU, plus Trading
// active listings, merged), so there is nothing to page here — the
// limit/offset arguments are ignored by the backend for this action.
// The backend's own warnings (one of its two sources unreadable, a
// collection bound hit) travel back with the listings: they qualify
// the read, they don't fail it.
async function fetchEbayListings(
  ctx: Ctx,
  settings: EbaySettings,
): Promise<
  | { ok: true; offers: EbayOffer[]; warnings: string[] }
  | { ok: false; error: string; code: string | null }
> {
  const r = await callEbayBackend(ctx, settings, "listings", EBAY_PAGE, 0);
  if (!r.ok) return r;
  const { offers } = parseEbayOffers(r.data);
  return { ok: true, offers, warnings: parseEbayWarnings(r.data) };
}

async function fetchAllEbayOrderLines(
  ctx: Ctx,
  settings: EbaySettings,
): Promise<
  { ok: true; lines: EbayOrderLine[] } | { ok: false; error: string }
> {
  const out: EbayOrderLine[] = [];
  for (let offset = 0; offset <= 10000; offset += EBAY_PAGE) {
    const r = await callEbayBackend(ctx, settings, "orders", EBAY_PAGE, offset);
    if (!r.ok) return r;
    const { lines, total } = parseEbayOrderLines(r.data);
    out.push(...lines);
    if (lines.length === 0 || out.length >= total) break;
  }
  return { ok: true, lines: out };
}

function normaliseEbayTitle(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The titles an eBay listing or order line could plausibly carry for
// this item: the
// eBay title recorded on the item, its raw name, and Character + Series.
// Used only together with a second signal (price agreement, or the item
// already being live for an auction) — never on its own.
function itemEbayTitleKeys(item: ItemRow): Set<string> {
  const keys = new Set<string>();
  const add = (s: string | null | undefined) => {
    const k = normaliseEbayTitle(s);
    if (k !== "") keys.add(k);
  };
  add(item.ebayTitle);
  add(item.item);
  add(
    [item.character, item.series]
      .map((p) => (p ?? "").trim())
      .filter((p) => p !== "")
      .join(" "),
  );
  add(item.character);
  return keys;
}

type EbayMatchBasis = "listing_id" | "sku" | "title_price" | "title_live";

const EBAY_BASIS_TEXT: Record<EbayMatchBasis, string> = {
  listing_id: "the eBay listing ID is the one already recorded on the item",
  sku: "the listing's SKU is this item's reference",
  title_price: "the eBay title and the price both agree with this item",
  title_live:
    "the eBay title agrees and this item is already marked live on eBay (an auction's sold price can differ from its listed price, so the price isn't used)",
};

function ebayProposalKey(
  kind: string,
  listingId: string | null,
  orderId: string | null,
  itemId: number | null,
): string {
  return `${kind}|${listingId ?? ""}|${orderId ?? ""}|${itemId ?? ""}`;
}

const okResponse = z.object({ ok: z.literal(true) });

const relinkResponse = z.object({
  ok: z.literal(true),
  relinked: z.number(),
  relinkedItems: z.array(
    z.object({
      itemRef: z.string().nullable(),
      taxesRow: z.number(),
    }),
  ),
});

export const Actions = {
  listItems: defineAction({
    description:
      "Lists all bundles, items, listings and photos across the five flipping stages (Prospects, Potential, Bought, Uploaded, Sold).",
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

      const bundleTitleById = new Map(
        bundleRows.map((b) => [b.id, b.title] as const),
      );
      const items = [];
      for (const row of itemRows) {
        items.push(await toItemOut(ctx, row, photoUrlsByItem, bundleTitleById));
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
      // Seeded items start with no eBay/Vinted titles or descriptions:
      // they aren't on the Taxes spreadsheet yet, and the sheet generates
      // that copy from its formulas when an item is written to it (the
      // write pulls it back onto the item then).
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
        bundleName: z.string().max(500).nullable().optional(),
        invoice: z.string().max(500).nullable().optional(),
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
      if (before && (before.stage === "bought" || before.stage === "uploaded")) {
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
      // Listing copy (eBay/Vinted titles and descriptions) belongs to the
      // Taxes spreadsheet, not the app (Josh, 9 Dec 2026): the sheet's
      // formulas generate it when an item is written there, and the write
      // pulls it back onto the item. So an item that isn't on the
      // spreadsheet yet (no Taxes row recorded — everything in the "to be
      // uploaded" section) carries NO copy in the app: any titles or
      // descriptions sitting on it are cleared here and never regenerated.
      // Only once an item is on the sheet does the app regenerate copy from
      // its fields, and only for a platform Josh hasn't taken manual
      // control of (sheet-pulled copy is marked manual, so it survives).
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.id))
        .limit(1);
      let row = rows[0];
      if (row && row.taxesRow == null) {
        if (
          row.ebayTitle != null ||
          row.ebayDescription != null ||
          row.vintedTitle != null ||
          row.vintedDescription != null ||
          row.ebayCopyManual ||
          row.vintedCopyManual
        ) {
          await db
            .update(schema.items)
            .set({
              ebayTitle: null,
              ebayDescription: null,
              vintedTitle: null,
              vintedDescription: null,
              ebayCopyManual: false,
              vintedCopyManual: false,
            })
            .where(eq(schema.items.id, args.id));
          const clearedRows = await db
            .select()
            .from(schema.items)
            .where(eq(schema.items.id, args.id))
            .limit(1);
          row = clearedRows[0] ?? row;
        }
      } else if (row && (!row.ebayCopyManual || !row.vintedCopyManual)) {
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
        const refreshedRows = await db
          .select()
          .from(schema.items)
          .where(eq(schema.items.id, args.id))
          .limit(1);
        row = refreshedRows[0] ?? row;
      }
      // Stock stages follow the item's own state (Josh, 9 Dec 2026):
      // a Bought item stays in Bought until it is actually live on eBay
      // (drafts don't count), when it moves to Uploaded; sold moves it
      // to Sold. This runs on every edit that doesn't explicitly set
      // the stage itself, so marking an item live, ending it, recording
      // a sale or clearing a listed date moves it between Bought /
      // Uploaded / Sold on its own.
      let finalRow = row;
      if (before && row && patch.stage === undefined && STOCK_STAGES.has(row.stage)) {
        const derived = deriveStockStage(row);
        if (derived !== row.stage) {
          await db
            .update(schema.items)
            .set({ stage: derived as ItemRow["stage"] })
            .where(eq(schema.items.id, args.id));
          const afterRows = await db
            .select()
            .from(schema.items)
            .where(eq(schema.items.id, args.id))
            .limit(1);
          finalRow = afterRows[0] ?? row;
        }
      }
      // Audit trail: record what this edit changed — approval flips,
      // identification/price corrections, stage moves, recorded sales —
      // against the row as it stood before the edit.
      if (before && finalRow) await logItemChanges(ctx, before, finalRow);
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
        if (args.approvePrice && (row.stage === "bought" || row.stage === "uploaded") && row.listedPrice == null) {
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
        // An item not on the spreadsheet yet carries no copy at all (the
        // sheet generates it on write), so its copy is cleared instead.
        if (row.taxesRow == null) {
          await db
            .update(schema.items)
            .set({
              ebayTitle: null,
              ebayDescription: null,
              vintedTitle: null,
              vintedDescription: null,
              ebayCopyManual: false,
              vintedCopyManual: false,
            })
            .where(eq(schema.items.id, row.id));
        } else if (!row.ebayCopyManual || !row.vintedCopyManual) {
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

  clearListingCopyForUpload: defineAction({
    description:
      "Clears the eBay/Vinted titles and descriptions (and the copy-manual flags) on every item that isn't on the Taxes spreadsheet yet — everything in the 'to be uploaded to spreadsheet' sections. Josh's rule (9 Dec 2026): the app doesn't fill in listing copy; the spreadsheet's formulas generate the titles and descriptions when an item is written to it, and the write pulls them back onto the item. Items already on the spreadsheet keep the copy the sheet gave them. Nothing is written to the spreadsheet. Safe to run again — a second run clears nothing.",
    request: z.object({}),
    response: z.object({
      cleared: z.number(),
      alreadyBlank: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const pending = await db
        .select()
        .from(schema.items)
        .where(isNull(schema.items.taxesRow));
      let cleared = 0;
      let alreadyBlank = 0;
      for (const row of pending) {
        const hasCopy =
          row.ebayTitle != null ||
          row.ebayDescription != null ||
          row.vintedTitle != null ||
          row.vintedDescription != null ||
          row.ebayCopyManual ||
          row.vintedCopyManual;
        if (!hasCopy) {
          alreadyBlank += 1;
          continue;
        }
        await db
          .update(schema.items)
          .set({
            ebayTitle: null,
            ebayDescription: null,
            vintedTitle: null,
            vintedDescription: null,
            ebayCopyManual: false,
            vintedCopyManual: false,
          })
          .where(eq(schema.items.id, row.id));
        cleared += 1;
      }
      ctx.invalidateQueries();
      return { cleared, alreadyBlank };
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
      // taken manual control of and that has no copy yet. Items not on the
      // Taxes spreadsheet yet are skipped: they carry no copy in the app —
      // the sheet generates their titles and descriptions when they're
      // written to it.
      const remaining = await db.select().from(schema.items);
      let backfilled = 0;
      for (const row of remaining) {
        if (row.taxesRow == null) continue;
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

  // -------------------------------------------------------------------------
  // Taxes spreadsheet sync (sheet -> app, read-only towards the sheet).
  //
  // Josh's meaning of "sync": he wants to SEE what's on his spreadsheet
  // inside the app — everything on it. So the sync mirrors the whole
  // Listings tab into the app: the sync stores a snapshot of every
  // non-blank sheet row (taxes_sheet_rows) — including rows that were
  // never app items — and the spreadsheet view's "Already on
  // spreadsheet" section renders that snapshot, so the app shows the
  // spreadsheet's actual contents. Alongside the mirror, sheet rows are
  // matched to app items and each matched item's row number is recorded,
  // which is what keeps the "To be uploaded to spreadsheet" section
  // (app items with no row recorded) accurate. Nothing is ever written
  // to the spreadsheet itself — adding rows stays paused until Josh
  // confirms the write rules.
  //
  // How the read happens (corrected again 9 Dec 2026): the first design
  // handed the read to a background agent task, which ran the Sheets
  // CLI and reported back through applyTaxesSync. In production that
  // handoff repeatedly never landed — the refresh status showed an
  // attempt, no error and no result, and the mirror stayed empty while
  // the app claimed updates had run. The read is a plain subprocess
  // call, so syncTaxesSheet now makes it directly: a privileged handler
  // (server/src/privileged.ts) runs the Sheets CLI on the host and
  // returns the raw values JSON, the action parses and saves it in the
  // same request via refreshData, and a read that fails or delivers no
  // rows is recorded as a failed sync with the reason showing.
  // applyTaxesSync remains only as the save endpoint for any background
  // task report; nothing starts one any more.
  //
  // Matching is deliberately narrow (corrected 9 Dec 2026): an item only
  // reaches the Listings tab once it has actually been listed, so only
  // listed or sold items are ever matched, the only price compared is
  // the real listed price (never Josh's note price or Muse's
  // suggestion — an unlisted item has no listed price), and a match
  // needs wording, listed price AND listed date to all agree, on
  // exactly one row. The looser earlier matching recorded four of the
  // Transformers lot's never-listed items against rows of Josh's older,
  // already-sold listings of the same characters; Josh confirmed nothing
  // from the lot is on the spreadsheet, so every save also clears any
  // sync-recorded row sitting on a never-listed, unsold item (see
  // saveTaxesSyncResult).
  // -------------------------------------------------------------------------

  writeItemToSpreadsheet: defineAction({
    description:
      "Writes ONE Bought or Uploaded item to the Taxes spreadsheet's Listings tab, on Josh's confirmed write rules (9 Dec 2026): the item is written only when Josh has approved both its identification and its price, its manufacturer and brand (filled in from Muse's identification) are present, and it has no Taxes row recorded yet — an item is never written twice. The row goes in the first blank row above the sheet's Total row, or in a fresh row inserted just before Total (which pushes Total down); only the item's own columns are written — the sheet's formula columns (eBay/Vinted titles and descriptions, Days Since Listing, Total) are left to the sheet, inheriting the row above or copied from a template row when needed. After writing, the row is read back and the sheet-generated eBay title/description and Vinted title/description are stored on the item (marked as the sheet's wording, not auto-regenerated), the bundle name (the item's bundle title) is written to column AE alongside the money-received date (AD) and invoice (AF), the Taxes row number and sync time are recorded, and the app's mirror of the sheet is updated to match. All gate checks run before anything touches the spreadsheet; once the row is written its number is recorded even if the copy read-back fails, so a retry can never duplicate the row.",
    request: z.object({ itemId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      taxesRow: z.number().nullable(),
      ebayTitle: z.string().nullable(),
      ebayDescription: z.string().nullable(),
      vintedTitle: z.string().nullable(),
      vintedDescription: z.string().nullable(),
    }),
    privileged: [
      Privileged.readTaxesListings,
      Privileged.getTaxesSpreadsheetMeta,
      Privileged.insertTaxesListingsRow,
      Privileged.writeTaxesListingsValues,
      Privileged.readTaxesRowFormulas,
    ],
    async handler(ctx, args) {
      const fail = (error: string) => ({
        ok: false,
        error,
        taxesRow: null,
        ebayTitle: null,
        ebayDescription: null,
        vintedTitle: null,
        vintedDescription: null,
      });
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) return fail("That item no longer exists — refresh and try again.");
      // Every gate is checked here, before anything touches the sheet.
      if (item.stage !== "bought" && item.stage !== "uploaded") {
        return fail("Only items in Bought or Uploaded are written to the spreadsheet.");
      }
      if (item.dropped) {
        return fail("This item is dropped — restore it before writing it to the spreadsheet.");
      }
      if (item.taxesRow != null) {
        return fail(
          `This item is already on the spreadsheet at row ${item.taxesRow} — it isn't written twice.`,
        );
      }
      const missing: string[] = [];
      if (!item.idApproved) missing.push("the identification approved");
      if (!item.priceApproved) missing.push("the price approved");
      if (missing.length > 0) {
        return fail(
          `Not written: an item only goes on the spreadsheet once you've approved both the ID and the price — this one still needs ${missing.join(" and ")}.`,
        );
      }
      if (!item.manufacturer?.trim() || !item.brand?.trim()) {
        return fail(
          "Not written: the manufacturer and brand need filling in first — they come from the identification, so check the item in the editor (or ask Muse to fill them in) and try again.",
        );
      }
      const listedPrice = effectivePrice(item);
      if (listedPrice == null) {
        return fail(
          "Not written: there's no price to write — set the listed price and approve it first.",
        );
      }
      // Approving the price should already have stored the listed price;
      // make sure the figure being approved is the one the sheet gets.
      if (item.listedPrice == null) {
        await db
          .update(schema.items)
          .set({ listedPrice })
          .where(eq(schema.items.id, item.id));
      }

      let target: number;
      let inserted = false;
      let templateRow = 0;
      let templateFormulas = new Map<number, string>();
      try {
        const { json } = await ctx.executePrivileged(
          Privileged.readTaxesListings,
          {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: "Listings!A1:AF2000",
          },
        );
        const grid = parseTaxesGrid(json);
        if (grid.size === 0) {
          return fail(
            "Couldn't read your Taxes spreadsheet just now, so nothing was written — the read came back empty.",
          );
        }
        const found = findSpreadsheetWriteTarget(grid);
        target = found.target;
        templateRow = found.templateRow;
        if (found.insertBeforeTotal) {
          const meta = await ctx.executePrivileged(
            Privileged.getTaxesSpreadsheetMeta,
            { spreadsheetId: TAXES_SPREADSHEET_ID },
          );
          const metaParsed = JSON.parse(meta.json) as {
            sheets?: { properties?: { sheetId?: number; title?: string } }[];
          };
          const listingsSheet = (metaParsed.sheets ?? []).find(
            (s) => s.properties?.title === "Listings",
          );
          const sheetId = listingsSheet?.properties?.sheetId;
          if (sheetId == null) {
            return fail(
              "Couldn't find the Listings tab in your Taxes spreadsheet, so nothing was written.",
            );
          }
          await ctx.executePrivileged(Privileged.insertTaxesListingsRow, {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            sheetId,
            startIndex: target - 1,
          });
          inserted = true;
        }
        // Best-effort: fetch the template row's formulas now, in case the
        // new row doesn't generate its titles/descriptions on its own.
        if (templateRow >= 2 && templateRow !== target) {
          try {
            const f = await ctx.executePrivileged(
              Privileged.readTaxesRowFormulas,
              {
                spreadsheetId: TAXES_SPREADSHEET_ID,
                range: `Listings!A${templateRow}:AF${templateRow}`,
              },
            );
            templateFormulas = extractRowFormulas(f.json);
          } catch {
            templateFormulas = new Map();
          }
        }
      } catch (e) {
        return fail(
          `Couldn't reach your Taxes spreadsheet, so nothing was written. ${errDetail(e)}`,
        );
      }

      // The item's own columns only: formula columns (L, M, N, O, R, AB)
      // are null, which the Sheets API skips, leaving the sheet's own
      // formulas (inherited on an inserted row) untouched.
      // Column AE gets the bundle name (Josh, 10 Dec 2026): the item's
      // bundle title, or the bundle name stored on the item itself.
      const bundleNameForWrite = effectiveBundleName(
        item,
        await bundleTitleMap(ctx),
      );
      const cell = (v: string | null | undefined) => (v ?? "").trim();
      const values: (string | number | boolean | null)[][] = [
        [
          item.item,
          cell(item.manufacturer),
          cell(item.brand),
          cell(item.character) || item.item,
          cell(item.series),
          item.year ?? "",
          cell(item.accessories),
          cell(item.packaging),
          cell(item.condition),
          cell(item.conditionNotes),
          cell(item.additionalComments),
          null,
          null,
          null,
          null,
          cell(item.description),
          item.listedDate ?? "",
          null,
          item.onEbay,
          item.onVinted,
          listedPrice,
          false,
          "",
          "",
          "",
          "",
          "",
          null,
          cell(item.soldOn),
          // AD Money Received Date, AE Bundle Name, AF Invoice.
          item.payoutDate ?? "",
          bundleNameForWrite,
          cell(item.invoice),
        ],
      ];
      try {
        await ctx.executePrivileged(Privileged.writeTaxesListingsValues, {
          spreadsheetId: TAXES_SPREADSHEET_ID,
          range: `Listings!A${target}:AF${target}`,
          valuesJson: JSON.stringify(values),
        });
      } catch (e) {
        return fail(
          `The write to your Taxes spreadsheet failed, so the item wasn't recorded as written. ${errDetail(e)}`,
        );
      }

      // The row IS on the sheet from here, whatever happens next: record
      // its number straight away so this item can never be written twice.
      // Inserting a row pushed every row at/after it one down — keep the
      // other items' recorded rows and the mirror in step.
      const now = new Date();
      if (inserted) {
        const others = await db
          .select()
          .from(schema.items)
          .where(isNotNull(schema.items.taxesRow));
        for (const o of others) {
          if (o.id !== item.id && o.taxesRow != null && o.taxesRow >= target) {
            await db
              .update(schema.items)
              .set({ taxesRow: o.taxesRow + 1 })
              .where(eq(schema.items.id, o.id));
          }
        }
        const mirrorRows = await db
          .select()
          .from(schema.taxesSheetRows)
          .orderBy(desc(schema.taxesSheetRows.row));
        for (const m of mirrorRows) {
          if (m.row >= target) {
            await db
              .update(schema.taxesSheetRows)
              .set({ row: m.row + 1 })
              .where(eq(schema.taxesSheetRows.id, m.id));
          }
        }
      }
      // The recorded row carries no taxesSyncedAt: that timestamp marks
      // rows the sync's matcher recorded, and the sync clears matcher
      // rows it can no longer stand over. A row this write just created
      // is a deliberate link and is never cleared.
      await db
        .update(schema.items)
        .set({ taxesRow: target })
        .where(eq(schema.items.id, item.id));

      // Read the row back: the sheet's formulas have now generated the
      // eBay/Vinted titles and descriptions from the item's columns.
      const readRow = async (): Promise<string[]> => {
        const { json } = await ctx.executePrivileged(
          Privileged.readTaxesListings,
          {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: `Listings!A${target}:AF${target}`,
          },
        );
        return parseTaxesGrid(json, target).get(target) ?? [];
      };
      let cells: string[] = [];
      try {
        cells = await readRow();
      } catch {
        cells = [];
      }
      const copyOf = (cellsIn: string[]) => ({
        ebayTitle: (cellsIn[11] ?? "").trim(),
        ebayDescription: (cellsIn[12] ?? "").trim(),
        vintedTitle: (cellsIn[13] ?? "").trim(),
        vintedDescription: (cellsIn[14] ?? "").trim(),
      });
      let copy = copyOf(cells);
      if (copy.ebayTitle === "" && templateFormulas.size > 0) {
        // The row produced no copy of its own (a reused blank row has no
        // formulas): write the template row's formulas, retargeted at
        // this row, then read back again.
        const formulaRow: (string | number | boolean | null)[] = Array.from(
          { length: 32 },
          () => null,
        );
        let any = false;
        for (const col of FORMULA_COLUMNS) {
          const f = templateFormulas.get(col);
          if (f) {
            formulaRow[col] = retargetFormula(f, templateRow, target);
            any = true;
          }
        }
        if (any) {
          try {
            await ctx.executePrivileged(Privileged.writeTaxesListingsValues, {
              spreadsheetId: TAXES_SPREADSHEET_ID,
              range: `Listings!A${target}:AF${target}`,
              valuesJson: JSON.stringify([formulaRow]),
            });
            cells = await readRow();
            copy = copyOf(cells);
          } catch {
            // Copy stays empty — the row is still written and recorded;
            // the titles/descriptions can be pulled in by the next
            // spreadsheet update instead.
          }
        }
      }

      // Store the sheet's wording on the item. It's the spreadsheet's
      // copy now, so both platforms are marked as not auto-generated:
      // editing the item's fields in the app won't silently overwrite
      // what the sheet says.
      const copyPatch: Partial<typeof schema.items.$inferInsert> = {};
      if (copy.ebayTitle !== "") copyPatch.ebayTitle = copy.ebayTitle;
      if (copy.ebayDescription !== "")
        copyPatch.ebayDescription = copy.ebayDescription;
      if (copy.vintedTitle !== "") copyPatch.vintedTitle = copy.vintedTitle;
      if (copy.vintedDescription !== "")
        copyPatch.vintedDescription = copy.vintedDescription;
      if (Object.keys(copyPatch).length > 0) {
        copyPatch.ebayCopyManual = true;
        copyPatch.vintedCopyManual = true;
        await db
          .update(schema.items)
          .set(copyPatch)
          .where(eq(schema.items.id, item.id));
      }
      await logItemEvent(
        ctx,
        item.id,
        "written_to_spreadsheet",
        copy.ebayTitle !== ""
          ? `Written to the Taxes spreadsheet (Listings row ${target}) after ID + price approval — the sheet generated its eBay and Vinted titles and descriptions, which were pulled back into the app. Ready for the eBay and Vinted draft upload.`
          : `Written to the Taxes spreadsheet (Listings row ${target}) after ID + price approval. The sheet's generated titles and descriptions hadn't come back on read-back — they'll be visible in the spreadsheet copy after the next update.`,
      );
      // Keep the app's mirror of the sheet truthful for this row without
      // a full re-read.
      if (cells.length > 0) {
        const sheetRow = gridRowToSheetRow(target, cells);
        await db
          .delete(schema.taxesSheetRows)
          .where(eq(schema.taxesSheetRows.row, target));
        await db.insert(schema.taxesSheetRows).values({
          row: target,
          itemRef: item.ref,
          item: sheetRow.item ?? null,
          manufacturer: sheetRow.manufacturer ?? null,
          brand: sheetRow.brand ?? null,
          character: sheetRow.character ?? null,
          series: sheetRow.series ?? null,
          year: sheetRow.year ?? null,
          accessories: sheetRow.accessories ?? null,
          packaging: sheetRow.packaging ?? null,
          condition: sheetRow.condition ?? null,
          conditionNotes: sheetRow.conditionNotes ?? null,
          additionalComments: sheetRow.additionalComments ?? null,
          ebayTitle: sheetRow.ebayTitle ?? null,
          ebayDescription: sheetRow.ebayDescription ?? null,
          vintedTitle: sheetRow.vintedTitle ?? null,
          vintedDescription: sheetRow.vintedDescription ?? null,
          description: sheetRow.description ?? null,
          listedDate: sheetRow.listedDate ?? null,
          daysSinceListing: sheetRow.daysSinceListing ?? null,
          onEbay: sheetRow.onEbay ?? null,
          onVinted: sheetRow.onVinted ?? null,
          listedPrice: sheetRow.listedPrice ?? null,
          sold: sheetRow.sold ?? null,
          soldPrice: sheetRow.soldPrice ?? null,
          soldDate: sheetRow.soldDate ?? null,
          shippingCosts: sheetRow.shippingCosts ?? null,
          protection: sheetRow.protection ?? null,
          vat: sheetRow.vat ?? null,
          total: sheetRow.total ?? null,
          soldOn: sheetRow.soldOn ?? null,
          moneyReceivedDate: sheetRow.moneyReceivedDate ?? null,
          bundleName: sheetRow.bundleName ?? null,
          invoice: sheetRow.invoice ?? null,
          syncedAt: now,
        });
      }
      // Writing to the sheet is the step before the draft upload: if the
      // item's draft gate is complete it queues itself as usual.
      await syncDraftQueue(ctx, item.id);
      ctx.invalidateQueries();
      return {
        ok: true,
        error: null,
        taxesRow: target,
        ebayTitle: copy.ebayTitle !== "" ? copy.ebayTitle : null,
        ebayDescription:
          copy.ebayDescription !== "" ? copy.ebayDescription : null,
        vintedTitle: copy.vintedTitle !== "" ? copy.vintedTitle : null,
        vintedDescription:
          copy.vintedDescription !== "" ? copy.vintedDescription : null,
      };
    },
  }),

  updateToSpreadsheet: defineAction({
    description:
      "The bulk counterpart to writeItemToSpreadsheet, run when Josh presses 'Update to spreadsheet': (1) every Bought or Uploaded item that is not on the spreadsheet yet and CAN be written — identification and price both approved, manufacturer and brand filled in, a price present — is written to the Listings tab under the same rules as the single-item write (own columns only, formula columns left to the sheet, row inserted just before the Total row when no blank row is free, the sheet-generated eBay/Vinted titles and descriptions pulled back onto the item, the row number recorded so it is never written twice); Items that cannot be written yet are skipped and reported with the reason. (2) For every app item already on the spreadsheet, the item's own columns are compared with the app's mirror of its sheet row, and any item whose fields have changed in the app has its row rewritten with the current values (formula columns untouched, so the sheet regenerates its titles/descriptions, which are pulled back onto the item). Items already on the sheet with no changes are counted as unchanged. If the spreadsheet cannot be read at all, nothing is written and the result says so. Items brought into the app from spreadsheet rows by importSheetRow are ordinary on-sheet items here, so edits Josh makes to them in the spreadsheet view are pushed back to their rows like any other app change.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      written: z.array(
        z.object({
          itemRef: z.string().nullable(),
          name: z.string(),
          taxesRow: z.number(),
        }),
      ),
      updated: z.array(
        z.object({
          itemRef: z.string().nullable(),
          name: z.string(),
          taxesRow: z.number(),
        }),
      ),
      skipped: z.array(
        z.object({
          itemRef: z.string().nullable(),
          name: z.string(),
          reason: z.string(),
        }),
      ),
      unchangedCount: z.number(),
    }),
    privileged: [
      Privileged.readTaxesListings,
      Privileged.getTaxesSpreadsheetMeta,
      Privileged.insertTaxesListingsRow,
      Privileged.writeTaxesListingsValues,
      Privileged.readTaxesRowFormulas,
    ],
    async handler(ctx) {
      const empty = {
        written: [] as { itemRef: string | null; name: string; taxesRow: number }[],
        updated: [] as { itemRef: string | null; name: string; taxesRow: number }[],
        skipped: [] as { itemRef: string | null; name: string; reason: string }[],
        unchangedCount: 0,
      };
      const db = ctx.db<typeof schema>();
      const allItems = await db
        .select()
        .from(schema.items)
        .orderBy(asc(schema.items.id));
      const mirrorRows = await db.select().from(schema.taxesSheetRows);
      const mirrorByRow = new Map(mirrorRows.map((m) => [m.row, m]));
      // Bundle titles for column AE (Bundle Name) on every write.
      const bundleTitles = await bundleTitleMap(ctx);

      // Read the sheet once, up front: if it can't be read, nothing is
      // written at all.
      let grid = new Map<number, string[]>();
      let readFailure: string | null = null;
      try {
        const { json } = await ctx.executePrivileged(
          Privileged.readTaxesListings,
          {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: "Listings!A1:AF2000",
          },
        );
        grid = parseTaxesGrid(json);
      } catch (e) {
        grid = new Map();
        readFailure = errDetail(e);
      }
      if (grid.size === 0) {
        return {
          ok: false,
          error:
            readFailure != null
              ? `Couldn't read your Taxes spreadsheet, so nothing was written. ${readFailure}`
              : "Couldn't read your Taxes spreadsheet just now, so nothing was written — the read came back empty.",
          ...empty,
        };
      }

      const now = new Date();
      const result = {
        ok: true,
        error: null as string | null,
        written: [] as { itemRef: string | null; name: string; taxesRow: number }[],
        updated: [] as { itemRef: string | null; name: string; taxesRow: number }[],
        skipped: [] as { itemRef: string | null; name: string; reason: string }[],
        unchangedCount: 0,
      };

      const readRowCells = async (row: number): Promise<string[]> => {
        try {
          const { json } = await ctx.executePrivileged(
            Privileged.readTaxesListings,
            {
              spreadsheetId: TAXES_SPREADSHEET_ID,
              range: `Listings!A${row}:AF${row}`,
            },
          );
          return parseTaxesGrid(json, row).get(row) ?? [];
        } catch {
          return [];
        }
      };

      // After a write, pull the sheet-generated copy back onto the item
      // and refresh the app's mirror row — the same read-back the
      // single-item write does.
      const pullBackCopy = async (
        item: ItemRow,
        row: number,
      ): Promise<void> => {
        const cells = await readRowCells(row);
        if (cells.length === 0) return;
        const copyPatch: Partial<typeof schema.items.$inferInsert> = {};
        const ebayTitle = (cells[11] ?? "").trim();
        const ebayDescription = (cells[12] ?? "").trim();
        const vintedTitle = (cells[13] ?? "").trim();
        const vintedDescription = (cells[14] ?? "").trim();
        if (ebayTitle !== "") copyPatch.ebayTitle = ebayTitle;
        if (ebayDescription !== "") copyPatch.ebayDescription = ebayDescription;
        if (vintedTitle !== "") copyPatch.vintedTitle = vintedTitle;
        if (vintedDescription !== "")
          copyPatch.vintedDescription = vintedDescription;
        if (Object.keys(copyPatch).length > 0) {
          copyPatch.ebayCopyManual = true;
          copyPatch.vintedCopyManual = true;
          await db
            .update(schema.items)
            .set(copyPatch)
            .where(eq(schema.items.id, item.id));
        }
        const sheetRow = gridRowToSheetRow(row, cells);
        await db
          .delete(schema.taxesSheetRows)
          .where(eq(schema.taxesSheetRows.row, row));
        await db.insert(schema.taxesSheetRows).values({
          row,
          itemRef: item.ref,
          item: sheetRow.item ?? null,
          manufacturer: sheetRow.manufacturer ?? null,
          brand: sheetRow.brand ?? null,
          character: sheetRow.character ?? null,
          series: sheetRow.series ?? null,
          year: sheetRow.year ?? null,
          accessories: sheetRow.accessories ?? null,
          packaging: sheetRow.packaging ?? null,
          condition: sheetRow.condition ?? null,
          conditionNotes: sheetRow.conditionNotes ?? null,
          additionalComments: sheetRow.additionalComments ?? null,
          ebayTitle: sheetRow.ebayTitle ?? null,
          ebayDescription: sheetRow.ebayDescription ?? null,
          vintedTitle: sheetRow.vintedTitle ?? null,
          vintedDescription: sheetRow.vintedDescription ?? null,
          description: sheetRow.description ?? null,
          listedDate: sheetRow.listedDate ?? null,
          daysSinceListing: sheetRow.daysSinceListing ?? null,
          onEbay: sheetRow.onEbay ?? null,
          onVinted: sheetRow.onVinted ?? null,
          listedPrice: sheetRow.listedPrice ?? null,
          sold: sheetRow.sold ?? null,
          soldPrice: sheetRow.soldPrice ?? null,
          soldDate: sheetRow.soldDate ?? null,
          shippingCosts: sheetRow.shippingCosts ?? null,
          protection: sheetRow.protection ?? null,
          vat: sheetRow.vat ?? null,
          total: sheetRow.total ?? null,
          soldOn: sheetRow.soldOn ?? null,
          moneyReceivedDate: sheetRow.moneyReceivedDate ?? null,
          bundleName: sheetRow.bundleName ?? null,
          invoice: sheetRow.invoice ?? null,
          syncedAt: now,
        });
      };

      // ---- Phase 1: push changes for items already on the spreadsheet.
      const onSheet = allItems.filter(
        (i) => i.taxesRow != null && !i.dropped,
      );
      for (const item of onSheet) {
        const row = item.taxesRow;
        if (row == null) continue;
        const mirror = mirrorByRow.get(row);
        // No mirror row to compare against (the sheet copy predates the
        // item link): leave it alone rather than rewrite blind — the
        // next "Update from the Taxes spreadsheet" restores the mirror.
        if (!mirror) {
          result.unchangedCount += 1;
          continue;
        }
        if (
          !itemDiffersFromSheet(item, mirror, effectiveBundleName(item, bundleTitles))
        ) {
          result.unchangedCount += 1;
          continue;
        }
        try {
          await ctx.executePrivileged(Privileged.writeTaxesListingsValues, {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: `Listings!A${row}:AF${row}`,
            valuesJson: JSON.stringify([
              itemToSheetValues(item, effectiveBundleName(item, bundleTitles)),
            ]),
          });
        } catch (e) {
          result.skipped.push({
            itemRef: item.ref,
            name: idSummary(item),
            reason: `Its changes couldn't be written to row ${row}. ${errDetail(e)}`,
          });
          continue;
        }
        // No taxesSyncedAt stamp here: that timestamp belongs to the
        // sync's matcher alone, so pushing changes to an already-linked
        // item never exposes its link to the matcher's clean-up.
        await pullBackCopy(item, row);
        await logItemEvent(
          ctx,
          item.id,
          "written_to_spreadsheet",
          `Changes made in the app were written to the Taxes spreadsheet (Listings row ${row}) by "Update to spreadsheet"; the sheet's regenerated eBay and Vinted titles and descriptions were pulled back into the app.`,
        );
        result.updated.push({
          itemRef: item.ref,
          name: idSummary(item),
          taxesRow: row,
        });
      }

      // ---- Phase 2: write the Bought items that aren't on the sheet
      // yet and can be written.
      const candidates = allItems.filter(
        (i) =>
          (i.stage === "bought" || i.stage === "uploaded") &&
          i.taxesRow == null &&
          !i.dropped,
      );
      // Template formulas, fetched once, for new rows that don't
      // generate their own copy (same fallback as the single write).
      let templateRow = findSpreadsheetWriteTarget(grid).templateRow;
      let templateFormulas = new Map<number, string>();
      if (candidates.length > 0 && templateRow >= 2) {
        try {
          const f = await ctx.executePrivileged(Privileged.readTaxesRowFormulas, {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: `Listings!A${templateRow}:AF${templateRow}`,
          });
          templateFormulas = extractRowFormulas(f.json);
        } catch {
          templateFormulas = new Map();
        }
      }
      let sheetId: number | null = null;
      for (const item of candidates) {
        const missing: string[] = [];
        if (!item.idApproved) missing.push("ID not approved yet");
        if (!item.priceApproved) missing.push("price not approved yet");
        if (!item.manufacturer?.trim() || !item.brand?.trim())
          missing.push("manufacturer and brand not filled in");
        if (effectivePrice(item) == null) missing.push("no price set");
        if (missing.length > 0) {
          result.skipped.push({
            itemRef: item.ref,
            name: idSummary(item),
            reason: missing.join("; "),
          });
          continue;
        }
        if (item.listedPrice == null) {
          const p = effectivePrice(item);
          if (p != null) {
            await db
              .update(schema.items)
              .set({ listedPrice: p })
              .where(eq(schema.items.id, item.id));
            item.listedPrice = p;
          }
        }
        const found = findSpreadsheetWriteTarget(grid);
        const target = found.target;
        templateRow = found.templateRow;
        let inserted = false;
        if (found.insertBeforeTotal) {
          try {
            if (sheetId == null) {
              const meta = await ctx.executePrivileged(
                Privileged.getTaxesSpreadsheetMeta,
                { spreadsheetId: TAXES_SPREADSHEET_ID },
              );
              const metaParsed = JSON.parse(meta.json) as {
                sheets?: { properties?: { sheetId?: number; title?: string } }[];
              };
              const listingsSheet = (metaParsed.sheets ?? []).find(
                (s) => s.properties?.title === "Listings",
              );
              sheetId = listingsSheet?.properties?.sheetId ?? null;
            }
            if (sheetId == null) throw new Error("no Listings sheet id");
            await ctx.executePrivileged(Privileged.insertTaxesListingsRow, {
              spreadsheetId: TAXES_SPREADSHEET_ID,
              sheetId,
              startIndex: target - 1,
            });
            inserted = true;
          } catch (e) {
            result.skipped.push({
              itemRef: item.ref,
              name: idSummary(item),
              reason: `Couldn't add a new row to the spreadsheet. ${errDetail(e)}`,
            });
            continue;
          }
          // The insertion pushed every row at/after the target one down:
          // keep the local grid, the other items' recorded rows and the
          // mirror in step, exactly as the single-item write does.
          const shifted = new Map<number, string[]>();
          for (const [r, cells] of grid) {
            shifted.set(r >= target ? r + 1 : r, cells);
          }
          grid = shifted;
          const others = await db
            .select()
            .from(schema.items)
            .where(isNotNull(schema.items.taxesRow));
          for (const o of others) {
            if (o.taxesRow != null && o.taxesRow >= target) {
              await db
                .update(schema.items)
                .set({ taxesRow: o.taxesRow + 1 })
                .where(eq(schema.items.id, o.id));
            }
          }
          const mRows = await db
            .select()
            .from(schema.taxesSheetRows)
            .orderBy(desc(schema.taxesSheetRows.row));
          for (const m of mRows) {
            if (m.row >= target) {
              await db
                .update(schema.taxesSheetRows)
                .set({ row: m.row + 1 })
                .where(eq(schema.taxesSheetRows.id, m.id));
            }
          }
        }
        try {
          await ctx.executePrivileged(Privileged.writeTaxesListingsValues, {
            spreadsheetId: TAXES_SPREADSHEET_ID,
            range: `Listings!A${target}:AF${target}`,
            valuesJson: JSON.stringify([
              itemToSheetValues(item, effectiveBundleName(item, bundleTitles)),
            ]),
          });
        } catch (e) {
          result.skipped.push({
            itemRef: item.ref,
            name: idSummary(item),
            reason: `The write to the spreadsheet failed. ${errDetail(e)}`,
          });
          continue;
        }
        void inserted;
        // The row is on the sheet from here: record its number straight
        // away so the item can never be written twice. No taxesSyncedAt
        // — that timestamp is the sync matcher's alone, so a written
        // row is never mistaken for a matcher-recorded one.
        await db
          .update(schema.items)
          .set({ taxesRow: target })
          .where(eq(schema.items.id, item.id));
        grid.set(
          target,
          itemToSheetValues(item, effectiveBundleName(item, bundleTitles)).map(
            (v) => (v == null ? "" : String(v)),
          ),
        );
        // If the new row generated no copy of its own, copy the template
        // row's formulas onto it (retargeted) — same fallback as the
        // single-item write.
        const firstCells = await readRowCells(target);
        if (
          (firstCells[11] ?? "").trim() === "" &&
          templateFormulas.size > 0 &&
          templateRow >= 2 &&
          templateRow !== target
        ) {
          const formulaRow: (string | number | boolean | null)[] = Array.from(
            { length: 32 },
            () => null,
          );
          let any = false;
          for (const col of FORMULA_COLUMNS) {
            const f = templateFormulas.get(col);
            if (f) {
              formulaRow[col] = retargetFormula(f, templateRow, target);
              any = true;
            }
          }
          if (any) {
            try {
              await ctx.executePrivileged(
                Privileged.writeTaxesListingsValues,
                {
                  spreadsheetId: TAXES_SPREADSHEET_ID,
                  range: `Listings!A${target}:AF${target}`,
                  valuesJson: JSON.stringify([formulaRow]),
                },
              );
            } catch {
              // The row is still written and recorded; its copy can be
              // pulled in by the next spreadsheet update instead.
            }
          }
        }
        await pullBackCopy(item, target);
        await logItemEvent(
          ctx,
          item.id,
          "written_to_spreadsheet",
          `Written to the Taxes spreadsheet (Listings row ${target}) by "Update to spreadsheet" after ID + price approval — the sheet generated its eBay and Vinted titles and descriptions, which were pulled back into the app.`,
        );
        await syncDraftQueue(ctx, item.id);
        result.written.push({
          itemRef: item.ref,
          name: idSummary(item),
          taxesRow: target,
        });
      }

      ctx.invalidateQueries();
      return result;
    },
  }),

  syncTaxesSheet: defineAction({
    description:
      "Updates the app's mirror of the Taxes spreadsheet: reads the whole Listings tab of Josh's Taxes workbook directly (via the Google Sheets CLI on the host — read-only, nothing is written to the spreadsheet), stores every item row in the app so Josh can see everything on his spreadsheet, and records the spreadsheet row number for any app item that has actually been listed or sold and matches a row exactly (wording, listed price and listed date all agreeing). Items that have never been listed are never matched — they cannot be on the spreadsheet. For every item already linked to a spreadsheet row (matched, imported from the sheet, written to it, or recorded by Josh), the row's listing and sale details — listed date and price, eBay/Vinted flags, sold flag, sold price, sold date, sold on, shipping, protection and VAT — are brought into the app item, so a sale Josh records on the spreadsheet shows on the item (and moves it to Sold); blank sheet cells never clear app values and identity fields are never overwritten. The sheet's Total line and any unnamed rows are not items and are never pulled out; any that an earlier sync brought in are removed as part of the save. Returns the update's status; a read that fails or finds no rows is reported as a failure, not a success.",
    request: z.object({}),
    response: refreshStatusSchema,
    privileged: [Privileged.readTaxesListings],
    async handler(ctx) {
      return await refreshData(ctx, "taxes-sheet", {
        label: "Taxes spreadsheet",
        timeoutMs: 150_000,
        // An update only counts as having pulled anything when it
        // actually delivers rows. A read that delivers none is recorded
        // as a failed update, so the app says so instead of showing a
        // successful update that pulled nothing.
        isEmpty: (d) => d.rows.length === 0,
        fetch: async () => {
          const { json } = await ctx.executePrivileged(
            Privileged.readTaxesListings,
            {
              spreadsheetId: TAXES_SPREADSHEET_ID,
              range: "Listings!A1:AF2000",
            },
          );
          const rows = parseTaxesSheetValues(json);
          const db = ctx.db<typeof schema>();
          const allItems = await db
            .select()
            .from(schema.items)
            .orderBy(asc(schema.items.id));
          return { rows, matches: matchTaxesSheetRows(allItems, rows) };
        },
        save: async (data) => {
          await saveTaxesSyncResult(ctx, data.rows, data.matches);
        },
      });
    },
  }),

  applyTaxesSync: defineAction({
    description:
      "Legacy save endpoint for a background-task Taxes spreadsheet report (the app's Update button no longer starts a background task — syncTaxesSheet reads the sheet directly — but a report already in flight can still land here): stores the reported Listings rows as the app's mirror of the spreadsheet (replacing the previous mirror), and for each app item the report matched to a Listings row, records that spreadsheet row number against the item (with a sync timestamp and an audit-trail entry when the row changes). New matches for items that have never been listed and never sold are refused — the matcher can't tell them apart from an older listing of the same item — and a matcher-recorded row on a still-unlisted, unsold item is cleared only when the spreadsheet row itself contradicts the link (the row shows a listing or sale the item never had, or the wording/pricing differs); an unlisted, unsold row that agrees with the item is consistent with the item simply not being listed yet, so the link stands, and links for items imported from a sheet row are restored from their audit trail. A row Josh recorded himself, imported from the sheet, or wrote to the sheet (none of which carry the matcher's timestamp) is never cleared. Items linked to a row also pick up that row's listing and sale details (listed date/price, platform flags, sold flag, sold price/date, sold on, shipping, protection, VAT) — the sale Josh records on the spreadsheet lands on the app item — and the sheet-generated eBay/Vinted titles and descriptions are pulled back onto the item when its own wording is blank or still the wording the sheet last showed. The rows normally arrive as sheetValuesBase64 — the raw JSON of the Sheets values read, passed as a file so no cell is retyped; rows listed directly in the report are accepted as a fallback. A report that delivers no rows at all is recorded as a failed sync, not a successful one. Nothing is written to the spreadsheet itself.",
    request: z.object({
      sheetValuesBase64: z.string().max(20000000).nullable().optional(),
      rows: z
        .array(
          z.object({
            row: z.number().int().min(2).max(100000),
            item: z.string().max(2000).nullable().optional(),
            manufacturer: z.string().max(2000).nullable().optional(),
            brand: z.string().max(2000).nullable().optional(),
            character: z.string().max(2000).nullable().optional(),
            series: z.string().max(2000).nullable().optional(),
            year: z.string().max(200).nullable().optional(),
            accessories: z.string().max(2000).nullable().optional(),
            packaging: z.string().max(2000).nullable().optional(),
            condition: z.string().max(2000).nullable().optional(),
            conditionNotes: z.string().max(8000).nullable().optional(),
            additionalComments: z.string().max(8000).nullable().optional(),
            ebayTitle: z.string().max(2000).nullable().optional(),
            ebayDescription: z.string().max(8000).nullable().optional(),
            vintedTitle: z.string().max(2000).nullable().optional(),
            vintedDescription: z.string().max(8000).nullable().optional(),
            description: z.string().max(8000).nullable().optional(),
            listedDate: z.string().max(200).nullable().optional(),
            daysSinceListing: z.string().max(200).nullable().optional(),
            onEbay: z.string().max(200).nullable().optional(),
            onVinted: z.string().max(200).nullable().optional(),
            listedPrice: z.string().max(200).nullable().optional(),
            sold: z.string().max(200).nullable().optional(),
            soldPrice: z.string().max(200).nullable().optional(),
            soldDate: z.string().max(200).nullable().optional(),
            shippingCosts: z.string().max(200).nullable().optional(),
            protection: z.string().max(200).nullable().optional(),
            vat: z.string().max(200).nullable().optional(),
            total: z.string().max(200).nullable().optional(),
            soldOn: z.string().max(2000).nullable().optional(),
            moneyReceivedDate: z.string().max(200).nullable().optional(),
            bundleName: z.string().max(2000).nullable().optional(),
            invoice: z.string().max(2000).nullable().optional(),
          }),
        )
        .max(5000)
        .default([]),
      matches: z
        .array(
          z.object({
            itemRef: z.string().min(1).max(40),
            taxesRow: z.number().int().min(2).max(100000),
          }),
        )
        .max(2000),
      sheetRowsSeen: z.number().int().min(0).max(100000),
    }),
    response: refreshStatusSchema,
    async handler(ctx, args) {
      return await finishBackgroundRefresh(ctx, "taxes-sheet", {
        data: args,
        label: "Taxes spreadsheet",
        // A sync only counts as having pulled anything when it actually
        // delivers rows — via the sheet file, or listed in the report.
        // A report that claims to have seen rows but delivers none (the
        // failure mode that left the mirror silently empty) is recorded
        // as a failed sync, so the app says so instead of showing a
        // successful sync that pulled nothing.
        isEmpty: (d) => taxesSyncRows(d).length === 0,
        save: async (data) => {
          await saveTaxesSyncResult(ctx, taxesSyncRows(data), data.matches);
        },
      });
    },
  }),

  taxesSyncStatus: defineAction({
    description:
      "Reports the state of the Taxes spreadsheet sync: when it last saved a result, whether a sync is running now, and why the last one failed if it did.",
    request: z.object({}),
    response: refreshStatusSchema,
    async handler(ctx) {
      return await refreshStatus(ctx, "taxes-sheet");
    },
  }),

  listTaxesSheetRows: defineAction({
    description:
      "Returns the app's mirror of the Taxes spreadsheet's Listings tab: every row stored by the last successful sync, in sheet order, with the app item each row was matched to (if any), when the mirror was taken, and each row's stock stage — sold rows in Sold, unsold rows with a listed date in Uploaded, everything else in Bought — so the spreadsheet view can split the mirror by tab.",
    request: z.object({}),
    response: z.object({
      syncedAt: z.string().nullable(),
      rows: z.array(
        z.object({
          row: z.number(),
          stage: z.enum(["bought", "uploaded", "sold"]),
          itemRef: z.string().nullable(),
          item: z.string().nullable(),
          manufacturer: z.string().nullable(),
          brand: z.string().nullable(),
          character: z.string().nullable(),
          series: z.string().nullable(),
          year: z.string().nullable(),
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
          daysSinceListing: z.string().nullable(),
          onEbay: z.string().nullable(),
          onVinted: z.string().nullable(),
          listedPrice: z.string().nullable(),
          sold: z.string().nullable(),
          soldPrice: z.string().nullable(),
          soldDate: z.string().nullable(),
          shippingCosts: z.string().nullable(),
          protection: z.string().nullable(),
          vat: z.string().nullable(),
          total: z.string().nullable(),
          soldOn: z.string().nullable(),
          moneyReceivedDate: z.string().nullable(),
          bundleName: z.string().nullable(),
          invoice: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const stored = await db
        .select()
        .from(schema.taxesSheetRows)
        .orderBy(asc(schema.taxesSheetRows.row));
      // The Total line and unnamed rows are not items and are never
      // shown, even if an older mirror still holds them.
      const rows = stored.filter((r) => !isSpreadsheetNonItem(r.item));
      return {
        syncedAt:
          rows.length > 0
            ? (rows[0]?.syncedAt.toISOString() ?? null)
            : null,
        rows: rows.map((r) => ({
          row: r.row,
          stage: deriveSheetRowStage(r),
          itemRef: r.itemRef,
          item: r.item,
          manufacturer: r.manufacturer,
          brand: r.brand,
          character: r.character,
          series: r.series,
          year: r.year,
          accessories: r.accessories,
          packaging: r.packaging,
          condition: r.condition,
          conditionNotes: r.conditionNotes,
          additionalComments: r.additionalComments,
          ebayTitle: r.ebayTitle,
          ebayDescription: r.ebayDescription,
          vintedTitle: r.vintedTitle,
          vintedDescription: r.vintedDescription,
          description: r.description,
          listedDate: r.listedDate,
          daysSinceListing: r.daysSinceListing,
          onEbay: r.onEbay,
          onVinted: r.onVinted,
          listedPrice: r.listedPrice,
          sold: r.sold,
          soldPrice: r.soldPrice,
          soldDate: r.soldDate,
          shippingCosts: r.shippingCosts,
          protection: r.protection,
          vat: r.vat,
          total: r.total,
          soldOn: r.soldOn,
          moneyReceivedDate: r.moneyReceivedDate,
          bundleName: r.bundleName,
          invoice: r.invoice,
        })),
      };
    },
  }),

  importSheetRow: defineAction({
    description:
      "Brings one row of the Taxes spreadsheet's Listings tab into the app as an item, so it can be edited in the spreadsheet view (and everywhere else in the app) and its changes pushed back to that sheet row by 'Update to spreadsheet'. The row's own columns are copied onto the new item — prices and dates parsed from the sheet's display text, the sheet's own eBay/Vinted titles and descriptions kept as the item's copy (marked as the sheet's wording, never auto-regenerated over) — the item lands in the stock tab the row belongs to (sold → Sold, listed but unsold → Uploaded, otherwise Bought) with a matching listed state, and its Taxes row number is recorded so it stays linked to that row and is never written as a new row. The spreadsheet mirror row is linked to the new item in the same step. Refuses when the row isn't in the app's copy of the sheet, or when a row is already linked to an app item. Nothing is written to the spreadsheet itself.",
    request: z.object({ row: z.number().int().min(2).max(100000) }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      itemId: z.number().nullable(),
      itemRef: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const res = await importOneSheetRow(ctx, args.row);
      if (res.ok) ctx.invalidateQueries();
      return res;
    },
  }),

  importAllSheetRows: defineAction({
    description:
      "Brings EVERY row of the Taxes spreadsheet's Listings tab that isn't in the app yet into the app as an item — the bulk version of importSheetRow, run when Josh presses 'Add everything to the app'. Each row is imported exactly as the single-row import does it: its own columns copied onto a new item (prices and dates parsed from the sheet's display text, the sheet's eBay/Vinted titles and descriptions kept as the item's copy and never auto-regenerated over), landing in the stock tab the row belongs to (sold → Sold, listed but unsold → Uploaded, otherwise Bought) with a matching listed state, and its Taxes row number recorded so it stays linked to that row and is never written as a new row. Rows already in the app are skipped, so running it again adds nothing. Returns how many rows were added and how many were already in the app, with the added count split by tab. Nothing is written to the spreadsheet itself.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      added: z.number(),
      alreadyInApp: z.number(),
      addedByStage: z.object({
        bought: z.number(),
        uploaded: z.number(),
        sold: z.number(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const mirrorRows = await db
        .select()
        .from(schema.taxesSheetRows)
        .orderBy(asc(schema.taxesSheetRows.row));
      if (mirrorRows.length === 0) {
        return {
          ok: false,
          error:
            "The app doesn't have a copy of your spreadsheet yet — tap \"Update from the Taxes spreadsheet\" first, then try again.",
          added: 0,
          alreadyInApp: 0,
          addedByStage: { bought: 0, uploaded: 0, sold: 0 },
        };
      }
      let added = 0;
      let alreadyInApp = 0;
      const addedByStage = { bought: 0, uploaded: 0, sold: 0 };
      for (const m of mirrorRows) {
        // The Total line and unnamed rows are not items — never
        // brought in, and not counted either way.
        if (isSpreadsheetNonItem(m.item)) continue;
        if (m.itemRef != null) {
          alreadyInApp += 1;
          continue;
        }
        const res = await importOneSheetRow(ctx, m.row);
        if (res.ok) {
          added += 1;
          addedByStage[deriveSheetRowStage(m)] += 1;
        } else {
          // Already linked to an item by its Taxes row number (the
          // mirror just hasn't caught up), or a genuine failure — count
          // it as already in the app only when a link exists; otherwise
          // leave it uncounted so the numbers stay honest.
          const linked = await db
            .select({ id: schema.items.id })
            .from(schema.items)
            .where(eq(schema.items.taxesRow, m.row))
            .limit(1);
          if (linked.length > 0) alreadyInApp += 1;
        }
      }
      if (added > 0) ctx.invalidateQueries();
      return { ok: true, error: null, added, alreadyInApp, addedByStage };
    },
  }),

  removeSpreadsheetNonItemRows: defineAction({
    description:
      "One-off clean-up (also run inside every spreadsheet update): removes the Taxes spreadsheet's non-item lines from the app — the Total line and any unnamed rows — deleting their mirror rows and any app item that was imported from one of those lines (with its photos and audit trail). Real items are never touched: an item is only removed when its name is blank or 'Total' AND it carries a Taxes row link to such a line. Nothing is written to the spreadsheet. Safe to run again — a second run removes nothing.",
    request: z.object({}),
    response: z.object({
      ok: z.literal(true),
      removedItems: z.number(),
      removedMirrorRows: z.number(),
    }),
    async handler(ctx): Promise<{
      ok: true;
      removedItems: number;
      removedMirrorRows: number;
    }> {
      const res = await removeSpreadsheetNonItemRows(ctx);
      return { ok: true as const, ...res };
    },
  }),

  relinkSheetImportedItems: defineAction({
    description:
      "Restores the Taxes spreadsheet link for items that were added to the app FROM a Listings row but lost the link to an earlier sheet update's false-match clearing — the bug that left them showing in BOTH spreadsheet sections at once (their row under 'Already on spreadsheet', themselves under 'to be uploaded'). An item is only re-linked to the exact row its own audit trail says it was imported from, when that row is in the app's copy of the sheet, is claimed by no other item, and the wording still corresponds; items that were never imported from the sheet are untouched, so genuinely unlisted stock (the Transformers lot) stays unlinked. The same restore runs inside every spreadsheet update, so this action is the one-off repair for links already lost. Nothing is written to the spreadsheet. Safe to run again — a second run re-links nothing.",
    request: z.object({}),
    response: relinkResponse,
    async handler(ctx): Promise<z.infer<typeof relinkResponse>> {
      const db = ctx.db<typeof schema>();
      const mirrorRows = await db.select().from(schema.taxesSheetRows);
      const relinked = await relinkImportedSheetItems(ctx, mirrorRows);
      return { ok: true as const, relinked: relinked.length, relinkedItems: relinked };
    },
  }),

  checkItemsFromPhotos: defineAction({
    description:
      "Checks selected items against photos Josh uploads: a vision model looks at the photos and, for each selected item, reports whether the item in the photos matches its current identification, looks like something different (with the identification the photos support — character, series, manufacturer, brand, year — and a confidence), isn't visible, or can't be told from the photos. Variant-level caution is built in: an exact series/variant the photos don't prove comes back low-confidence rather than guessed. The check changes nothing by itself — no approval is set or cleared and no field is overwritten; each result is recorded on the item's audit trail, and Josh applies a suggested identification himself from the results if he agrees. Uploaded photos are kept: saved to the bundle's photo pool when every selected item is in the same bundle, or attached to the item when only one is selected.",
    request: z.object({
      itemIds: z.array(z.number().int().positive()).min(1).max(50),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(20000000),
            mimeType: z.string().max(100),
          }),
        )
        .min(1)
        .max(6),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      photosSaved: z.number(),
      photosNote: z.string().nullable(),
      results: z.array(
        z.object({
          itemId: z.number(),
          itemRef: z.string().nullable(),
          name: z.string(),
          verdict: z.enum(["matches", "different", "not_visible", "unclear"]),
          identifiedCharacter: z.string().nullable(),
          identifiedSeries: z.string().nullable(),
          identifiedManufacturer: z.string().nullable(),
          identifiedBrand: z.string().nullable(),
          identifiedYear: z.number().nullable(),
          confidence: z.enum(["high", "medium", "low", "uncertain"]),
          notes: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({
        ok: false,
        error,
        photosSaved: 0,
        photosNote: null,
        results: [],
      });
      for (const img of args.images) {
        if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
          return fail(
            "The check needs JPEG or PNG photos — one of the uploads is a different format. Re-export it as a JPEG and try again.",
          );
        }
      }
      const db = ctx.db<typeof schema>();
      const items = await db
        .select()
        .from(schema.items)
        .where(inArray(schema.items.id, args.itemIds));
      const ordered = args.itemIds
        .map((id) => items.find((i) => i.id === id))
        .filter((i) => i != null);
      if (ordered.length === 0) {
        return fail("None of the selected items could be found — try again.");
      }
      const itemList = ordered
        .map((it) => {
          const id = idSummary(it);
          const extras = [
            it.accessories ? `accessories: ${it.accessories}` : "",
            it.packaging ? `packaging: ${it.packaging}` : "",
            it.condition ? `condition: ${it.condition}` : "",
          ]
            .filter((p) => p !== "")
            .join("; ");
          return `- ${it.ref ?? `item ${it.id}`}: current identification "${id}"${extras ? ` (${extras})` : ""}`;
        })
        .join("\n");
      const prompt = `You are checking collectible toys and figures (Transformers, wrestling figures, Power Rangers, Funko Pop, and similar) in the attached photos against a list of inventory items, for a reseller who needs the identification to be right before he lists them.

Items to check:
${itemList}

For EACH item, look at the photos and give one verdict:
- "matches": the photos show this item and it matches its current identification.
- "different": the photos show this item but it is actually something else — give the identification the photos support (character, series/toyline, manufacturer, brand, year where the photos support them; leave a field null when the photos don't show it).
- "not_visible": the item cannot be seen in the photos at all.
- "unclear": something like it may be there, but the photos don't show enough detail to be sure.

Variant accuracy matters a lot: the same character from a different toyline, series or year can be worth a very different amount, so never claim an exact series or variant the photos don't prove. Where the exact variant can't be told from the photos, say so in the notes, name what would settle it (markings, packaging, accessories), and keep the confidence low or uncertain. In the notes, briefly say what in the photos supports the verdict.

Return one result per item, keyed by its FLIP reference exactly as listed.`;
      const checkSchema = z.object({
        results: z.array(
          z.object({
            itemRef: z.string(),
            verdict: z.enum(["matches", "different", "not_visible", "unclear"]),
            character: z.string().nullable(),
            series: z.string().nullable(),
            manufacturer: z.string().nullable(),
            brand: z.string().nullable(),
            year: z.number().int().min(1900).max(2100).nullable(),
            confidence: z.enum(["high", "medium", "low", "uncertain"]),
            notes: z.string(),
          }),
        ),
      });
      const found = await ctx.inference.complete(prompt, {
        schema: checkSchema,
        images: args.images.map((img, i) => ({
          dataBase64: img.dataBase64,
          mimeType: img.mimeType as "image/jpeg" | "image/png",
          caption: `Uploaded photo ${i + 1} of ${args.images.length}`,
        })),
        timeout_secs: 180,
      });
      const byRef = new Map<string, (typeof found.results)[number]>();
      for (const r of found.results) {
        if (!byRef.has(r.itemRef)) byRef.set(r.itemRef, r);
      }
      // Keep the uploaded photos: to the shared bundle's pool when all
      // selected items are in one bundle, onto the item when only one
      // is selected; otherwise they aren't kept (the results still are,
      // in the response and on each item's audit trail).
      let photosSaved = 0;
      let photosNote: string | null = null;
      const bundleIds = new Set(ordered.map((i) => i.bundleId ?? 0));
      const sharedBundleId =
        bundleIds.size === 1 ? (ordered[0]?.bundleId ?? null) : null;
      if (sharedBundleId != null || ordered.length === 1) {
        for (const [i, img] of args.images.entries()) {
          const key = `photos/${Date.now()}-check-${i}-${Math.random().toString(36).slice(2, 8)}`;
          await ctx.blobs.put(key, Buffer.from(img.dataBase64, "base64"), {
            contentType: img.mimeType,
          });
          await db.insert(schema.photos).values({
            bundleId: sharedBundleId,
            itemId: sharedBundleId == null ? (ordered[0]?.id ?? null) : null,
            blobKey: key,
            contentType: img.mimeType,
          });
          photosSaved += 1;
        }
        photosNote =
          sharedBundleId != null
            ? "The photos were saved to the bundle's photo pool."
            : "The photos were saved on the item.";
        if (sharedBundleId == null && ordered[0]) {
          await syncDraftQueue(ctx, ordered[0].id);
        }
      }
      const results = [];
      for (const it of ordered) {
        const r = it.ref != null ? byRef.get(it.ref) : undefined;
        const result = {
          itemId: it.id,
          itemRef: it.ref,
          name: idSummary(it),
          verdict: r?.verdict ?? ("unclear" as const),
          identifiedCharacter: r?.character ?? null,
          identifiedSeries: r?.series ?? null,
          identifiedManufacturer: r?.manufacturer ?? null,
          identifiedBrand: r?.brand ?? null,
          identifiedYear: r?.year ?? null,
          confidence: r?.confidence ?? ("uncertain" as const),
          notes:
            r?.notes ?? "The check didn't return a result for this item.",
        };
        results.push(result);
        const verdictText =
          result.verdict === "matches"
            ? "matches its current identification"
            : result.verdict === "different"
              ? `looks different — the photos suggest ${[result.identifiedCharacter, result.identifiedSeries].filter((p) => p != null && p !== "").join(" — ") || "a different identification"}`
              : result.verdict === "not_visible"
                ? "wasn't visible in the uploaded photos"
                : "couldn't be told from the uploaded photos";
        await logItemEvent(
          ctx,
          it.id,
          "image_checked",
          `Checked from ${args.images.length} uploaded photo${args.images.length === 1 ? "" : "s"}: ${verdictText} (confidence: ${result.confidence}). ${result.notes} Nothing was changed or approved automatically.`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true, error: null, photosSaved, photosNote, results };
    },
  }),

  getEbaySettings: defineAction({
    description:
      "Returns the eBay sync settings Josh can see: the V27 eBay backend URL (defaulting to his Netlify backend), whether an API key is saved (never the key itself — it stays server-side), and when the last eBay check ran and what it found.",
    request: z.object({}),
    response: z.object({
      backendUrl: z.string(),
      apiKeySaved: z.boolean(),
      lastSyncAt: z.string().nullable(),
      lastSyncSummary: z.string().nullable(),
    }),
    async handler(ctx) {
      const settings = await ebaySettings(ctx);
      let lastSyncAt: string | null = null;
      let lastSyncSummary: string | null = null;
      const raw = await getAppSetting(ctx, EBAY_LAST_SYNC_KEY);
      if (raw) {
        try {
          const parsed = asRecord(JSON.parse(raw));
          lastSyncAt = strField(parsed, "at");
          lastSyncSummary = strField(parsed, "summary");
        } catch {
          // A garbled stored summary is not worth failing the settings
          // read over — the next successful check rewrites it.
        }
      }
      return {
        backendUrl: settings.baseUrl,
        apiKeySaved: settings.apiKey != null,
        lastSyncAt,
        lastSyncSummary,
      };
    },
  }),

  saveEbaySettings: defineAction({
    description:
      "Saves the eBay sync settings Josh enters in the app: the V27 eBay backend URL and, when he types one, its API key (stored server-side only, never returned to the client or logged; leaving the key field blank keeps the saved key, and clearApiKey removes it). The URL must be an https address.",
    request: z.object({
      backendUrl: z.string().trim().max(500),
      apiKey: z.string().max(500).nullable().optional(),
      clearApiKey: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      backendUrl: z.string(),
      apiKeySaved: z.boolean(),
    }),
    async handler(ctx, args) {
      const fail = async (error: string) => {
        const s = await ebaySettings(ctx);
        return {
          ok: false,
          error,
          backendUrl: s.baseUrl,
          apiKeySaved: s.apiKey != null,
        };
      };
      const urlText = args.backendUrl.trim();
      if (urlText === "") {
        return await fail(
          "Enter the backend URL — the Netlify site address of the V27 eBay backend.",
        );
      }
      let parsed: URL | null = null;
      try {
        parsed = new URL(urlText);
      } catch {
        parsed = null;
      }
      if (!parsed) {
        return await fail(
          "That backend URL doesn't look like a web address — it should start with https://.",
        );
      }
      if (parsed.protocol !== "https:") {
        return await fail(
          "The backend URL must start with https:// — the API key travels with every call, so it has to be a secure address.",
        );
      }
      await setAppSetting(
        ctx,
        EBAY_BACKEND_URL_KEY,
        urlText.replace(/\/+$/, ""),
      );
      if (args.clearApiKey) {
        await setAppSetting(ctx, EBAY_API_KEY_KEY, null);
      } else if (args.apiKey != null && args.apiKey.trim() !== "") {
        await setAppSetting(ctx, EBAY_API_KEY_KEY, args.apiKey.trim());
      }
      const s = await ebaySettings(ctx);
      return {
        ok: true,
        error: null,
        backendUrl: s.baseUrl,
        apiKeySaved: s.apiKey != null,
      };
    },
  }),

  testEbayConnection: defineAction({
    description:
      "Tests the saved eBay sync settings by calling the V27 backend's health action with the saved API key. Read-only; reports the backend's own refusal (wrong key, origin not allowed, rate limit) in words when it fails.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
    }),
    privileged: [Privileged.callEbayBackend],
    async handler(ctx) {
      const settings = await ebaySettings(ctx);
      const r = await callEbayBackend(ctx, settings, "health", 1, 0);
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, error: null };
    },
  }),

  syncEbay: defineAction({
    description:
      "Checks eBay for changes, read-only, through Josh's V27 backend: pulls every live listing (one backend call — the backend enumerates inventory SKUs and reads offers per SKU, merged with the Trading API's active listings, because eBay's offers call cannot list all offers without a SKU) and every order line, matches them to app items (by recorded eBay listing ID, by the listing SKU being the item's FLIP- reference, or by title plus the price agreeing — for an auction order, title agreement plus the item already being live; a title alone never matches), and stores each confident match as a proposal for Josh to approve — live listings propose marking the item live on eBay and moving it to Uploaded, ended listings propose marking the listing ended, orders propose recording the sale and moving the item to Sold. If one half of the check fails (live listings or orders) the other half still runs and its proposals are still made; the failure is reported in the response's warning field, and the whole check only fails when both halves fail or no API key is saved. A backend that rejects the listings action as not allowed is the older backend build still deployed — the warning says it needs redeploying with the updated zip; the saved API key is never asked for again. Nothing on any item changes during the check itself, nothing is written to eBay, and eBay listings/orders with no confident match are only counted, never guessed at. Dismissed or already-applied proposals are not proposed again.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      warning: z.string().nullable(),
      listingsSeen: z.number(),
      ordersSeen: z.number(),
      newProposals: z.number(),
      alreadyRecorded: z.number(),
      unmatchedListings: z.number(),
      unmatchedOrders: z.number(),
    }),
    privileged: [Privileged.callEbayBackend],
    async handler(ctx) {
      const empty = {
        listingsSeen: 0,
        ordersSeen: 0,
        newProposals: 0,
        alreadyRecorded: 0,
        unmatchedListings: 0,
        unmatchedOrders: 0,
      };
      const settings = await ebaySettings(ctx);
      if (!settings.apiKey) {
        return {
          ok: false,
          error:
            "No eBay backend API key is saved in the app yet — add it in the eBay sync settings below, then check eBay again.",
          warning: null,
          ...empty,
        };
      }
      // The two halves are independent: a listings failure must not
      // cost the order proposals, and vice versa. Only both failing
      // (or no key, above) fails the check outright.
      const listingsRes = await fetchEbayListings(ctx, settings);
      const ordersRes = await fetchAllEbayOrderLines(ctx, settings);
      if (!listingsRes.ok && !ordersRes.ok) {
        const listingsPart =
          listingsRes.code === "action_not_allowed"
            ? "Live listings: the V27 eBay backend needs redeploying with the updated zip before it can check live listings (the copy running now doesn't know how to list them) — your saved API key is fine as it is."
            : `Live listings: ${listingsRes.error}`;
        return {
          ok: false,
          error: `${listingsPart} Orders: ${ordersRes.error}`,
          warning: null,
          ...empty,
        };
      }
      const warnings: string[] = [];
      if (listingsRes.ok) {
        for (const w of listingsRes.warnings) warnings.push(w);
      } else if (listingsRes.code === "action_not_allowed") {
        // The deployed backend predates the listings action: it only
        // knows the old offers call, which eBay rejects. Plain-words
        // explanation, and no suggestion the key is at fault — the
        // saved key stays exactly as it is.
        warnings.push(
          "Live listings couldn't be checked: the V27 eBay backend needs redeploying with the updated zip before it can check live listings (the copy running now doesn't know how to list them). Orders were still checked below. Your saved API key is fine as it is — you don't need to re-enter it.",
        );
      } else {
        warnings.push(
          `Live listings couldn't be checked: ${listingsRes.error} Orders were still checked below.`,
        );
      }
      if (!ordersRes.ok) {
        warnings.push(
          `Orders couldn't be checked: ${ordersRes.error} Live listings were still checked below.`,
        );
      }
      const warning = warnings.length > 0 ? warnings.join(" ") : null;
      const offers = listingsRes.ok ? listingsRes.offers : [];
      const orderLines = ordersRes.ok ? ordersRes.lines : [];

      const db = ctx.db<typeof schema>();
      const allItems = await db
        .select()
        .from(schema.items)
        .orderBy(asc(schema.items.id));
      const items = allItems.filter((i) => !i.dropped);
      const existing = await db.select().from(schema.ebayProposals);
      const existingKeys = new Set(
        existing.map((p) =>
          ebayProposalKey(p.kind, p.ebayListingId, p.ebayOrderId, p.itemId),
        ),
      );
      const claimed = new Set<number>();
      const inserts: (typeof schema.ebayProposals.$inferInsert)[] = [];
      let alreadyRecorded = 0;
      let unmatchedListings = 0;
      let unmatchedOrders = 0;

      const propose = (
        values: typeof schema.ebayProposals.$inferInsert,
      ): boolean => {
        const key = ebayProposalKey(
          values.kind,
          values.ebayListingId ?? null,
          values.ebayOrderId ?? null,
          values.itemId ?? null,
        );
        if (existingKeys.has(key)) return false;
        existingKeys.add(key);
        inserts.push(values);
        if (values.itemId != null) claimed.add(values.itemId);
        return true;
      };

      // Live listings inform the Uploaded/live state. Only PUBLISHED
      // listings say anything: an unpublished offer is a draft, and
      // drafts are deliberately outside this read-only sync (the
      // backend already counts them as excluded rather than returning
      // them). "Ended" is only ever read off an explicit non-ACTIVE
      // listing status — a listing missing from this response proves
      // nothing, because the read can be partial.
      for (const offer of offers) {
        if (offer.status !== "PUBLISHED") continue;
        const ended =
          offer.listingStatus != null && offer.listingStatus !== "ACTIVE";
        let item: ItemRow | undefined;
        let basis: EbayMatchBasis | null = null;
        const offerListingId = offer.listingId ?? offer.legacyItemId;
        if (offerListingId) {
          item = items.find(
            (i) => i.ebayListingId != null && i.ebayListingId === offerListingId,
          );
          if (item) basis = "listing_id";
        }
        if (!item && offer.sku) {
          item = items.find((i) => i.ref != null && i.ref === offer.sku);
          if (item) basis = "sku";
        }
        if (!item && offer.title) {
          // Title AND price, exactly as for orders: the normalised
          // title must be one of the item's own titles and the price
          // must agree to the penny, and exactly one item may fit —
          // otherwise it's a guess and the listing is left alone.
          const key = normaliseEbayTitle(offer.title);
          const titled = items.filter((i) => itemEbayTitleKeys(i).has(key));
          const priced = titled.filter((i) => {
            const p = effectivePrice(i);
            return (
              p != null &&
              offer.price != null &&
              Math.abs(p - offer.price) < 0.005
            );
          });
          if (priced.length === 1) {
            item = priced[0];
            basis = "title_price";
          }
        }
        if (!item || !basis) {
          unmatchedListings += 1;
          continue;
        }
        if (claimed.has(item.id)) continue;
        // A listing ID recorded on the item that contradicts the
        // offer's own ID means this is a different listing (e.g. a
        // relist) — don't guess.
        if (
          offerListingId &&
          item.ebayListingId != null &&
          basis !== "listing_id" &&
          item.ebayListingId !== offerListingId
        ) {
          continue;
        }
        const listingId = offerListingId ?? item.ebayListingId;
        const listingLabel = listingId ? `listing ${listingId}` : "this listing";
        if (!ended) {
          if (item.sold) continue;
          if (
            item.listedState === "live" &&
            item.onEbay &&
            item.ebayListingId === listingId
          ) {
            alreadyRecorded += 1;
            continue;
          }
          const appPrice = effectivePrice(item);
          const priceNote =
            offer.price == null
              ? ""
              : appPrice == null
                ? ` and sets the listed price to ${gbpText(offer.price)} (none is recorded in the app)`
                : Math.abs(appPrice - offer.price) >= 0.005
                  ? ` and sets the listed price to ${gbpText(offer.price)} (it's ${gbpText(appPrice)} in the app)`
                  : "";
          const dateNote =
            item.listedDate == null && offer.startDate
              ? ` and records the listed date as ${offer.startDate}`
              : "";
          propose({
            kind: "offer_live",
            itemId: item.id,
            itemRef: item.ref,
            ebayListingId: listingId,
            ebayOrderId: null,
            ebayTitle: offer.title ?? item.ebayTitle,
            ebayPrice: offer.price,
            ebaySku: offer.sku,
            matchBasis: basis,
            detail: `eBay shows ${listingLabel} live at ${gbpText(offer.price)}. Approving marks this item live on eBay in the app, records the eBay listing ID${priceNote}${dateNote} and moves it to Uploaded. Matched because ${EBAY_BASIS_TEXT[basis]}.`,
            changes: JSON.stringify({
              listedPrice: offer.price,
              listedDate: offer.startDate,
            }),
          });
        } else {
          if (item.listedState !== "live") continue;
          propose({
            kind: "offer_ended",
            itemId: item.id,
            itemRef: item.ref,
            ebayListingId: listingId,
            ebayOrderId: null,
            ebayTitle: offer.title ?? item.ebayTitle,
            ebayPrice: offer.price,
            ebaySku: offer.sku,
            matchBasis: basis,
            detail: `eBay ${listingLabel} is no longer live (eBay listing status: ${offer.listingStatus}). Approving marks this item's eBay listing as ended in the app. Matched because ${EBAY_BASIS_TEXT[basis]}.`,
            changes: null,
          });
        }
      }

      // Orders inform the Sold state.
      for (const line of orderLines) {
        let item: ItemRow | undefined;
        let basis: EbayMatchBasis | null = null;
        const lineListingId = line.listingId ?? line.legacyItemId;
        if (lineListingId) {
          item = items.find(
            (i) => i.ebayListingId != null && i.ebayListingId === lineListingId,
          );
          if (item) basis = "listing_id";
        }
        if (!item && line.sku) {
          item = items.find((i) => i.ref != null && i.ref === line.sku);
          if (item) basis = "sku";
        }
        if (!item && line.title) {
          const key = normaliseEbayTitle(line.title);
          const titled = items.filter((i) => itemEbayTitleKeys(i).has(key));
          if (line.soldFormat === "AUCTION") {
            const live = titled.filter(
              (i) => i.listedState === "live" || i.onEbay,
            );
            if (live.length === 1) {
              item = live[0];
              basis = "title_live";
            }
          } else {
            const priced = titled.filter((i) => {
              const p = effectivePrice(i);
              return (
                p != null &&
                line.price != null &&
                Math.abs(p - line.price) < 0.005
              );
            });
            if (priced.length === 1) {
              item = priced[0];
              basis = "title_price";
            }
          }
        }
        if (!item || !basis) {
          unmatchedOrders += 1;
          continue;
        }
        if (claimed.has(item.id)) continue;
        if (
          lineListingId &&
          item.ebayListingId != null &&
          basis !== "listing_id" &&
          item.ebayListingId !== lineListingId
        ) {
          continue;
        }
        if (item.sold) {
          if (
            item.soldOn === "Ebay" &&
            line.price != null &&
            item.soldPrice != null &&
            Math.abs(item.soldPrice - line.price) < 0.005
          ) {
            alreadyRecorded += 1;
          }
          continue;
        }
        const shippingNote =
          line.shipping != null && line.shipping > 0
            ? `, plus ${gbpText(line.shipping)} shipping the buyer paid`
            : "";
        propose({
          kind: "order_sold",
          itemId: item.id,
          itemRef: item.ref,
          ebayListingId: lineListingId ?? item.ebayListingId,
          ebayOrderId: line.orderId,
          ebayTitle: line.title,
          ebayPrice: line.price,
          ebaySku: line.sku,
          matchBasis: basis,
          detail: `eBay order ${line.orderId} sold "${line.title ?? "this item"}"${line.soldDate ? ` on ${line.soldDate}` : ""} for ${gbpText(line.price)}${shippingNote}. Approving records the sale on this item (sold on eBay) and moves it to Sold. Matched because ${EBAY_BASIS_TEXT[basis]}.`,
          changes: JSON.stringify({
            soldPrice: line.price,
            soldDate: line.soldDate,
            shippingCosts: line.shipping,
          }),
        });
      }

      for (const values of inserts) {
        await db.insert(schema.ebayProposals).values(values);
      }
      const checkedParts: string[] = [];
      if (listingsRes.ok) {
        checkedParts.push(`${offers.length} live eBay listings`);
      }
      if (ordersRes.ok) {
        checkedParts.push(`${orderLines.length} order lines`);
      }
      const summary = `Checked ${checkedParts.join(" and ")} — ${inserts.length} new change${inserts.length === 1 ? "" : "s"} waiting for approval, ${alreadyRecorded} already recorded in the app, ${unmatchedListings + unmatchedOrders} on eBay with no confident match here.${warning ? ` Warning: ${warning}` : ""}`;
      await setAppSetting(
        ctx,
        EBAY_LAST_SYNC_KEY,
        JSON.stringify({ at: new Date().toISOString(), summary }),
      );
      if (inserts.length > 0) ctx.invalidateQueries();
      return {
        ok: true,
        error: null,
        warning,
        listingsSeen: offers.length,
        ordersSeen: orderLines.length,
        newProposals: inserts.length,
        alreadyRecorded,
        unmatchedListings,
        unmatchedOrders,
      };
    },
  }),

  listEbayProposals: defineAction({
    description:
      "Lists the eBay sync's proposed changes: every pending proposal (with the matched item's name and stage, the eBay evidence and why it matched) plus the most recent approved/dismissed ones, so Josh can approve or dismiss each change before it touches an item.",
    request: z.object({}),
    response: z.object({
      proposals: z.array(
        z.object({
          id: z.number(),
          kind: z.enum(["offer_live", "offer_ended", "order_sold"]),
          itemId: z.number().nullable(),
          itemRef: z.string().nullable(),
          itemName: z.string().nullable(),
          itemStage: stageEnum.nullable(),
          ebayListingId: z.string().nullable(),
          ebayOrderId: z.string().nullable(),
          ebayTitle: z.string().nullable(),
          ebayPrice: z.number().nullable(),
          ebaySku: z.string().nullable(),
          matchBasis: z.enum(["listing_id", "sku", "title_price", "title_live"]),
          detail: z.string(),
          status: z.enum(["pending", "applied", "dismissed"]),
          createdAt: z.string(),
          decidedAt: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const all = await db
        .select()
        .from(schema.ebayProposals)
        .orderBy(desc(schema.ebayProposals.createdAt));
      const pending = all.filter((p) => p.status === "pending");
      const decided = all.filter((p) => p.status !== "pending").slice(0, 20);
      const chosen = [...pending, ...decided];
      const itemIds = [
        ...new Set(chosen.map((p) => p.itemId).filter((x) => x != null)),
      ];
      const itemRows =
        itemIds.length > 0
          ? await db
              .select()
              .from(schema.items)
              .where(inArray(schema.items.id, itemIds))
          : [];
      const byId = new Map(itemRows.map((i) => [i.id, i]));
      return {
        proposals: chosen.map((p) => {
          const item = p.itemId != null ? byId.get(p.itemId) : undefined;
          return {
            id: p.id,
            kind: p.kind,
            itemId: p.itemId,
            itemRef: p.itemRef,
            itemName: item ? idSummary(item) : null,
            itemStage: item ? item.stage : null,
            ebayListingId: p.ebayListingId,
            ebayOrderId: p.ebayOrderId,
            ebayTitle: p.ebayTitle,
            ebayPrice: p.ebayPrice,
            ebaySku: p.ebaySku,
            matchBasis: p.matchBasis,
            detail: p.detail,
            status: p.status,
            createdAt: p.createdAt.toISOString(),
            decidedAt: p.decidedAt ? p.decidedAt.toISOString() : null,
          };
        }),
      };
    },
  }),

  applyEbayProposal: defineAction({
    description:
      "Applies one eBay sync proposal Josh has approved: a live offer marks the item live on eBay (recording the eBay listing ID, the eBay listed price and listed date the proposal showed) and moves it to Uploaded; an ended offer marks the listing ended; a sold order records the sale (sold on eBay, the sold price/date and buyer-paid shipping the proposal showed) and moves the item to Sold. The change is written to the item's audit trail as an eBay sync. Read-only towards eBay — nothing is sent to eBay or the backend.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({ ok: false, error });
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ebayProposals)
        .where(eq(schema.ebayProposals.id, args.id))
        .limit(1);
      const p = rows[0];
      if (!p) {
        return fail(
          "That eBay change isn't there any more — check eBay again to refresh the list.",
        );
      }
      if (p.status !== "pending") {
        return fail("That change has already been dealt with.");
      }
      if (p.itemId == null) {
        return fail(
          "That change isn't matched to an item in the app, so there's nothing to apply it to.",
        );
      }
      const itemRows = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.id, p.itemId))
        .limit(1);
      const before = itemRows[0];
      if (!before) {
        return fail("The item this change was for isn't in the app any more.");
      }
      let changes: {
        listedPrice?: number | null;
        listedDate?: string | null;
        soldPrice?: number | null;
        soldDate?: string | null;
        shippingCosts?: number | null;
      } = {};
      if (p.changes) {
        try {
          changes = JSON.parse(p.changes) as typeof changes;
        } catch {
          changes = {};
        }
      }
      const patch: Partial<ItemRow> = {};
      if (p.kind === "offer_live") {
        patch.onEbay = true;
        patch.listedState = "live";
        if (p.ebayListingId) patch.ebayListingId = p.ebayListingId;
        if (changes.listedPrice != null) patch.listedPrice = changes.listedPrice;
        if (before.listedDate == null && changes.listedDate) {
          patch.listedDate = changes.listedDate;
        }
      } else if (p.kind === "offer_ended") {
        patch.listedState = "ended";
      } else {
        patch.sold = true;
        patch.soldOn = "Ebay";
        patch.listedState = "ended";
        patch.soldSyncedAt = new Date();
        if (p.ebayListingId) patch.ebayListingId = p.ebayListingId;
        if (changes.soldPrice != null) patch.soldPrice = changes.soldPrice;
        if (changes.soldDate) patch.soldDate = changes.soldDate;
        if (changes.shippingCosts != null && before.shippingCosts == null) {
          patch.shippingCosts = changes.shippingCosts;
        }
      }
      await db
        .update(schema.items)
        .set(patch)
        .where(eq(schema.items.id, before.id));
      let after: ItemRow = { ...before, ...patch };
      if (STOCK_STAGES.has(before.stage)) {
        const derived = deriveStockStage(after);
        if (derived !== after.stage) {
          const stage = derived as ItemRow["stage"];
          await db
            .update(schema.items)
            .set({ stage })
            .where(eq(schema.items.id, before.id));
          after = { ...after, stage };
        }
      }
      await logItemChanges(ctx, before, after);
      const eventDetail =
        p.kind === "offer_live"
          ? `eBay sync approved: eBay shows listing ${p.ebayListingId ?? ""} live, so this item is marked live on eBay in the app. Nothing was changed on eBay itself.`
          : p.kind === "offer_ended"
            ? `eBay sync approved: eBay listing ${p.ebayListingId ?? ""} has ended, so the listing is marked ended in the app. Nothing was changed on eBay itself.`
            : `eBay sync approved: eBay order ${p.ebayOrderId ?? ""} sold this item${changes.soldPrice != null ? ` for ${gbpText(changes.soldPrice)}` : ""}${changes.soldDate ? ` on ${changes.soldDate}` : ""} — the sale is recorded from eBay. Nothing was changed on eBay itself.`;
      await logItemEvent(ctx, before.id, "ebay_synced", eventDetail);
      await db
        .update(schema.ebayProposals)
        .set({ status: "applied", decidedAt: new Date() })
        .where(eq(schema.ebayProposals.id, p.id));
      await syncDraftQueue(ctx, before.id);
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  dismissEbayProposal: defineAction({
    description:
      "Dismisses one pending eBay sync proposal without changing the item. The proposal is kept as dismissed so the same eBay state isn't proposed again on the next check.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ebayProposals)
        .where(eq(schema.ebayProposals.id, args.id))
        .limit(1);
      const p = rows[0];
      if (!p) {
        return {
          ok: false,
          error:
            "That eBay change isn't there any more — check eBay again to refresh the list.",
        };
      }
      if (p.status !== "pending") {
        return { ok: false, error: "That change has already been dealt with." };
      }
      await db
        .update(schema.ebayProposals)
        .set({ status: "dismissed", decidedAt: new Date() })
        .where(eq(schema.ebayProposals.id, p.id));
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),
} satisfies ActionsModule;

// Brings one mirrored Taxes Listings row into the app as an item (the
// shared core of importSheetRow and importAllSheetRows). The row's own
// columns are copied onto the new item — prices and dates parsed from
// the sheet's display text, the sheet's own eBay/Vinted titles and
// descriptions kept as the item's copy (marked as the sheet's wording,
// never auto-regenerated over) — the item lands in the stock tab the
// row belongs to (sold → Sold, listed but unsold → Uploaded, otherwise
// Bought) with a matching listed state, and its Taxes row number is
// recorded so it stays linked to that row and is never written as a new
// row. The mirror row is linked to the new item in the same step.
// Refuses when the row isn't in the mirror or is already linked.
// Nothing is written to the spreadsheet itself.
async function importOneSheetRow(
  ctx: Ctx,
  row: number,
): Promise<{
  ok: boolean;
  error: string | null;
  itemId: number | null;
  itemRef: string | null;
}> {
  const fail = (error: string) => ({
    ok: false,
    error,
    itemId: null,
    itemRef: null,
  });
  const db = ctx.db<typeof schema>();
  const mirrorRows = await db
    .select()
    .from(schema.taxesSheetRows)
    .where(eq(schema.taxesSheetRows.row, row))
    .limit(1);
  const m = mirrorRows[0];
  if (!m) {
    return fail(
      "That spreadsheet row isn't in the app's copy of the sheet — tap \"Update from the Taxes spreadsheet\" first, then try again.",
    );
  }
  if (isSpreadsheetNonItem(m.item)) {
    return fail(
      (m.item ?? "").trim().toLowerCase() === "total"
        ? "That's the spreadsheet's Total line — it holds the column totals, not an item, so it isn't brought into the app."
        : "That spreadsheet row has no item name on it, so it isn't brought into the app.",
    );
  }
  if (m.itemRef != null) {
    return fail(
      "That row is already in the app — it can be edited right here in the table.",
    );
  }
  const alreadyLinked = await db
    .select({ id: schema.items.id })
    .from(schema.items)
    .where(eq(schema.items.taxesRow, row))
    .limit(1);
  if (alreadyLinked.length > 0) {
    return fail("That row is already linked to an item in the app.");
  }
  // The row may already BE an app item whose link was lost (it was
  // imported from this very row and an earlier update unlinked it):
  // restore that item's link instead of creating a duplicate of it.
  const relinked = await relinkImportedSheetItems(ctx, [
    {
      row: m.row,
      item: m.item,
      character: m.character,
      series: m.series,
      listedPrice: m.listedPrice,
    },
  ]);
  const restored = relinked.find((r) => r.taxesRow === row);
  if (restored) {
    const found = await db
      .select({ id: schema.items.id })
      .from(schema.items)
      .where(eq(schema.items.taxesRow, row))
      .limit(1);
    const existing = found[0];
    if (existing) {
      return {
        ok: true,
        error: null,
        itemId: existing.id,
        itemRef: restored.itemRef,
      };
    }
  }
  const text = (v: string | null): string | null => {
    const t = (v ?? "").trim();
    return t === "" ? null : t;
  };
  const price = (v: string | null): number | null => {
    const t = (v ?? "").trim();
    if (t === "" || t === "—" || t === "-") return null;
    return parseSheetPrice(v);
  };
  const yearMatch = /\b(?:19|20)\d{2}\b/.exec(m.year ?? "");
  const parsedYear = yearMatch ? Number(yearMatch[0]) : null;
  const stage = deriveSheetRowStage(m);
  const sold = sheetBool(m.sold) === true;
  const listedDate = parseSheetDate(m.listedDate);
  const inserted = await db
    .insert(schema.items)
    .values({
      item: (m.item ?? "").trim(),
      manufacturer: text(m.manufacturer),
      brand: text(m.brand),
      character: text(m.character),
      series: text(m.series),
      year:
        parsedYear != null && parsedYear >= 1900 && parsedYear <= 2100
          ? parsedYear
          : null,
      accessories: text(m.accessories),
      packaging: text(m.packaging),
      condition: text(m.condition),
      conditionNotes: text(m.conditionNotes),
      additionalComments: text(m.additionalComments),
      ebayTitle: text(m.ebayTitle),
      ebayDescription: text(m.ebayDescription),
      vintedTitle: text(m.vintedTitle),
      vintedDescription: text(m.vintedDescription),
      description: text(m.description),
      listedDate,
      onEbay: sheetBool(m.onEbay) === true,
      onVinted: sheetBool(m.onVinted) === true,
      listedPrice: price(m.listedPrice),
      sold,
      soldPrice: price(m.soldPrice),
      soldDate: parseSheetDate(m.soldDate),
      shippingCosts: price(m.shippingCosts),
      protection: price(m.protection),
      vat: price(m.vat),
      soldOn: text(m.soldOn),
      payoutDate: parseSheetDate(m.moneyReceivedDate),
      bundleName: text(m.bundleName),
      invoice: text(m.invoice),
      stage,
      listedState: sold
        ? "ended"
        : listedDate != null
          ? "live"
          : "unlisted",
      // The titles and descriptions came from the sheet's own
      // formulas: keep them as-is rather than letting field edits
      // regenerate different wording over them.
      ebayCopyManual: true,
      vintedCopyManual: true,
      taxesRow: row,
      // No taxesSyncedAt: that timestamp marks rows the sync's matcher
      // recorded, and the sync clears matcher rows it can no longer
      // stand over (never listed, never sold). An import link is
      // deliberate — Josh chose to bring this row into the app — so it
      // is recorded the same way as a row he typed in himself and is
      // never cleared; it's also what lets a later sync bring this
      // item's listing and sale details in from its sheet row.
    })
    .returning({ id: schema.items.id });
  const created = inserted[0];
  if (!created) {
    return fail("Couldn't add that row to the app — try again.");
  }
  const ref = refForItem(created.id);
  await db
    .update(schema.items)
    .set({ ref })
    .where(eq(schema.items.id, created.id));
  await db
    .update(schema.taxesSheetRows)
    .set({ itemRef: ref })
    .where(eq(schema.taxesSheetRows.row, row));
  await logItemEvent(
    ctx,
    created.id,
    "created",
    `Added to the app from Taxes spreadsheet Listings row ${row} so it can be edited here; changes are pushed back to that row by "Update to spreadsheet".`,
  );
  return { ok: true, error: null, itemId: created.id, itemRef: ref };
}
