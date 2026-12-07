// Actions for the flipping management app.
//
// Data model: bundles (a lot at one stage) -> items (every individual
// figure, Taxes Listings fields) -> listings (a sale grouping of items).
// Photos are blobs assigned to a bundle (unassigned) or an item.
// No field on an item is mandatory: partial records save and progress.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const stageEnum = z.enum(["prospects", "potential", "bought", "sold"]);
const confidenceEnum = z.enum(["high", "medium", "low", "uncertain"]);
const listedStateEnum = z.enum(["unlisted", "draft", "live", "ended"]);

const itemOut = z.object({
  id: z.number(),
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
  stage: stageEnum,
  listedState: listedStateEnum,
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
  dropped: z.boolean(),
  photoUrls: z.array(z.string()),
});

type ItemRow = typeof schema.items.$inferSelect;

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
    stage: row.stage,
    listedState: row.listedState,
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
      await db.insert(schema.items).values(values);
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
    description: "Deletes a bundle and unlinks (does not delete) its items.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.items)
        .set({ bundleId: null })
        .where(eq(schema.items.bundleId, args.id));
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
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateItem: defineAction({
    description:
      "Updates any subset of an item's fields (Taxes Listings fields plus approval, pricing and listing state). No field is mandatory.",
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
        stage: stageEnum.optional(),
        listedState: listedStateEnum.optional(),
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
      // Moving an item to Sold keeps the sold flag in step.
      if (patch.stage === "sold") patch.sold = true;
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.items)
          .set(patch)
          .where(eq(schema.items.id, args.id));
      }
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
      "Batch-approves identification and/or price for many items at once.",
    request: z.object({
      itemIds: z.array(z.number().int().positive()).min(1).max(500),
      approveId: z.boolean().default(true),
      approvePrice: z.boolean().default(true),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const statements: BatchItem<"sqlite">[] = args.itemIds.map((id) =>
        db
          .update(schema.items)
          .set({
            ...(args.approveId ? { idApproved: true } : {}),
            ...(args.approvePrice ? { priceApproved: true } : {}),
          })
          .where(eq(schema.items.id, id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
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
      ctx.invalidateQueries();
      return { ok: true, error: null };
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
      await db
        .update(schema.photos)
        .set({ itemId: args.itemId })
        .where(eq(schema.photos.id, args.photoId));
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
} satisfies ActionsModule;
