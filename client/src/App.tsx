// Flipping Management App — Prospects / Potential / Bought / Uploaded / Sold pipeline.
//
// Every figure is its own item row (duplicates and versions included).
// Identification and price are approved separately; batch approval is an
// option alongside individual editing. No field is mandatory.

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type Data = ApiResponse<typeof api, "listItems">;
type Item = Data["items"][number];
type Bundle = Data["bundles"][number];
type Listing = Data["listings"][number];
type Photo = Data["photos"][number];
type SheetRow = ApiResponse<typeof api, "listTaxesSheetRows">["rows"][number];
type Stage = "prospects" | "potential" | "bought" | "uploaded" | "sold";

const STAGES: { key: Stage; label: string }[] = [
  { key: "prospects", label: "Prospects" },
  { key: "potential", label: "Potential" },
  { key: "bought", label: "Bought" },
  { key: "uploaded", label: "Uploaded" },
  { key: "sold", label: "Sold" },
];

function gbp(n: number | null | undefined): string {
  if (n == null) return "—";
  return `£${n.toFixed(2)}`;
}

function numOrNull(s: string): number | null {
  const t = s.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// An item's display name is Character + Series (e.g. "Wheeljack
// Earthrise/Kingdom Deluxe"). Duplicate distinction survives: when the raw
// item name is the character plus a suffix ("Reflector (1 of 3)",
// "Beachcomber 2"), that suffix is kept between character and series.
function displayName(item: Item): string {
  const character = item.character?.trim() ?? "";
  const raw = item.item.trim();
  let base = character !== "" ? character : raw;
  let suffix = "";
  if (
    character !== "" &&
    raw !== "" &&
    raw.toLowerCase().startsWith(character.toLowerCase())
  ) {
    suffix = raw.slice(character.length).trim();
  } else if (character === "" && raw !== "") {
    base = raw;
  }
  const series = item.series?.trim() ?? "";
  return [base, suffix, series].filter((p) => p !== "").join(" ");
}

// A combined item records what went into it as JSON on the item itself
// (the merged-away rows are deleted and can't be split back out).
function parseMergedFrom(item: Item): { ref: string; name: string }[] {
  if (!item.mergedFrom) return [];
  try {
    const parsed: unknown = JSON.parse(item.mergedFrom);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is { ref: string; name: string } =>
        typeof p === "object" &&
        p !== null &&
        typeof (p as { ref?: unknown }).ref === "string" &&
        typeof (p as { name?: unknown }).name === "string",
    );
  } catch {
    return [];
  }
}

const EVENT_LABELS: Record<string, string> = {
  created: "Added",
  state_recorded: "Starting point",
  approved_id: "ID approved",
  unapproved_id: "ID approval removed",
  approved_price: "Price approved",
  unapproved_price: "Price approval removed",
  id_corrected: "Identification corrected",
  price_corrected: "Price corrected",
  recheck_requested: "Recheck requested",
  stage_changed: "Moved",
  merged_into: "Combined",
  draft_queued: "Queued for draft upload",
  draft_unqueued: "Out of the draft queue",
  draft_uploaded: "Drafts uploaded",
  sold_recorded: "Sold",
  taxes_synced: "Found on the Taxes spreadsheet",
  written_to_spreadsheet: "Written to spreadsheet",
  image_checked: "Checked from photos",
  ebay_synced: "eBay sync",
};

function fmtWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// The item's audit trail: approvals, corrections, rechecks, moves, queue
// changes, merges and sales, in the order they happened (newest first).
function ItemHistory({ itemId }: { itemId: number }) {
  const history = useQuery({
    queryKey: ["itemHistory", itemId],
    queryFn: async () => await api.getItemHistory({ itemId }),
  });
  if (history.isPending) {
    return <p className="text-sm text-[var(--dim)]">Loading history…</p>;
  }
  if (history.isError) {
    return (
      <p className="text-sm text-[var(--dim)]">
        The history couldn't be loaded just now.
      </p>
    );
  }
  const events = history.data.events;
  if (events.length === 0) {
    return (
      <p className="text-sm text-[var(--dim)]">
        Nothing recorded yet — approvals, corrections and moves will show up
        here as they happen.
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-2">
      {events.map((e) => (
        <li key={e.id} className="text-sm">
          <span className="font-medium text-[var(--text)]">
            {EVENT_LABELS[e.kind] ?? e.kind}
          </span>{" "}
          <span className="text-[var(--dim)]">{fmtWhen(e.createdAt)}</span>
          {e.detail && (
            <span className="block text-[var(--dim)]">{e.detail}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Chip({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "ok" | "warn" | "bad" | "dim";
}) {
  const color =
    tone === "ok"
      ? "var(--accent)"
      : tone === "warn"
        ? "var(--warn)"
        : tone === "bad"
          ? "var(--bad)"
          : "var(--dim)";
  return (
    <span
      className="inline-block rounded-full border px-2 py-0.5 text-xs font-medium"
      style={{ color, borderColor: color }}
    >
      {children}
    </span>
  );
}

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]";
const labelCls = "block text-xs font-medium text-[var(--dim)] mb-1";
const btnCls =
  "rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium text-[var(--text)]";
const btnPrimaryCls =
  "rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-semibold text-[var(--on-accent)]";

function TextField({
  label,
  value,
  onChange,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  maxLength?: number;
}) {
  return (
    <div>
      <span className={labelCls}>{label}</span>
      <input
        className={inputCls}
        aria-label={label}
        value={value}
        maxLength={maxLength}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function AreaField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div>
      <span className={labelCls}>{label}</span>
      <textarea
        className={inputCls}
        aria-label={label}
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

// Dropdown with a blank "Not set" option. A stored value that isn't one of
// the standard options (older free-text entries) is kept as an extra option
// so it is never silently dropped.
function SelectField({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
}) {
  const extra = value !== "" && !options.includes(value) ? [value] : [];
  return (
    <div>
      <span className={labelCls}>{label}</span>
      <select
        className={inputCls}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Not set</option>
        {[...extra, ...options].map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </div>
  );
}

const PACKAGING_OPTIONS = ["Boxed", "Unboxed", "Loose"];
const CONDITION_OPTIONS = ["Great", "Good", "Okay", "Various conditions"];
const ACCESSORIES_OPTIONS = [
  "All accessories pictured",
  "No additional accessories",
];

// ---------------------------------------------------------------------------
// A photo of Josh's item with a Delete control. Deleting asks first
// ("Delete this photo?" → Delete / Cancel) so a stray tap can't lose it.
// ---------------------------------------------------------------------------

function DeletablePhoto({
  photo,
  alt,
  thumbClassName,
}: {
  photo: Photo;
  alt: string;
  thumbClassName?: string;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const del = useMutation({
    mutationFn: async () => await api.deletePhoto({ id: photo.id }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });
  return (
    <div className="flex flex-col items-center gap-1">
      <img
        src={photo.url}
        alt={alt}
        className={
          thumbClassName ??
          "h-20 w-20 rounded-lg border border-[var(--border)] object-cover"
        }
      />
      {confirming ? (
        <div className="flex flex-col items-center gap-1">
          <span className="text-[11px] font-medium text-[var(--bad)]">
            Delete this photo?
          </span>
          <div className="flex gap-1">
            <button
              type="button"
              className="rounded-md border border-[var(--bad)] px-2 py-1 text-xs font-semibold text-[var(--bad)]"
              disabled={del.isPending}
              onClick={() => del.mutate()}
              aria-label="Confirm delete photo"
            >
              {del.isPending ? "Deleting…" : "Delete"}
            </button>
            <button
              type="button"
              className="rounded-md border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
              onClick={() => setConfirming(false)}
              aria-label="Cancel delete photo"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="rounded-md border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
          onClick={() => setConfirming(true)}
          aria-label="Delete photo"
        >
          Delete photo
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Item editor — every Taxes Listings field plus the approval workflow.
// ---------------------------------------------------------------------------

function ItemEditor({
  item,
  photos,
  onClose,
}: {
  item: Item;
  photos: Photo[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["flipping"] });
  const s = (v: string | null) => v ?? "";
  const n = (v: number | null) => (v == null ? "" : String(v));
  const [f, setF] = useState({
    item: item.item,
    manufacturer: s(item.manufacturer),
    brand: s(item.brand),
    character: s(item.character),
    series: s(item.series),
    year: n(item.year),
    accessories: s(item.accessories),
    packaging: s(item.packaging),
    condition: s(item.condition),
    conditionNotes: s(item.conditionNotes),
    additionalComments: s(item.additionalComments),
    ebayTitle: s(item.ebayTitle),
    ebayDescription: s(item.ebayDescription),
    vintedTitle: s(item.vintedTitle),
    vintedDescription: s(item.vintedDescription),
    description: s(item.description),
    listedDate: s(item.listedDate),
    // On a Bought item the listed price starts from Josh's price where he
    // set one, otherwise Muse's suggested (median) price.
    listedPrice: n(
      item.stage === "bought" || item.stage === "uploaded"
        ? (item.listedPrice ?? item.joshPrice ?? item.priceMid)
        : item.listedPrice,
    ),
    soldPrice: n(item.soldPrice),
    soldDate: s(item.soldDate),
    shippingCosts: n(item.shippingCosts),
    protection: n(item.protection),
    vat: n(item.vat),
    soldOn: s(item.soldOn),
    bundleName: s(item.bundleName),
    invoice: s(item.invoice),
    taxesRow: n(item.taxesRow),
    ebayListingId: s(item.ebayListingId),
    vintedListingId: s(item.vintedListingId),
    payoutDate: s(item.payoutDate),
    stage: item.stage as Stage,
    listedState: item.listedState,
    confidence: item.confidence ?? "",
    priceLow: n(item.priceLow),
    priceMid: n(item.priceMid),
    priceHigh: n(item.priceHigh),
    priceRationale: s(item.priceRationale),
    priceBasis: s(item.priceBasis),
    joshPrice: n(item.joshPrice),
    referenceImageUrl: s(item.referenceImageUrl),
  });
  const [onEbay, setOnEbay] = useState(item.onEbay);
  const [onVinted, setOnVinted] = useState(item.onVinted);
  const [ebayManual, setEbayManual] = useState(item.ebayCopyManual);
  const [vintedManual, setVintedManual] = useState(item.vintedCopyManual);
  const [sold, setSold] = useState(item.sold);
  const [seriesUncertain, setSeriesUncertain] = useState(item.seriesUncertain);
  const [recheckReason, setRecheckReason] = useState("");
  const [recheckMsg, setRecheckMsg] = useState<string | null>(null);
  const refFileRef = useRef<HTMLInputElement>(null);
  const photoFileRef = useRef<HTMLInputElement>(null);

  const set = (k: keyof typeof f) => (v: string) =>
    setF((prev) => ({ ...prev, [k]: v }));

  const save = useMutation({
    mutationFn: async () =>
      await api.updateItem({
        id: item.id,
        fields: {
          item: f.item,
          manufacturer: f.manufacturer || null,
          brand: f.brand || null,
          character: f.character || null,
          series: f.series || null,
          year: numOrNull(f.year),
          accessories: f.accessories || null,
          packaging: f.packaging || null,
          condition: f.condition || null,
          conditionNotes: f.conditionNotes || null,
          additionalComments: f.additionalComments || null,
          ebayTitle: f.ebayTitle || null,
          ebayDescription: f.ebayDescription || null,
          vintedTitle: f.vintedTitle || null,
          vintedDescription: f.vintedDescription || null,
          ebayCopyManual: ebayManual,
          vintedCopyManual: vintedManual,
          description: f.description || null,
          listedDate: f.listedDate || null,
          onEbay,
          onVinted,
          listedPrice: numOrNull(f.listedPrice),
          sold,
          soldPrice: numOrNull(f.soldPrice),
          soldDate: f.soldDate || null,
          shippingCosts: numOrNull(f.shippingCosts),
          protection: numOrNull(f.protection),
          vat: numOrNull(f.vat),
          soldOn: f.soldOn || null,
          bundleName: f.bundleName || null,
          invoice: f.invoice || null,
          taxesRow: (() => {
            const v = numOrNull(f.taxesRow);
            return v == null ? null : Math.round(v);
          })(),
          ebayListingId: f.ebayListingId.trim() || null,
          vintedListingId: f.vintedListingId.trim() || null,
          payoutDate: f.payoutDate || null,
          stage: f.stage,
          listedState: f.listedState,
          confidence: f.confidence === "" ? null : (f.confidence as Item["confidence"]),
          seriesUncertain,
          priceLow: numOrNull(f.priceLow),
          priceMid: numOrNull(f.priceMid),
          priceHigh: numOrNull(f.priceHigh),
          priceRationale: f.priceRationale || null,
          priceBasis: f.priceBasis || null,
          joshPrice: numOrNull(f.joshPrice),
          referenceImageUrl: f.referenceImageUrl || null,
        },
      }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });

  const recheck = useMutation({
    mutationFn: async () =>
      await api.requestRecheck({ id: item.id, reason: recheckReason }),
    onSuccess: (res) => {
      if (res.ok) {
        setRecheckMsg("Recheck requested — approvals reset so the new identification and price can be reviewed.");
        invalidate();
      } else {
        setRecheckMsg(res.error ?? "Recheck not available.");
      }
    },
  });

  const setRef = useMutation({
    mutationFn: async (file: File) => {
      const { dataBase64, mimeType } = await fileToBase64(file);
      return await api.setReferenceImage({
        itemId: item.id,
        dataBase64,
        mimeType,
      });
    },
    onSuccess: invalidate,
  });

  const addPhoto = useMutation({
    mutationFn: async (file: File) => {
      const { dataBase64, mimeType } = await fileToBase64(file);
      return await api.uploadPhoto({
        bundleId: item.bundleId,
        itemId: item.id,
        dataBase64,
        mimeType,
      });
    },
    onSuccess: invalidate,
  });

  const net =
    numOrNull(f.soldPrice) != null
      ? (numOrNull(f.soldPrice) ?? 0) -
        (numOrNull(f.shippingCosts) ?? 0) -
        (numOrNull(f.protection) ?? 0) -
        (numOrNull(f.vat) ?? 0)
      : null;

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-black/50 p-3">
      <div className="mx-auto max-w-2xl rounded-2xl bg-[var(--bg)] p-4 shadow-xl">
        <div className="mb-3 flex items-start justify-between gap-2">
          <h2 className="text-lg font-semibold text-[var(--text)]">
            {displayName(item) || "Item"}
          </h2>
          <button type="button" className={btnCls} onClick={onClose} aria-label="Close editor">
            Close
          </button>
        </div>

        {item.ref && (
          <p className="mb-3 text-sm text-[var(--dim)]">
            Item ID{" "}
            <span className="font-mono font-medium text-[var(--text)]">
              {item.ref}
            </span>{" "}
            — this ID never changes. It's the one link between this item as a
            prospect, the purchase, its photos, its row in the Taxes
            spreadsheet and its eBay and Vinted listings.
          </p>
        )}

        {(() => {
          const merged = parseMergedFrom(item);
          if (merged.length === 0) return null;
          return (
            <div className="mb-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-sm text-[var(--dim)]">
              <p className="font-medium text-[var(--text)]">Combined item</p>
              <p className="mt-1">
                Combined from{" "}
                {merged.map((m) => `${m.name} (${m.ref})`).join(", ")}. The
                items that went into it no longer exist separately and can't
                be split back out.
              </p>
            </div>
          );
        })()}

        {item.originalIdentification && (
          <p className="mb-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-sm text-[var(--dim)]">
            Muse's original identification:{" "}
            <span className="text-[var(--text)]">{item.originalIdentification}</span>
            {item.originalPrice != null && (
              <> · original suggested price <span className="font-mono">{gbp(item.originalPrice)}</span></>
            )}
          </p>
        )}

        <p className="mb-3 text-sm text-[var(--dim)]">
          Manufacturer, brand, year and accessories are filled in from
          Muse's identification — check them and correct anything that's
          wrong. Condition, condition notes and packaging are yours to set:
          only you can see the actual item and how it's packed.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField label="Item" value={f.item} onChange={set("item")} maxLength={300} />
          <TextField label="Character" value={f.character} onChange={set("character")} maxLength={200} />
          <TextField label="Manufacturer (Muse fills in — correct if wrong)" value={f.manufacturer} onChange={set("manufacturer")} maxLength={200} />
          <TextField label="Brand (Muse fills in — correct if wrong)" value={f.brand} onChange={set("brand")} maxLength={200} />
          <TextField label="Series (exact, e.g. Elite 19 / Siege Deluxe)" value={f.series} onChange={set("series")} maxLength={300} />
          <TextField label="Year (Muse fills in — correct if wrong)" value={f.year} onChange={set("year")} />
          <div>
            <label className={labelCls} htmlFor="f-confidence">Identification confidence</label>
            <select
              id="f-confidence"
              className={inputCls}
              value={f.confidence}
              onChange={(e) => setF((p) => ({ ...p, confidence: e.target.value }))}
            >
              <option value="">Not set</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
              <option value="uncertain">Uncertain</option>
            </select>
          </div>
          <label className="flex items-center gap-2 self-end pb-2 text-sm text-[var(--text)]">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={seriesUncertain}
              onChange={(e) => setSeriesUncertain(e.target.checked)}
            />
            Series uncertain — don't guess it
          </label>
          <SelectField label="Accessories (Muse fills in — correct if wrong)" value={f.accessories} onChange={set("accessories")} options={ACCESSORIES_OPTIONS} />
          <SelectField label="Packaging (yours to set)" value={f.packaging} onChange={set("packaging")} options={PACKAGING_OPTIONS} />
          <SelectField label="Condition (yours to set)" value={f.condition} onChange={set("condition")} options={CONDITION_OPTIONS} />
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3">
          <AreaField label="Condition Notes (optional — yours to set)" value={f.conditionNotes} onChange={set("conditionNotes")} />
          <AreaField label="Additional Comments (optional — your notes, e.g. missing an item)" value={f.additionalComments} onChange={set("additionalComments")} />
        </div>

        {f.stage === "bought" || f.stage === "uploaded" ? (
          <>
            <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
              Listed price
            </h3>
            <p className="mt-1 text-sm text-[var(--dim)]">
              Approving the price approves this listed price. It starts from
              your price where you set one, otherwise Muse's suggested
              price — edit it to whatever you want to list at. If you change
              it after approving, the price approval comes back off until
              you approve the new figure.
            </p>
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <TextField label="Listed price (£)" value={f.listedPrice} onChange={set("listedPrice")} />
            </div>
          </>
        ) : (
          <>
            <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
              Price evidence
            </h3>
            <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <TextField label="Low" value={f.priceLow} onChange={set("priceLow")} />
              <TextField label="Median / suggested" value={f.priceMid} onChange={set("priceMid")} />
              <TextField label="High" value={f.priceHigh} onChange={set("priceHigh")} />
              <TextField label="Your price" value={f.joshPrice} onChange={set("joshPrice")} />
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3">
              <TextField label="Price basis (e.g. asking prices, not sold)" value={f.priceBasis} onChange={set("priceBasis")} maxLength={300} />
              <AreaField label="Price rationale" value={f.priceRationale} onChange={set("priceRationale")} />
            </div>
          </>
        )}

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Reference image
        </h3>
        <p className="mt-1 text-sm text-[var(--dim)]">
          What Muse thinks this figure is — a reference for checking the
          identification, not a photo of your item.
        </p>
        {item.referenceUrl && (
          <img
            src={item.referenceUrl}
            alt="Reference image of the proposed figure"
            className="mt-2 max-h-56 rounded-lg border border-[var(--border)] object-contain"
          />
        )}
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField label="Reference image URL" value={f.referenceImageUrl} onChange={set("referenceImageUrl")} />
          <div>
            <span className={labelCls}>Or upload a reference image</span>
            <button
              type="button"
              className={btnCls}
              onClick={() => refFileRef.current?.click()}
            >
              Upload reference image
            </button>
            <input
              ref={refFileRef}
              type="file"
              accept="image/*"
              aria-label="Upload reference image"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) setRef.mutate(file);
                e.target.value = "";
              }}
            />
          </div>
        </div>

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Your photos of this item
        </h3>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Tap “Upload a photo of this item” and pick a photo — it attaches
          straight to this item, no assigning needed. (Photos of a whole
          bundle go on the bundle instead: upload them there, then assign
          each one to its item.)
        </p>
        {photos.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {photos.map((p, i) => (
              <DeletablePhoto
                key={p.id}
                photo={p}
                alt={`Your photo ${i + 1} of this item`}
              />
            ))}
          </div>
        )}
        <button
          type="button"
          className={`${btnCls} mt-2`}
          disabled={addPhoto.isPending}
          onClick={() => photoFileRef.current?.click()}
        >
          {addPhoto.isPending ? "Uploading…" : "Upload a photo of this item"}
        </button>
        <input
          ref={photoFileRef}
          type="file"
          accept="image/*"
          aria-label="Upload a photo of this item"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) addPhoto.mutate(file);
            e.target.value = "";
          }}
        />

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Listing
        </h3>
        <p className="mt-1 text-sm text-[var(--dim)]">
          The eBay and Vinted titles and descriptions below fill in
          automatically from this item's fields above (manufacturer, brand,
          character, series, year, accessories, packaging, condition and
          condition notes) and update whenever those fields change. If you
          edit a platform's wording yourself, that platform switches to your
          wording and stops auto-updating.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls} htmlFor="f-stage">Stage</label>
            <select
              id="f-stage"
              className={inputCls}
              value={f.stage}
              onChange={(e) => setF((p) => ({ ...p, stage: e.target.value as Stage }))}
            >
              {STAGES.map((st) => (
                <option key={st.key} value={st.key}>{st.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="f-listedState">Listed state (in Bought)</label>
            <select
              id="f-listedState"
              className={inputCls}
              value={f.listedState}
              onChange={(e) => setF((p) => ({ ...p, listedState: e.target.value as Item["listedState"] }))}
            >
              <option value="unlisted">Unlisted</option>
              <option value="draft">Draft uploaded</option>
              <option value="live">Live</option>
              <option value="ended">Ended</option>
            </select>
          </div>
          <TextField label="Listed date (YYYY-MM-DD)" value={f.listedDate} onChange={set("listedDate")} maxLength={10} />
          {f.stage !== "bought" && f.stage !== "uploaded" && (
            <TextField label="Listed price (£)" value={f.listedPrice} onChange={set("listedPrice")} />
          )}
          <label className="flex items-center gap-2 text-sm text-[var(--text)]">
            <input type="checkbox" className="h-5 w-5" checked={onEbay} onChange={(e) => setOnEbay(e.target.checked)} />
            Listed on eBay
          </label>
          <label className="flex items-center gap-2 text-sm text-[var(--text)]">
            <input type="checkbox" className="h-5 w-5" checked={onVinted} onChange={(e) => setOnVinted(e.target.checked)} />
            Listed on Vinted
          </label>
          {item.taxesRow == null ? (
            <p className="text-sm text-[var(--dim)] sm:col-span-2">
              eBay and Vinted titles and descriptions come from the Taxes
              spreadsheet — they're generated there when this item is
              written to it, and pulled back here afterwards. Until then
              this item has none in the app.
            </p>
          ) : (
            <>
              <TextField label="eBay title" value={f.ebayTitle} onChange={(v) => { set("ebayTitle")(v); setEbayManual(true); }} maxLength={500} />
              <TextField label="Vinted title" value={f.vintedTitle} onChange={(v) => { set("vintedTitle")(v); setVintedManual(true); }} maxLength={500} />
              <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                <input type="checkbox" className="h-5 w-5" checked={ebayManual} onChange={(e) => setEbayManual(e.target.checked)} />
                My own eBay wording — don't auto-fill
              </label>
              <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                <input type="checkbox" className="h-5 w-5" checked={vintedManual} onChange={(e) => setVintedManual(e.target.checked)} />
                My own Vinted wording — don't auto-fill
              </label>
            </>
          )}
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3">
          {item.taxesRow != null && (
            <>
              <AreaField label="eBay description" value={f.ebayDescription} onChange={(v) => { set("ebayDescription")(v); setEbayManual(true); }} />
              <AreaField label="Vinted description" value={f.vintedDescription} onChange={(v) => { set("vintedDescription")(v); setVintedManual(true); }} />
            </>
          )}
          <AreaField label="Internal description (your own notes — never shown on eBay or Vinted)" value={f.description} onChange={set("description")} />
        </div>

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Sale
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2 text-sm text-[var(--text)]">
            <input type="checkbox" className="h-5 w-5" checked={sold} onChange={(e) => setSold(e.target.checked)} />
            Sold
          </label>
          <TextField label="Sold on (Ebay / Vinted / In Person…)" value={f.soldOn} onChange={set("soldOn")} maxLength={120} />
          <TextField label="Sold price (£)" value={f.soldPrice} onChange={set("soldPrice")} />
          <TextField label="Sold date (YYYY-MM-DD)" value={f.soldDate} onChange={set("soldDate")} maxLength={10} />
          <TextField label="Shipping costs (£)" value={f.shippingCosts} onChange={set("shippingCosts")} />
          <TextField label="Protection (£)" value={f.protection} onChange={set("protection")} />
          <TextField label="VAT (£)" value={f.vat} onChange={set("vat")} />
          <div className="self-end pb-2 text-sm text-[var(--text)]">
            Net total: <span className="font-mono font-semibold">{gbp(net)}</span>
          </div>
        </div>

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Sync &amp; links
        </h3>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Where this item lives outside the app. The Taxes row is the row
          number on the Taxes spreadsheet's Listings tab; the listing IDs
          link it to its eBay and Vinted listings once they exist. A Bought
          item is written to the spreadsheet only when you press the button
          below — and only once its ID and price are both approved.
        </p>
        {(item.stage === "bought" || item.stage === "uploaded") && (
          <div className="mt-2">
            <WriteToSpreadsheetButton item={item} />
          </div>
        )}
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField label="Taxes spreadsheet row" value={f.taxesRow} onChange={set("taxesRow")} />
          <TextField label="Money received date (YYYY-MM-DD)" value={f.payoutDate} onChange={set("payoutDate")} maxLength={10} />
          <TextField label="Bundle name (spreadsheet column AE — filled in from the bundle when written)" value={f.bundleName} onChange={set("bundleName")} maxLength={500} />
          <TextField label="Invoice (spreadsheet column AF)" value={f.invoice} onChange={set("invoice")} maxLength={500} />
          <TextField label="eBay listing ID" value={f.ebayListingId} onChange={set("ebayListingId")} maxLength={64} />
          <TextField label="Vinted listing ID" value={f.vintedListingId} onChange={set("vintedListingId")} maxLength={64} />
        </div>
        <p className="mt-2 text-sm text-[var(--dim)]">
          Last confirmed on the Taxes spreadsheet:{" "}
          {item.taxesSyncedAt ? fmtWhen(item.taxesSyncedAt) : "not yet"} ·
          Sale last synced:{" "}
          {item.soldSyncedAt ? fmtWhen(item.soldSyncedAt) : "not yet"}
        </p>

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Recheck
        </h3>
        {item.recheckUsed ? (
          <p className="text-sm text-[var(--dim)]">
            Recheck already used{item.recheckReason ? <> — reason given: “{item.recheckReason}”</> : ""}.
            Edit the identification or price directly above.
          </p>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              {...FIELDS.requestRecheck.reason}
              className={inputCls}
              placeholder="Why should this be rechecked?"
              aria-label="Recheck reason"
              value={recheckReason}
              onChange={(e) => setRecheckReason(e.target.value)}
            />
            <button
              type="button"
              className={btnCls}
              disabled={recheck.isPending}
              onClick={() => recheck.mutate()}
            >
              Request recheck
            </button>
          </div>
        )}
        {recheckMsg && <p className="mt-2 text-sm text-[var(--warn)]">{recheckMsg}</p>}

        <h3 className="mt-5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          History
        </h3>
        <p className="mt-1 mb-2 text-sm text-[var(--dim)]">
          Everything that's happened to this item — approvals, corrections,
          moves and merges. Muse's original identification and price stay on
          the item itself, so nothing here overwrites them.
        </p>
        <ItemHistory itemId={item.id} />

        <div className="mt-6 flex gap-2">
          <button
            type="button"
            className={btnPrimaryCls}
            disabled={save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving…" : "Save item"}
          </button>
          <button type="button" className={btnCls} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Write to spreadsheet — Josh's write rules (9 Dec 2026): a Bought item is
// written to the Taxes spreadsheet only once he has approved BOTH the ID
// and the price (and the manufacturer/brand from the identification are
// filled in), and only when he presses this button — nothing is written
// automatically, and an item already on the sheet is never written twice.
// After the write, the sheet's own generated eBay/Vinted titles and
// descriptions are pulled back onto the item, ready for the draft upload.
// ---------------------------------------------------------------------------

function WriteToSpreadsheetButton({
  item,
  compact = false,
}: {
  item: Item;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const write = useMutation({
    mutationFn: async () =>
      await api.writeItemToSpreadsheet({ itemId: item.id }),
    onSuccess: (res) => {
      setConfirming(false);
      if (res.ok) {
        setFailed(null);
        setResult(
          res.ebayTitle
            ? `Written to spreadsheet row ${res.taxesRow} — the sheet's eBay and Vinted titles and descriptions are now on this item, ready for the eBay and Vinted draft upload.`
            : `Written to spreadsheet row ${res.taxesRow}. The sheet's titles and descriptions hadn't come back yet — they'll show here after the next spreadsheet update.`,
        );
        queryClient.invalidateQueries({ queryKey: ["flipping"] });
        queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
      } else {
        setResult(null);
        setFailed(res.error ?? "Couldn't write to the spreadsheet.");
      }
    },
    onError: (error) => {
      setConfirming(false);
      setFailed(
        error instanceof Error && error.message.trim() !== ""
          ? `Couldn't write to the spreadsheet. ${error.message}`
          : "Couldn't write to the spreadsheet — try again in a moment.",
      );
    },
  });
  const name = displayName(item) || "Unnamed item";
  if (item.taxesRow != null) {
    return (
      <span className="text-sm text-[var(--dim)]">
        On the spreadsheet · row{" "}
        <span className="font-mono text-[var(--text)]">{item.taxesRow}</span>
      </span>
    );
  }
  const blockers: string[] = [];
  if (!item.idApproved) blockers.push("ID approved");
  if (!item.priceApproved) blockers.push("price approved");
  if (!item.manufacturer?.trim() || !item.brand?.trim()) {
    blockers.push("manufacturer + brand filled in");
  }
  if (blockers.length > 0) {
    return (
      <div className={compact ? "" : "flex flex-col gap-1"}>
        <button
          type="button"
          className={btnCls}
          disabled
          aria-label={`Write ${name} to spreadsheet (not ready)`}
        >
          Write to spreadsheet
        </button>
        <span className="text-xs text-[var(--dim)]">
          Needs: {blockers.join(" · ")}
        </span>
      </div>
    );
  }
  return (
    <div className={compact ? "" : "flex flex-col gap-1"}>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-[var(--text)]">
            Write this item to the Taxes spreadsheet?
          </span>
          <button
            type="button"
            className={btnPrimaryCls}
            disabled={write.isPending}
            onClick={() => write.mutate()}
            aria-label={`Confirm write ${name} to spreadsheet`}
          >
            {write.isPending ? "Writing…" : "Write it"}
          </button>
          <button
            type="button"
            className={btnCls}
            onClick={() => setConfirming(false)}
            aria-label="Cancel write to spreadsheet"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={btnPrimaryCls}
          onClick={() => setConfirming(true)}
          aria-label={`Write ${name} to spreadsheet`}
        >
          Write to spreadsheet
        </button>
      )}
      {result && <p className="text-xs text-[var(--accent)]">{result}</p>}
      {failed && <p className="text-xs text-[var(--bad)]">{failed}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Item card
// ---------------------------------------------------------------------------

function ItemCard({
  item,
  photos,
  listingTitle,
  selected,
  onToggleSelect,
  onEdit,
}: {
  item: Item;
  photos: Photo[];
  listingTitle: string | null;
  selected: boolean;
  onToggleSelect: (id: number) => void;
  onEdit: (item: Item) => void;
}) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["flipping"] });
  const update = useMutation({
    mutationFn: async (fields: Parameters<typeof api.updateItem>[0]["fields"]) =>
      await api.updateItem({ id: item.id, fields }),
    onSuccess: invalidate,
  });
  const photoRef = useRef<HTMLInputElement>(null);
  const uploadPhoto = useMutation({
    mutationFn: async (file: File) => {
      const { dataBase64, mimeType } = await fileToBase64(file);
      return await api.uploadPhoto({
        bundleId: item.bundleId,
        itemId: item.id,
        dataBase64,
        mimeType,
      });
    },
    onSuccess: invalidate,
  });
  const deleteItem = useMutation({
    mutationFn: async () => await api.deleteItem({ id: item.id }),
    onSuccess: invalidate,
  });
  const [confirmDeleteItem, setConfirmDeleteItem] = useState(false);
  // Bought items carry ONE price: the listed price. It starts from Josh's
  // price where he set one, otherwise Muse's suggested (median) price,
  // and he can edit it inline; the draft is only what's being typed.
  const effectiveListed = item.listedPrice ?? item.joshPrice ?? item.priceMid;
  const [listedDraft, setListedDraft] = useState<string | null>(null);
  const listedShown =
    listedDraft ?? (effectiveListed == null ? "" : String(effectiveListed));
  const commitListed = () => {
    if (listedDraft == null) return;
    const v = numOrNull(listedDraft);
    setListedDraft(null);
    if (v !== item.listedPrice) update.mutate({ listedPrice: v });
  };

  const needsId = !item.idApproved;
  const needsPrice = !item.priceApproved;
  const name = displayName(item) || "Unnamed item";
  const nextStage: { key: Stage; label: string } | null =
    item.stage === "prospects"
      ? { key: "potential", label: "Potential" }
      : item.stage === "potential"
        ? { key: "bought", label: "Bought" }
        : item.stage === "uploaded"
          ? { key: "sold", label: "Sold" }
          : null;
  // Bought "what's left to do" checklist. The draft-upload gate is: ID
  // approved, price approved, at least one photo uploaded, and Condition
  // and Packaging filled in. There is no send button: the moment the gate
  // is complete the item queues itself for Muse; if a gate item is later
  // removed, it unqueues itself.
  const conditionSet = Boolean(item.condition?.trim());
  const packagingSet = Boolean(item.packaging?.trim());
  const draftDone =
    item.draftState === "draft_uploaded" ||
    item.listedState === "live" ||
    item.listedState === "ended";
  const prepSteps: { label: string; done: boolean }[] =
    item.stage === "bought"
      ? [
          { label: "ID approved", done: item.idApproved },
          { label: "Price approved", done: item.priceApproved },
          { label: "Photos uploaded", done: photos.length > 0 },
          { label: "Condition filled in", done: conditionSet },
          { label: "Packaging filled in", done: packagingSet },
          {
            label: "Written to the Taxes spreadsheet",
            done: item.taxesRow != null,
          },
          {
            label: "Queued for Muse draft upload",
            done: item.draftState !== "not_sent" || draftDone,
          },
        ]
      : [];

  return (
    <div
      className={`rounded-xl border bg-[var(--surface)] p-3 ${
        item.dropped ? "opacity-60" : ""
      }`}
      style={{ borderColor: "var(--border)" }}
    >
      <div className="flex gap-3">
        <label className="flex items-start pt-1" aria-label={`Select ${name}`}>
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={selected}
            onChange={() => onToggleSelect(item.id)}
          />
        </label>
        <div className="flex shrink-0 flex-col items-center gap-1">
          {item.referenceUrl ? (
            <img
              src={item.referenceUrl}
              alt="Reference image of the proposed figure"
              className="h-16 w-16 rounded-lg border border-[var(--accent)] object-cover"
            />
          ) : (
            <div
              className="flex h-16 w-16 items-center justify-center rounded-lg border border-dashed border-[var(--dim)] px-1 text-center text-[10px] leading-tight text-[var(--dim)]"
              aria-label="No reference image yet"
            >
              No reference image yet
            </div>
          )}
          <span className="text-[10px] font-medium text-[var(--dim)]">
            Reference — not your item
          </span>
          {photos.map((p, i) => (
            <div key={p.id} className="flex flex-col items-center gap-1">
              <DeletablePhoto
                photo={p}
                alt={`Your photo ${i + 1} of this item`}
                thumbClassName="h-16 w-16 rounded-lg border border-[var(--border)] object-cover"
              />
              <span className="text-[10px] font-medium text-[var(--dim)]">Your photo</span>
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-[var(--text)]">{name}</span>
            {item.dropped && <Chip tone="bad">Dropped</Chip>}
            {parseMergedFrom(item).length > 0 && (
              <Chip tone="dim">Combined item</Chip>
            )}
            {listingTitle && <Chip tone="dim">In listing: {listingTitle}</Chip>}
            {(item.stage === "bought" || item.stage === "uploaded") && item.listedState === "live" && (
              <Chip tone="ok">Live</Chip>
            )}
            {item.stage === "bought" &&
              item.draftState === "queued" &&
              item.listedState !== "live" && (
                <Chip tone="warn">Queued for Muse draft upload</Chip>
              )}
            {item.stage === "bought" &&
              item.draftState === "draft_uploaded" &&
              item.listedState !== "live" &&
              item.listedState !== "ended" && (
                <Chip tone="ok">Draft uploaded</Chip>
              )}
            {item.stage === "bought" && item.listedState === "unlisted" && (
              <Chip tone="dim">Not listed</Chip>
            )}
            {(item.stage === "bought" || item.stage === "uploaded") && item.listedState === "ended" && (
              <Chip tone="bad">Ended</Chip>
            )}
          </div>
          <p className="mt-0.5 text-sm text-[var(--dim)]">
            {item.ref && <span className="font-mono">{item.ref} · </span>}
            {item.seriesUncertain && "Series uncertain · "}
            {item.year != null && `${item.year} · `}
            {item.confidence && `confidence: ${item.confidence}`}
            {!item.series && "Series not set"}
          </p>
          {item.stage === "bought" || item.stage === "uploaded" ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <label
                className="text-sm text-[var(--dim)]"
                htmlFor={`listed-price-${item.id}`}
              >
                Listed price £
              </label>
              <input
                id={`listed-price-${item.id}`}
                className="w-24 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 font-mono text-sm text-[var(--text)]"
                inputMode="decimal"
                aria-label={`Listed price for ${name}`}
                value={listedShown}
                onChange={(e) => setListedDraft(e.target.value)}
                onBlur={commitListed}
                onKeyDown={(e) => {
                  if (e.key === "Enter")
                    (e.target as HTMLInputElement).blur();
                }}
              />
            </div>
          ) : item.stage !== "sold" ? (
            <>
              <p className="mt-1 font-mono text-sm text-[var(--text)]">
                Suggested {gbp(item.priceMid ?? item.listedPrice)}
                {item.joshPrice != null && (
                  <span className="text-[var(--dim)]"> · yours {gbp(item.joshPrice)}</span>
                )}
              </p>
              {(item.priceLow != null || item.priceMid != null || item.priceHigh != null) && (
                <p className="font-mono text-xs text-[var(--dim)]">
                  Evidence: low {gbp(item.priceLow)} · median {gbp(item.priceMid)} · high{" "}
                  {gbp(item.priceHigh)}
                  {(item.priceLow == null || item.priceHigh == null) &&
                    " (only a single suggested figure was recorded)"}
                </p>
              )}
              {item.priceRationale && (
                <p className="text-xs text-[var(--dim)]">{item.priceRationale}</p>
              )}
              {item.priceBasis && (
                <p className="text-xs text-[var(--dim)]">{item.priceBasis}</p>
              )}
            </>
          ) : null}
          {item.stage === "bought" && item.daysSinceListing != null && item.listedDate && (
            <p className="text-xs text-[var(--dim)]">
              Listed {item.daysSinceListing} day{item.daysSinceListing === 1 ? "" : "s"} ago
              {item.onEbay && " · eBay"}
              {item.onVinted && " · Vinted"}
              {effectiveListed != null && ` · ${gbp(effectiveListed)}`}
            </p>
          )}
          {item.stage === "sold" && (
            <p className="font-mono text-sm text-[var(--text)]">
              Sold {gbp(item.soldPrice)}
              {item.total != null && <> · net {gbp(item.total)}</>}
              {item.soldOn && <span className="text-[var(--dim)]"> · {item.soldOn}</span>}
              {item.soldDate && <span className="text-[var(--dim)]"> · {item.soldDate}</span>}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {needsId ? (
              <button
                type="button"
                className={btnCls}
                onClick={() => update.mutate({ idApproved: true })}
              >
                Approve ID
              </button>
            ) : (
              <>
                <Chip tone="ok">ID approved</Chip>
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => update.mutate({ idApproved: false })}
                  aria-label={`Unapprove identification for ${name}`}
                >
                  Unapprove ID
                </button>
              </>
            )}
            {needsPrice ? (
              <button
                type="button"
                className={btnCls}
                onClick={() => update.mutate({ priceApproved: true })}
              >
                Approve price
              </button>
            ) : (
              <>
                <Chip tone="ok">Price approved</Chip>
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => update.mutate({ priceApproved: false })}
                  aria-label={`Unapprove price for ${name}`}
                >
                  Unapprove price
                </button>
              </>
            )}
            <button type="button" className={btnCls} onClick={() => onEdit(item)}>
              Edit
            </button>
            <button
              type="button"
              className={btnCls}
              disabled={uploadPhoto.isPending}
              onClick={() => photoRef.current?.click()}
              aria-label={`Upload a photo of ${name}`}
            >
              {uploadPhoto.isPending ? "Uploading…" : "Upload photo"}
            </button>
            <input
              ref={photoRef}
              type="file"
              accept="image/*"
              aria-label={`Photo file for ${name}`}
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadPhoto.mutate(file);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className={btnCls}
              onClick={() => update.mutate({ dropped: !item.dropped })}
            >
              {item.dropped ? "Restore listing" : "Drop listing"}
            </button>
            {nextStage && (
              <button
                type="button"
                className={btnCls}
                onClick={() => update.mutate({ stage: nextStage.key })}
                aria-label={`Move ${name} to ${nextStage.label}`}
              >
                Move to {nextStage.label}
              </button>
            )}
            {confirmDeleteItem ? (
              <>
                <span className="self-center text-sm font-medium text-[var(--bad)]">
                  Delete this item?
                </span>
                <button
                  type="button"
                  className={btnCls}
                  disabled={deleteItem.isPending}
                  onClick={() => deleteItem.mutate()}
                  aria-label={`Confirm delete ${name}`}
                >
                  {deleteItem.isPending ? "Deleting…" : "Delete item"}
                </button>
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => setConfirmDeleteItem(false)}
                  aria-label="Cancel delete item"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className={btnCls}
                onClick={() => setConfirmDeleteItem(true)}
                aria-label={`Delete ${name}`}
              >
                Delete item
              </button>
            )}
          </div>
          {(item.stage === "bought" || item.stage === "uploaded") && !item.dropped && (
            <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
              {prepSteps.length > 0 && (
              <ol className="flex flex-col gap-0.5">
                {prepSteps.map((s) => (
                  <li key={s.label} className="text-sm text-[var(--dim)]">
                    <span aria-hidden="true">{s.done ? "✓ " : "○ "}</span>
                    <span className={s.done ? "text-[var(--text)]" : ""}>
                      {s.label}
                    </span>
                  </li>
                ))}
              </ol>
              )}
              <div className="mt-2">
                <WriteToSpreadsheetButton item={item} />
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(item.listedState === "draft" ||
                  item.draftState === "draft_uploaded") && (
                  <button
                    type="button"
                    className={btnCls}
                    onClick={() =>
                      update.mutate({
                        listedState: "live",
                        listedDate:
                          item.listedDate ??
                          new Date().toISOString().slice(0, 10),
                      })
                    }
                  >
                    Mark listed (live)
                  </button>
                )}
                {item.listedState === "live" && (
                  <button
                    type="button"
                    className={btnCls}
                    onClick={() => update.mutate({ listedState: "ended" })}
                  >
                    Mark ended
                  </button>
                )}
              </div>
              <div className="mt-2 flex flex-wrap gap-3">
                <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                  <input
                    type="checkbox"
                    className="h-5 w-5"
                    checked={item.onEbay}
                    onChange={(e) =>
                      update.mutate({ onEbay: e.target.checked })
                    }
                  />
                  Listed on eBay
                </label>
                <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                  <input
                    type="checkbox"
                    className="h-5 w-5"
                    checked={item.onVinted}
                    onChange={(e) =>
                      update.mutate({ onVinted: e.target.checked })
                    }
                  />
                  Listed on Vinted
                </label>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Photo assignment row (bundle photo -> item)
// ---------------------------------------------------------------------------

function PhotoAssign({
  photo,
  items,
}: {
  photo: Photo;
  items: Item[];
}) {
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<string>("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const assign = useMutation({
    mutationFn: async (itemId: number | null) =>
      await api.assignPhoto({ photoId: photo.id, itemId }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });
  const del = useMutation({
    mutationFn: async () => await api.deletePhoto({ id: photo.id }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });
  const assigned = items.find((i) => i.id === photo.itemId);
  return (
    <div className="flex items-center gap-2">
      <img
        src={photo.url}
        alt="Uploaded bundle photo"
        className="h-14 w-14 rounded-lg border border-[var(--border)] object-cover"
      />
      {assigned ? (
        <>
          <span className="flex-1 text-sm text-[var(--text)]">
            → {displayName(assigned) || "Unnamed item"}
          </span>
          <button type="button" className={btnCls} onClick={() => assign.mutate(null)}>
            Unassign
          </button>
        </>
      ) : (
        <>
          <select
            className={inputCls}
            aria-label="Assign photo to item"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">Assign to item…</option>
            {items.map((i) => (
              <option key={i.id} value={i.id}>
                {displayName(i) || "Unnamed item"}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={btnCls}
            disabled={target === ""}
            onClick={() => assign.mutate(Number(target))}
          >
            Assign
          </button>
        </>
      )}
      {confirmDelete ? (
        <>
          <span className="text-sm font-medium text-[var(--bad)]">
            Delete this photo?
          </span>
          <button
            type="button"
            className={btnCls}
            disabled={del.isPending}
            onClick={() => del.mutate()}
            aria-label="Confirm delete photo"
          >
            {del.isPending ? "Deleting…" : "Delete"}
          </button>
          <button
            type="button"
            className={btnCls}
            onClick={() => setConfirmDelete(false)}
            aria-label="Cancel delete photo"
          >
            Cancel
          </button>
        </>
      ) : (
        <button
          type="button"
          className={btnCls}
          onClick={() => setConfirmDelete(true)}
          aria-label="Delete photo"
        >
          Delete
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Combined listing card — a listing that groups several items (e.g. the
// three Reflectors) condenses into ONE card inside its bundle by default.
// The individual items are hidden until "Show items" is tapped, so editing,
// approval and photos for each member stay reachable without the bundle
// showing one card per member plus a separate combined entry.
// ---------------------------------------------------------------------------

function CombinedListingCard({
  listing,
  members,
  photos,
  selected,
  onToggleSelect,
  onEdit,
  expanded,
  onToggleExpanded,
}: {
  listing: Listing;
  members: Item[];
  photos: Photo[];
  selected: Set<number>;
  onToggleSelect: (id: number) => void;
  onEdit: (item: Item) => void;
  expanded: boolean;
  onToggleExpanded: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["flipping"] });
  const update = useMutation({
    mutationFn: async (args: Parameters<typeof api.updateListing>[0]) =>
      await api.updateListing(args),
    onSuccess: invalidate,
  });
  const dissolve = useMutation({
    mutationFn: async (id: number) => await api.dissolveListing({ id }),
    onSuccess: invalidate,
  });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const combinedPrice =
    listing.listedPrice ??
    (members.length > 0
      ? members.reduce(
          (sum, m) => sum + (m.joshPrice ?? m.priceMid ?? m.listedPrice ?? 0),
          0,
        )
      : null);
  const idApprovedCount = members.filter((m) => m.idApproved).length;
  const priceApprovedCount = members.filter((m) => m.priceApproved).length;
  const title = listing.title.trim() !== "" ? listing.title : "Combined listing";

  return (
    <div
      className="rounded-xl border-2 bg-[var(--surface)] p-3"
      style={{ borderColor: "var(--accent)" }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-[var(--text)]">{title}</span>
        <Chip tone="dim">
          {members.length} item{members.length === 1 ? "" : "s"} combined
        </Chip>
        <Chip tone={listing.state === "live" ? "ok" : "dim"}>
          {listing.state}
        </Chip>
        {combinedPrice != null && combinedPrice > 0 && (
          <span className="font-mono text-sm text-[var(--text)]">
            {gbp(combinedPrice)}
            {listing.listedPrice == null && (
              <span className="text-[var(--dim)]"> (items total)</span>
            )}
          </span>
        )}
        {listing.onEbay && <Chip tone="dim">eBay</Chip>}
        {listing.onVinted && <Chip tone="dim">Vinted</Chip>}
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]">
        {members.map((m) => displayName(m) || "Unnamed item").join(" + ")}
      </p>
      <p className="mt-0.5 text-xs text-[var(--dim)]">
        ID approved {idApprovedCount}/{members.length} · Price approved{" "}
        {priceApprovedCount}/{members.length}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimaryCls}
          onClick={() => onToggleExpanded(listing.id)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Hide" : "Show"} items in ${title}`}
        >
          {expanded
            ? "Hide items"
            : `Show items (${members.length})`}
        </button>
        {listing.state !== "live" ? (
          <button
            type="button"
            className={btnCls}
            onClick={() => update.mutate({ id: listing.id, state: "live" })}
          >
            Mark live
          </button>
        ) : (
          <button
            type="button"
            className={btnCls}
            onClick={() => update.mutate({ id: listing.id, state: "ended" })}
          >
            Mark ended
          </button>
        )}
        <button
          type="button"
          className={btnCls}
          onClick={() =>
            update.mutate({ id: listing.id, onEbay: !listing.onEbay })
          }
        >
          {listing.onEbay ? "Remove eBay" : "Add eBay"}
        </button>
        <button
          type="button"
          className={btnCls}
          onClick={() =>
            update.mutate({ id: listing.id, onVinted: !listing.onVinted })
          }
        >
          {listing.onVinted ? "Remove Vinted" : "Add Vinted"}
        </button>
        <button
          type="button"
          className={btnCls}
          onClick={() => dissolve.mutate(listing.id)}
        >
          Split back into singles
        </button>
        {confirmDelete ? (
          <>
            <span className="self-center text-sm font-medium text-[var(--bad)]">
              Delete this listing? The items stay, as individual listings.
            </span>
            <button
              type="button"
              className={btnCls}
              disabled={dissolve.isPending}
              onClick={() => dissolve.mutate(listing.id)}
              aria-label={`Confirm delete listing ${title}`}
            >
              {dissolve.isPending ? "Deleting…" : "Delete listing"}
            </button>
            <button
              type="button"
              className={btnCls}
              onClick={() => setConfirmDelete(false)}
              aria-label="Cancel delete listing"
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className={btnCls}
            onClick={() => setConfirmDelete(true)}
            aria-label={`Delete listing ${title}`}
          >
            Delete listing
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border)] pt-3">
          {members.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              photos={photos.filter((p) => p.itemId === item.id)}
              listingTitle={title}
              selected={selected.has(item.id)}
              onToggleSelect={onToggleSelect}
              onEdit={onEdit}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bundle section
// ---------------------------------------------------------------------------

function BundleSection({
  bundle,
  items,
  photos,
  listings,
  itemsById,
  listingsById,
  selected,
  onToggleSelect,
  onEdit,
}: {
  bundle: Bundle | null;
  items: Item[];
  photos: Photo[];
  listings: Listing[];
  itemsById: Map<number, Item>;
  listingsById: Map<number, Listing>;
  selected: Set<number>;
  onToggleSelect: (id: number) => void;
  onEdit: (item: Item) => void;
}) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["flipping"] });
  const [newItemName, setNewItemName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [expandedListings, setExpandedListings] = useState<Set<number>>(
    new Set(),
  );
  const toggleExpandedListing = (id: number) =>
    setExpandedListings((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const fileRef = useRef<HTMLInputElement>(null);

  const addItem = useMutation({
    mutationFn: async () =>
      await api.addItem({
        bundleId: bundle?.id ?? null,
        item: newItemName,
        stage: (bundle?.stage ?? items[0]?.stage ?? "prospects") as Stage,
      }),
    onSuccess: () => {
      setNewItemName("");
      invalidate();
    },
  });
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) {
        const { dataBase64, mimeType } = await fileToBase64(file);
        await api.uploadPhoto({
          bundleId: bundle?.id ?? null,
          itemId: null,
          dataBase64,
          mimeType,
        });
      }
    },
    onSuccess: invalidate,
  });
  const moveBundle = useMutation({
    mutationFn: async (stage: Stage) =>
      await api.updateBundle({ id: bundle?.id ?? 0, stage }),
    onSuccess: invalidate,
  });
  const deleteBundle = useMutation({
    mutationFn: async (deleteItems: boolean) =>
      await api.deleteBundle({ id: bundle?.id ?? 0, deleteItems }),
    onSuccess: () => {
      setConfirmDelete(false);
      invalidate();
    },
  });

  const bundlePhotos = photos.filter(
    (p) => (p.bundleId ?? null) === (bundle?.id ?? null),
  );
  const endsSoon =
    bundle?.endsAt != null &&
    bundle.stage === "potential" &&
    new Date(bundle.endsAt).getTime() - Date.now() < 3600_000 &&
    new Date(bundle.endsAt).getTime() > Date.now();

  return (
    <section className="mb-5">
      {bundle && (
        <div className="mb-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-[var(--text)]">
              {bundle.title || "Untitled bundle"}
            </h3>
            {bundle.ref && (
              <span className="font-mono text-xs text-[var(--dim)]">
                {bundle.ref}
              </span>
            )}
            {bundle.source && <Chip tone="dim">{bundle.source}</Chip>}
            {bundle.purchasePrice != null && (
              <span className="font-mono text-sm text-[var(--text)]">
                Paid {gbp(bundle.purchasePrice)}
              </span>
            )}
            {endsSoon && <Chip tone="warn">Ends within the hour</Chip>}
          </div>
          {bundle.sourceUrl && (
            <a
              href={bundle.sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-[var(--accent)] underline"
            >
              View original listing
            </a>
          )}
          {bundle.endsAt && bundle.stage === "potential" && (
            <p className="text-sm text-[var(--dim)]">
              {bundle.listingType === "auction" ? "Auction" : "Listing"} ends{" "}
              {new Date(bundle.endsAt).toLocaleString()}
            </p>
          )}
          {bundle.purchaseNote && (
            <p className="mt-1 text-sm text-[var(--dim)]">{bundle.purchaseNote}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {bundle.stage !== "sold" && (
              <button
                type="button"
                className={btnCls}
                onClick={() => {
                  const order: Stage[] = ["prospects", "potential", "bought", "uploaded", "sold"];
                  const next = order[order.indexOf(bundle.stage) + 1];
                  if (next) moveBundle.mutate(next);
                }}
              >
                Move bundle to{" "}
                {bundle.stage === "prospects"
                  ? "Potential"
                  : bundle.stage === "potential"
                    ? "Bought"
                    : bundle.stage === "bought"
                      ? "Uploaded"
                      : "Sold"}
              </button>
            )}
            <button type="button" className={btnCls} onClick={() => setConfirmDelete(true)}>
              Delete bundle
            </button>
          </div>
          {confirmDelete && (
            <div className="mt-3 rounded-lg border border-[var(--bad)] p-3">
              <p className="text-sm font-semibold text-[var(--text)]">
                Delete “{bundle.title || "Untitled bundle"}”?
              </p>
              <p className="mt-1 text-sm text-[var(--dim)]">
                The bundle itself goes away, but its {items.length} item
                {items.length === 1 ? "" : "s"} are <strong>not</strong>{" "}
                deleted — they stay in this tab as ungrouped items, and their
                photos stay too. Or delete the items along with the bundle.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={btnCls}
                  disabled={deleteBundle.isPending}
                  onClick={() => deleteBundle.mutate(false)}
                >
                  Delete bundle, keep items
                </button>
                <button
                  type="button"
                  className={btnCls}
                  disabled={deleteBundle.isPending}
                  onClick={() => deleteBundle.mutate(true)}
                >
                  Delete bundle and its items
                </button>
                <button
                  type="button"
                  className={btnPrimaryCls}
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {(() => {
          // Items that belong to a combined listing condense into that
          // listing's single card (rendered where its first member sits);
          // the members themselves only appear when the card is expanded.
          const seenListings = new Set<number>();
          const nodes: React.ReactNode[] = [];
          for (const item of items) {
            if (item.listingId != null) {
              if (seenListings.has(item.listingId)) continue;
              seenListings.add(item.listingId);
              const listing = listingsById.get(item.listingId);
              const members = items.filter(
                (i) => i.listingId === item.listingId,
              );
              if (listing) {
                nodes.push(
                  <CombinedListingCard
                    key={`listing-${listing.id}`}
                    listing={listing}
                    members={members}
                    photos={photos}
                    selected={selected}
                    onToggleSelect={onToggleSelect}
                    onEdit={onEdit}
                    expanded={expandedListings.has(listing.id)}
                    onToggleExpanded={toggleExpandedListing}
                  />,
                );
              } else {
                // Listing row missing (shouldn't happen): fall back to
                // showing the members individually so nothing is hidden.
                for (const m of members) {
                  nodes.push(
                    <ItemCard
                      key={m.id}
                      item={m}
                      photos={photos.filter((p) => p.itemId === m.id)}
                      listingTitle="combined"
                      selected={selected.has(m.id)}
                      onToggleSelect={onToggleSelect}
                      onEdit={onEdit}
                    />,
                  );
                }
              }
              continue;
            }
            nodes.push(
              <ItemCard
                key={item.id}
                item={item}
                photos={photos.filter((p) => p.itemId === item.id)}
                listingTitle={null}
                selected={selected.has(item.id)}
                onToggleSelect={onToggleSelect}
                onEdit={onEdit}
              />,
            );
          }
          // A combined listing whose members are all outside this section
          // can't happen (listings are filtered to this section's items),
          // but render any leftover listing defensively rather than drop it.
          for (const l of listings) {
            if (seenListings.has(l.id)) continue;
            const members = l.itemIds
              .map((id) => itemsById.get(id))
              .filter((m): m is Item => m != null);
            if (members.length === 0) continue;
            nodes.push(
              <CombinedListingCard
                key={`listing-${l.id}`}
                listing={l}
                members={members}
                photos={photos}
                selected={selected}
                onToggleSelect={onToggleSelect}
                onEdit={onEdit}
                expanded={expandedListings.has(l.id)}
                onToggleExpanded={toggleExpandedListing}
              />,
            );
          }
          return nodes;
        })()}
        {items.length === 0 && (
          <p className="text-sm text-[var(--dim)]">No items here yet.</p>
        )}
      </div>

      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <input
          {...FIELDS.addItem.item}
          className={inputCls}
          placeholder="Add an item (e.g. another figure in this bundle)"
          aria-label="New item name"
          value={newItemName}
          onChange={(e) => setNewItemName(e.target.value)}
        />
        <button
          type="button"
          className={btnCls}
          disabled={addItem.isPending}
          onClick={() => addItem.mutate()}
        >
          Add item
        </button>
      </div>

      <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
        <span className="text-sm font-semibold text-[var(--text)]">
          Photos for this {bundle ? "bundle" : "group"}
        </span>
        <p className="mt-1 text-sm text-[var(--dim)]">
          1. Tap “Upload photos” and pick one or more photos of the bundle —
          you can take new ones or choose from your library.
          <br />
          2. Each photo appears below; use “Assign to item…” to attach it to
          the right figure.
          <br />
          For a photo of just one item, use the “Upload photo” button on that
          item's card instead — it attaches straight to the item.
        </p>
        <button
          type="button"
          className={`${btnPrimaryCls} mt-2`}
          disabled={upload.isPending}
          onClick={() => fileRef.current?.click()}
        >
          {upload.isPending ? "Uploading…" : "Upload photos"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          aria-label="Upload bundle photos"
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) upload.mutate(files);
            e.target.value = "";
          }}
        />
        <div className="mt-2 flex flex-col gap-2">
          {bundlePhotos.map((p) => (
            <PhotoAssign key={p.id} photo={p} items={items} />
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Add bundle form
// ---------------------------------------------------------------------------

function AddBundleForm({ stage, onDone }: { stage: Stage; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [source, setSource] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [price, setPrice] = useState("");
  const [listingType, setListingType] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const add = useMutation({
    mutationFn: async () =>
      await api.addBundle({
        title,
        source,
        sourceUrl: sourceUrl || null,
        stage,
        purchasePrice: numOrNull(price),
        listingType: listingType || null,
        endsAt: endsAt ? new Date(endsAt).toISOString() : null,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
      onDone();
    },
  });
  return (
    <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={labelCls} htmlFor="nb-title">Bundle / item title</label>
          <input id="nb-title" {...FIELDS.addBundle.title} className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="nb-source">Source (eBay, Vinted…)</label>
          <input id="nb-source" {...FIELDS.addBundle.source} className={inputCls} value={source} onChange={(e) => setSource(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="nb-url">Listing URL</label>
          <input id="nb-url" {...FIELDS.addBundle.sourceUrl} className={inputCls} value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="nb-price">Price (£)</label>
          <input id="nb-price" className={inputCls} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </div>
        {stage === "potential" && (
          <>
            <div>
              <label className={labelCls} htmlFor="nb-type">Listing type</label>
              <select id="nb-type" className={inputCls} value={listingType} onChange={(e) => setListingType(e.target.value)}>
                <option value="">Not set</option>
                <option value="auction">Auction</option>
                <option value="buy_it_now">Buy It Now</option>
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="nb-ends">Ends at</label>
              <input id="nb-ends" type="datetime-local" className={inputCls} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            </div>
          </>
        )}
      </div>
      <div className="mt-3 flex gap-2">
        <button type="button" className={btnPrimaryCls} disabled={add.isPending} onClick={() => add.mutate()}>
          Add to {STAGES.find((s) => s.key === stage)?.label}
        </button>
        <button type="button" className={btnCls} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add a single item with NO bundle — for one-off prospects and purchases
// that didn't come as part of a lot. The item lands ungrouped in the
// current tab; everything else about it is filled in via Edit, same as
// any bundle item.
// ---------------------------------------------------------------------------

function AddLooseItemForm({
  stage,
  onDone,
}: {
  stage: Stage;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: async () =>
      await api.addItem({ bundleId: null, item: name.trim(), stage }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
      onDone();
    },
  });
  const submit = () => {
    if (!name.trim()) {
      setNameError(
        "Give the item a name first — you can change it later in Edit.",
      );
      return;
    }
    setNameError(null);
    add.mutate();
  };
  return (
    <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <p className="mb-2 text-sm text-[var(--dim)]">
        Adds one item straight into{" "}
        {STAGES.find((s) => s.key === stage)?.label}, with no bundle — for
        single purchases and one-off prospects. Fill in its details
        afterwards with Edit, exactly like a bundle item.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="flex-1">
          <label className={labelCls} htmlFor="ni-name">
            Item name
          </label>
          <input
            id="ni-name"
            {...FIELDS.addItem.item}
            className={inputCls}
            placeholder="e.g. Optimus Prime"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
          />
          {nameError && (
            <p className="mt-1 text-sm text-[var(--bad)]">{nameError}</p>
          )}
        </div>
        <div className="flex items-end gap-2">
          <button
            type="button"
            className={btnPrimaryCls}
            disabled={add.isPending}
            onClick={submit}
          >
            {add.isPending
              ? "Adding…"
              : `Add item to ${STAGES.find((s) => s.key === stage)?.label}`}
          </button>
          <button type="button" className={btnCls} onClick={onDone}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Taxes spreadsheet view — every Taxes Listings field for the items in the
// current tab, one row per item, edited inline in the cell. Cells save when
// you tap/click out of them (or press Enter); dropdowns and checkboxes save
// straight away. Nothing is mandatory: clearing a cell clears the field.
// Days Since Listing and Total are worked out from the other fields, so
// they are shown read-only, exactly like the spreadsheet formulas.
// Editing eBay/Vinted titles or descriptions here counts as Josh's own
// wording for that platform (same as in the item editor), so the generated
// copy stops overwriting it. On Bought items the Listed price cell shows
// the effective price (listed, else Josh's, else suggested) and saving a
// different figure writes it as the listed price — the server then takes
// the price approval off until it is re-approved, same as everywhere else.
//
// The view is split in two. "Already on spreadsheet" is a mirror of the
// Taxes Listings tab itself — the sheet's own values, including rows
// that were never app items — split by tab on the stock rule (sold →
// Sold, listed but not sold → Uploaded, everything else → Bought) so
// Josh can see what's on his spreadsheet without opening it. "To be
// uploaded to spreadsheet" is this tab's app items with no Listings row
// recorded yet, in the editable table. The "Update from the Taxes
// spreadsheet" button reads the whole Listings tab, replaces the mirror
// with what it read, and records the row each matched app item sits on
// (which is what moves items out of the "to be uploaded" section); it
// also pulls each linked item's listing/sale details and the
// sheet-generated eBay/Vinted titles and descriptions back into the
// item, and restores the link of any item that was imported from a
// sheet row (an item is on the spreadsheet or not — never both). The
// update only reads the sheet; writing is separate and deliberate — a
// Bought item with ID + price approved gets a "Write to spreadsheet"
// button (card, editor and the table's Spreadsheet column) that writes
// its one row (its own columns only — the sheet generates the titles
// and descriptions) and pulls the sheet-generated copy back. Both
// tables scroll inside their own frame — sideways to the rest of the
// fields and down through the rows — with the column headers frozen
// at the top of the frame and the first column pinned at the left.
// ---------------------------------------------------------------------------

type ItemFields = Parameters<typeof api.updateItem>[0]["fields"];

const cellInputCls =
  "w-full min-w-28 rounded-md border border-transparent bg-transparent px-2 py-1.5 text-sm text-[var(--text)] hover:border-[var(--border)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none";
const cellNumCls = `${cellInputCls} min-w-20 font-mono`;
const cellAreaCls = `${cellInputCls} min-w-44`;
const cellSelectCls =
  "w-full min-w-32 rounded-md border border-transparent bg-transparent px-1 py-1.5 text-sm text-[var(--text)] hover:border-[var(--border)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none";
const thCls =
  "whitespace-nowrap px-2 py-2 text-left text-xs font-semibold text-[var(--dim)]";
// Header cells in the spreadsheet tables: frozen to the top of the
// table's own scroll frame, so the column names stay visible however
// far down the table is scrolled. The corner cell (first column) is
// frozen both ways and sits above everything else.
const thHeadCls = `${thCls} sticky top-0 z-20 bg-[var(--surface)]`;
const thCornerCls = `${thCls} sticky left-0 top-0 z-30 bg-[var(--surface)]`;
// The frame both spreadsheet tables scroll inside: sideways to the
// rest of the fields and down through the rows, with the scrollbar
// always in view at the frame's edge (see .sheet-scroll in theme.css).
const sheetFrameCls =
  "sheet-scroll overflow-auto max-h-[70vh] rounded-xl border border-[var(--border)] bg-[var(--surface)]";
const tdCls = "px-1 py-1 align-top";

function TableTextCell({
  value,
  ariaLabel,
  onCommit,
  area = false,
  maxLength,
}: {
  value: string;
  ariaLabel: string;
  onCommit: (v: string) => void;
  area?: boolean;
  maxLength?: number;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(value);
  }, [value, focused]);
  const commit = () => {
    setFocused(false);
    if (draft !== value) onCommit(draft);
  };
  if (area) {
    return (
      <textarea
        className={cellAreaCls}
        rows={2}
        aria-label={ariaLabel}
        value={draft}
        maxLength={maxLength}
        onFocus={() => setFocused(true)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
      />
    );
  }
  return (
    <input
      className={cellInputCls}
      aria-label={ariaLabel}
      value={draft}
      maxLength={maxLength}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

function TableNumCell({
  value,
  ariaLabel,
  onCommit,
}: {
  value: number | null;
  ariaLabel: string;
  onCommit: (v: number | null) => void;
}) {
  const shown = value == null ? "" : String(value);
  const [draft, setDraft] = useState(shown);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(shown);
  }, [shown, focused]);
  const commit = () => {
    setFocused(false);
    const v = numOrNull(draft);
    if (v !== value) onCommit(v);
  };
  return (
    <input
      className={cellNumCls}
      inputMode="decimal"
      aria-label={ariaLabel}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

function TableSelectCell({
  value,
  ariaLabel,
  options,
  onCommit,
}: {
  value: string;
  ariaLabel: string;
  options: string[];
  onCommit: (v: string) => void;
}) {
  // A stored value outside the standard options (older free-text entry) is
  // kept as an extra option so it is never silently dropped.
  const extra = value !== "" && !options.includes(value) ? [value] : [];
  return (
    <select
      className={cellSelectCls}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onCommit(e.target.value)}
    >
      <option value="">Not set</option>
      {[...extra, ...options].map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
}

// The editable Taxes-field cells for one app item — Item through Sold
// On, in Listings-tab column order. Shared by the "to be uploaded" table
// (TaxesTable adds its approval / sync columns after these) and the
// spreadsheet mirror: a mirror row linked to an app item is edited
// through the item, so the changes can be pushed back to the sheet with
// "Update to spreadsheet". Days Since Listing and Total are worked out
// from the other fields, so they stay read-only here just as they are
// formulas on the sheet. `stickyFirst` pins the Item cell to the left —
// the mirror table already pins its own Row column, so it passes false.
// The four listing-copy cells (eBay/Vinted titles and descriptions) are
// only editable once the item is on the spreadsheet: before that they
// stay blank, because the sheet's formulas generate that copy when the
// item is written and the write pulls it back onto the item.
function ItemSheetCells({
  item,
  save,
  stickyFirst = true,
}: {
  item: Item;
  save: (id: number, fields: ItemFields) => void;
  stickyFirst?: boolean;
}) {
  const name = displayName(item) || "Unnamed item";
  const s = (v: string | null) => v ?? "";
  // Not on the spreadsheet yet: no listing copy in the app — the sheet
  // generates the titles and descriptions when this item is written.
  const awaitingSheet = item.taxesRow == null;
  const sheetCopyCell = (
    <span className="px-1 text-sm whitespace-nowrap text-[var(--dim)]">
      From the spreadsheet
    </span>
  );
  // On a Bought item the listed price starts from Josh's price where he
  // set one, otherwise Muse's suggested price.
  const listedShown =
    item.stage === "bought" || item.stage === "uploaded"
      ? (item.listedPrice ?? item.joshPrice ?? item.priceMid)
      : item.listedPrice;
  return (
    <>
      <td
        className={
          stickyFirst
            ? `${tdCls} sticky left-0 z-10 min-w-44 bg-[var(--surface)]`
            : `${tdCls} min-w-44`
        }
      >
        <TableTextCell
          value={item.item}
          ariaLabel={`Item name for ${name}`}
          maxLength={300}
          onCommit={(v) => save(item.id, { item: v })}
        />
        {item.ref && (
          <div className="px-1 font-mono text-[10px] text-[var(--dim)]">
            {item.ref}
          </div>
        )}
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.manufacturer)}
          ariaLabel={`Manufacturer for ${name}`}
          maxLength={200}
          onCommit={(v) =>
            save(item.id, { manufacturer: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.brand)}
          ariaLabel={`Brand for ${name}`}
          maxLength={200}
          onCommit={(v) => save(item.id, { brand: v || null })}
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.character)}
          ariaLabel={`Character for ${name}`}
          maxLength={200}
          onCommit={(v) =>
            save(item.id, { character: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.series)}
          ariaLabel={`Series for ${name}`}
          maxLength={300}
          onCommit={(v) => save(item.id, { series: v || null })}
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={item.year}
          ariaLabel={`Year for ${name}`}
          onCommit={(v) => save(item.id, { year: v })}
        />
      </td>
      <td className={tdCls}>
        <TableSelectCell
          value={s(item.accessories)}
          ariaLabel={`Accessories for ${name}`}
          options={ACCESSORIES_OPTIONS}
          onCommit={(v) =>
            save(item.id, { accessories: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableSelectCell
          value={s(item.packaging)}
          ariaLabel={`Packaging for ${name}`}
          options={PACKAGING_OPTIONS}
          onCommit={(v) =>
            save(item.id, { packaging: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableSelectCell
          value={s(item.condition)}
          ariaLabel={`Condition for ${name}`}
          options={CONDITION_OPTIONS}
          onCommit={(v) =>
            save(item.id, { condition: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          area
          value={s(item.conditionNotes)}
          ariaLabel={`Condition notes for ${name}`}
          onCommit={(v) =>
            save(item.id, { conditionNotes: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          area
          value={s(item.additionalComments)}
          ariaLabel={`Additional comments for ${name}`}
          onCommit={(v) =>
            save(item.id, { additionalComments: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        {awaitingSheet ? (
          sheetCopyCell
        ) : (
          <TableTextCell
            value={s(item.ebayTitle)}
            ariaLabel={`eBay title for ${name}`}
            maxLength={500}
            onCommit={(v) =>
              save(item.id, {
                ebayTitle: v || null,
                ebayCopyManual: true,
              })
            }
          />
        )}
      </td>
      <td className={tdCls}>
        {awaitingSheet ? (
          sheetCopyCell
        ) : (
          <TableTextCell
            area
            value={s(item.ebayDescription)}
            ariaLabel={`eBay description for ${name}`}
            onCommit={(v) =>
              save(item.id, {
                ebayDescription: v || null,
                ebayCopyManual: true,
              })
            }
          />
        )}
      </td>
      <td className={tdCls}>
        {awaitingSheet ? (
          sheetCopyCell
        ) : (
          <TableTextCell
            value={s(item.vintedTitle)}
            ariaLabel={`Vinted title for ${name}`}
            maxLength={500}
            onCommit={(v) =>
              save(item.id, {
                vintedTitle: v || null,
                vintedCopyManual: true,
              })
            }
          />
        )}
      </td>
      <td className={tdCls}>
        {awaitingSheet ? (
          sheetCopyCell
        ) : (
          <TableTextCell
            area
            value={s(item.vintedDescription)}
            ariaLabel={`Vinted description for ${name}`}
            onCommit={(v) =>
              save(item.id, {
                vintedDescription: v || null,
                vintedCopyManual: true,
              })
            }
          />
        )}
      </td>
      <td className={tdCls}>
        <TableTextCell
          area
          value={s(item.description)}
          ariaLabel={`Internal description for ${name}`}
          onCommit={(v) =>
            save(item.id, { description: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.listedDate)}
          ariaLabel={`Listed date for ${name}`}
          maxLength={10}
          onCommit={(v) =>
            save(item.id, { listedDate: v || null })
          }
        />
      </td>
      <td className={`${tdCls} px-2`}>
        <span className="font-mono text-sm text-[var(--dim)]">
          {item.daysSinceListing == null
            ? "—"
            : item.daysSinceListing}
        </span>
      </td>
      <td className={`${tdCls} px-2`}>
        <input
          type="checkbox"
          className="h-5 w-5"
          aria-label={`On eBay for ${name}`}
          checked={item.onEbay}
          onChange={(e) =>
            save(item.id, { onEbay: e.target.checked })
          }
        />
      </td>
      <td className={`${tdCls} px-2`}>
        <input
          type="checkbox"
          className="h-5 w-5"
          aria-label={`On Vinted for ${name}`}
          checked={item.onVinted}
          onChange={(e) =>
            save(item.id, { onVinted: e.target.checked })
          }
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={listedShown}
          ariaLabel={`Listed price for ${name}`}
          onCommit={(v) => save(item.id, { listedPrice: v })}
        />
      </td>
      <td className={`${tdCls} px-2`}>
        <input
          type="checkbox"
          className="h-5 w-5"
          aria-label={`Sold for ${name}`}
          checked={item.sold}
          onChange={(e) =>
            save(item.id, { sold: e.target.checked })
          }
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={item.soldPrice}
          ariaLabel={`Sold price for ${name}`}
          onCommit={(v) => save(item.id, { soldPrice: v })}
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.soldDate)}
          ariaLabel={`Sold date for ${name}`}
          maxLength={10}
          onCommit={(v) =>
            save(item.id, { soldDate: v || null })
          }
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={item.shippingCosts}
          ariaLabel={`Shipping costs for ${name}`}
          onCommit={(v) => save(item.id, { shippingCosts: v })}
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={item.protection}
          ariaLabel={`Protection for ${name}`}
          onCommit={(v) => save(item.id, { protection: v })}
        />
      </td>
      <td className={tdCls}>
        <TableNumCell
          value={item.vat}
          ariaLabel={`VAT for ${name}`}
          onCommit={(v) => save(item.id, { vat: v })}
        />
      </td>
      <td className={`${tdCls} px-2`}>
        <span className="font-mono text-sm text-[var(--text)]">
          {gbp(item.total)}
        </span>
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.soldOn)}
          ariaLabel={`Sold on for ${name}`}
          maxLength={120}
          onCommit={(v) => save(item.id, { soldOn: v || null })}
        />
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.payoutDate)}
          ariaLabel={`Money received date for ${name}`}
          maxLength={10}
          onCommit={(v) => save(item.id, { payoutDate: v || null })}
        />
      </td>
      <td className={tdCls}>
        {item.bundleId != null ? (
          <span className="block min-w-32 px-1 py-1.5 text-sm text-[var(--text)]">
            {s(item.bundleName) || "—"}
          </span>
        ) : (
          <TableTextCell
            value={s(item.bundleName)}
            ariaLabel={`Bundle name for ${name}`}
            maxLength={500}
            onCommit={(v) => save(item.id, { bundleName: v || null })}
          />
        )}
      </td>
      <td className={tdCls}>
        <TableTextCell
          value={s(item.invoice)}
          ariaLabel={`Invoice for ${name}`}
          maxLength={500}
          onCommit={(v) => save(item.id, { invoice: v || null })}
        />
      </td>
    </>
  );
}

function TaxesTable({
  items,
  emptyText,
}: {
  items: Item[];
  emptyText: string;
}) {
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: async (args: { id: number; fields: ItemFields }) =>
      await api.updateItem(args),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });
  const save = (id: number, fields: ItemFields) => update.mutate({ id, fields });
  const s = (v: string | null) => v ?? "";

  return (
    <div className="mb-5">
      <div className={sheetFrameCls}>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-[var(--border)]">
              <th scope="col" className={thCornerCls}>
                Item
              </th>
              <th scope="col" className={thHeadCls}>Manufacturer</th>
              <th scope="col" className={thHeadCls}>Brand</th>
              <th scope="col" className={thHeadCls}>Character</th>
              <th scope="col" className={thHeadCls}>Series</th>
              <th scope="col" className={thHeadCls}>Year</th>
              <th scope="col" className={thHeadCls}>Accessories</th>
              <th scope="col" className={thHeadCls}>Packaging</th>
              <th scope="col" className={thHeadCls}>Condition</th>
              <th scope="col" className={thHeadCls}>Condition Notes</th>
              <th scope="col" className={thHeadCls}>Additional Comments</th>
              <th scope="col" className={thHeadCls}>eBay Title</th>
              <th scope="col" className={thHeadCls}>eBay Description</th>
              <th scope="col" className={thHeadCls}>Vinted Title</th>
              <th scope="col" className={thHeadCls}>Vinted Description</th>
              <th scope="col" className={thHeadCls}>Internal description</th>
              <th scope="col" className={thHeadCls}>Listed Date</th>
              <th scope="col" className={thHeadCls}>Days Since Listing</th>
              <th scope="col" className={thHeadCls}>eBay?</th>
              <th scope="col" className={thHeadCls}>Vinted?</th>
              <th scope="col" className={thHeadCls}>Listed Price</th>
              <th scope="col" className={thHeadCls}>Sold?</th>
              <th scope="col" className={thHeadCls}>Sold Price</th>
              <th scope="col" className={thHeadCls}>Sold Date</th>
              <th scope="col" className={thHeadCls}>Shipping Costs</th>
              <th scope="col" className={thHeadCls}>Protection</th>
              <th scope="col" className={thHeadCls}>VAT</th>
              <th scope="col" className={thHeadCls}>Total</th>
              <th scope="col" className={thHeadCls}>Sold On</th>
              <th scope="col" className={thHeadCls}>Money Received Date</th>
              <th scope="col" className={thHeadCls}>Bundle Name</th>
              <th scope="col" className={thHeadCls}>Invoice</th>
              <th scope="col" className={thHeadCls}>ID approved</th>
              <th scope="col" className={thHeadCls}>Price approved</th>
              <th scope="col" className={thHeadCls}>Taxes row</th>
              <th scope="col" className={thHeadCls}>Spreadsheet</th>
              <th scope="col" className={thHeadCls}>eBay listing ID</th>
              <th scope="col" className={thHeadCls}>Vinted listing ID</th>
              <th scope="col" className={thHeadCls}>Money received</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const name = displayName(item) || "Unnamed item";
              return (
                <tr
                  key={item.id}
                  className={`border-b border-[var(--border)] last:border-0 ${
                    item.dropped ? "opacity-60" : ""
                  }`}
                >
                  <ItemSheetCells item={item} save={save} />
                  <td className={`${tdCls} px-2`}>
                    <button
                      type="button"
                      className={btnCls}
                      aria-label={`${item.idApproved ? "Unapprove identification" : "Approve identification"} for ${name}`}
                      onClick={() =>
                        save(item.id, { idApproved: !item.idApproved })
                      }
                    >
                      {item.idApproved ? "ID ✓" : "ID —"}
                    </button>
                  </td>
                  <td className={`${tdCls} px-2`}>
                    <button
                      type="button"
                      className={btnCls}
                      aria-label={`${item.priceApproved ? "Unapprove price" : "Approve price"} for ${name}`}
                      onClick={() =>
                        save(item.id, { priceApproved: !item.priceApproved })
                      }
                    >
                      {item.priceApproved ? "Price ✓" : "Price —"}
                    </button>
                  </td>
                  <td className={tdCls}>
                    <TableNumCell
                      value={item.taxesRow}
                      ariaLabel={`Taxes spreadsheet row for ${name}`}
                      onCommit={(v) =>
                        save(item.id, {
                          taxesRow: v == null ? null : Math.round(v),
                        })
                      }
                    />
                    {item.taxesRow != null && item.taxesSyncedAt && (
                      <div className="px-1 text-[10px] whitespace-nowrap text-[var(--dim)]">
                        Checked {fmtWhen(item.taxesSyncedAt)}
                      </div>
                    )}
                  </td>
                  <td className={`${tdCls} px-2`}>
                    {item.taxesRow != null ? (
                      <span className="text-sm whitespace-nowrap text-[var(--dim)]">
                        Row {item.taxesRow}
                      </span>
                    ) : item.stage === "bought" || item.stage === "uploaded" ? (
                      <WriteToSpreadsheetButton item={item} compact />
                    ) : (
                      <span className="text-sm whitespace-nowrap text-[var(--dim)]">
                        Bought items only
                      </span>
                    )}
                  </td>
                  <td className={tdCls}>
                    <TableTextCell
                      value={s(item.ebayListingId)}
                      ariaLabel={`eBay listing ID for ${name}`}
                      maxLength={64}
                      onCommit={(v) =>
                        save(item.id, { ebayListingId: v.trim() || null })
                      }
                    />
                  </td>
                  <td className={tdCls}>
                    <TableTextCell
                      value={s(item.vintedListingId)}
                      ariaLabel={`Vinted listing ID for ${name}`}
                      maxLength={64}
                      onCommit={(v) =>
                        save(item.id, { vintedListingId: v.trim() || null })
                      }
                    />
                  </td>
                  <td className={tdCls}>
                    <TableTextCell
                      value={s(item.payoutDate)}
                      ariaLabel={`Money received date for ${name}`}
                      maxLength={10}
                      onCommit={(v) =>
                        save(item.id, { payoutDate: v || null })
                      }
                    />
                  </td>
                </tr>
              );
            })}
            {items.length === 0 && (
              <tr>
                <td
                  colSpan={39}
                  className="px-3 py-6 text-center text-sm text-[var(--dim)]"
                >
                  {emptyText}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// One cell of the spreadsheet mirror: the value exactly as the sheet holds
// it, read-only. Blank cells show an em dash.
function SheetCell({
  value,
  wide = false,
}: {
  value: string | null;
  wide?: boolean;
}) {
  return (
    <span
      className={`block text-sm text-[var(--text)] ${
        wide ? "min-w-44 whitespace-pre-wrap break-words" : "min-w-24"
      }`}
    >
      {value?.trim() ? value : "—"}
    </span>
  );
}

// The mirror of the Taxes Listings tab: every row the last update read,
// in sheet order. A row that belongs to an app item is edited right here
// — the cells are the item's own fields (Item through Sold On, the same
// editors as the "to be uploaded" table), so the edits save to the item
// and "Update to spreadsheet" pushes them back to that sheet row; the
// values shown are the item's, which can be ahead of the sheet until
// they're pushed. A row that isn't in the app yet shows the sheet's
// values read-only, with an "Add to app to edit" button: adding it
// brings the row into the app linked to its spreadsheet row, after which
// it edits exactly the same way. Days Since Listing and Total are the
// sheet's formulas, so they stay read-only either way.
function SheetMirrorTable({
  rows,
  itemsByRef,
  onEditItem,
  onImportRow,
  importingRow,
}: {
  rows: SheetRow[];
  itemsByRef: Map<string, Item>;
  onEditItem: (item: Item) => void;
  onImportRow: (row: number) => void;
  importingRow: number | null;
}) {
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: async (args: { id: number; fields: ItemFields }) =>
      await api.updateItem(args),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });
  const save = (id: number, fields: ItemFields) =>
    update.mutate({ id, fields });
  const cols: { label: string; get: (r: SheetRow) => string | null; wide?: boolean }[] = [
    { label: "Item", get: (r) => r.item },
    { label: "Manufacturer", get: (r) => r.manufacturer },
    { label: "Brand", get: (r) => r.brand },
    { label: "Character", get: (r) => r.character },
    { label: "Series", get: (r) => r.series },
    { label: "Year", get: (r) => r.year },
    { label: "Accessories", get: (r) => r.accessories },
    { label: "Packaging", get: (r) => r.packaging },
    { label: "Condition", get: (r) => r.condition },
    { label: "Condition Notes", get: (r) => r.conditionNotes, wide: true },
    { label: "Additional Comments", get: (r) => r.additionalComments, wide: true },
    { label: "eBay Title", get: (r) => r.ebayTitle },
    { label: "eBay Description", get: (r) => r.ebayDescription, wide: true },
    { label: "Vinted Title", get: (r) => r.vintedTitle },
    { label: "Vinted Description", get: (r) => r.vintedDescription, wide: true },
    { label: "Description", get: (r) => r.description, wide: true },
    { label: "Listed Date", get: (r) => r.listedDate },
    { label: "Days Since Listing", get: (r) => r.daysSinceListing },
    { label: "eBay?", get: (r) => r.onEbay },
    { label: "Vinted?", get: (r) => r.onVinted },
    { label: "Listed Price", get: (r) => r.listedPrice },
    { label: "Sold?", get: (r) => r.sold },
    { label: "Sold Price", get: (r) => r.soldPrice },
    { label: "Sold Date", get: (r) => r.soldDate },
    { label: "Shipping Costs", get: (r) => r.shippingCosts },
    { label: "Protection", get: (r) => r.protection },
    { label: "VAT", get: (r) => r.vat },
    { label: "Total", get: (r) => r.total },
    { label: "Sold On", get: (r) => r.soldOn },
    { label: "Money Received Date", get: (r) => r.moneyReceivedDate },
    { label: "Bundle Name", get: (r) => r.bundleName },
    { label: "Invoice", get: (r) => r.invoice },
  ];
  return (
    <div className="mb-5">
      <div className={sheetFrameCls}>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-[var(--border)]">
              <th scope="col" className={thCornerCls}>
                Row
              </th>
              <th scope="col" className={thHeadCls}>Tab</th>
              {cols.map((c) => (
                <th key={c.label} scope="col" className={thHeadCls}>
                  {c.label}
                </th>
              ))}
              <th scope="col" className={thHeadCls}>In the app</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const linked = r.itemRef ? itemsByRef.get(r.itemRef) : undefined;
              const rowName = r.item?.trim() || `row ${r.row}`;
              return (
                <tr
                  key={r.row}
                  className="border-b border-[var(--border)] last:border-0"
                >
                  <td
                    className={`${tdCls} sticky left-0 z-10 bg-[var(--surface)] px-2`}
                  >
                    <span className="font-mono text-sm text-[var(--dim)]">
                      {r.row}
                    </span>
                  </td>
                  <td className={`${tdCls} px-2`}>
                    <span className="text-xs font-medium whitespace-nowrap text-[var(--text)]">
                      {STAGES.find((s) => s.key === sheetRowStage(r))?.label ??
                        sheetRowStage(r)}
                    </span>
                  </td>
                  {linked ? (
                    <ItemSheetCells
                      item={linked}
                      save={save}
                      stickyFirst={false}
                    />
                  ) : (
                    cols.map((c) => (
                      <td key={c.label} className={tdCls}>
                        <SheetCell value={c.get(r)} wide={c.wide} />
                      </td>
                    ))
                  )}
                  <td className={`${tdCls} px-2`}>
                    {linked ? (
                      <div className="flex min-w-28 flex-col items-start gap-1">
                        <span className="font-mono text-xs text-[var(--text)]">
                          {linked.ref}
                        </span>
                        <span className="text-xs text-[var(--dim)]">
                          {STAGES.find((s) => s.key === linked.stage)?.label ??
                            linked.stage}
                        </span>
                        <span className="text-xs text-[var(--dim)]">
                          Editable here — push changes with "Update to
                          spreadsheet"
                        </span>
                        <button
                          type="button"
                          className={btnCls}
                          aria-label={`Open the full editor for spreadsheet ${rowName}`}
                          onClick={() => onEditItem(linked)}
                        >
                          Full editor
                        </button>
                      </div>
                    ) : r.itemRef ? (
                      <span className="font-mono text-xs text-[var(--dim)]">
                        {r.itemRef}
                      </span>
                    ) : (
                      <div className="flex min-w-28 flex-col items-start gap-1">
                        <span className="text-xs whitespace-nowrap text-[var(--dim)]">
                          Not in the app yet
                        </span>
                        <button
                          type="button"
                          className={btnCls}
                          disabled={importingRow != null}
                          aria-label={`Add spreadsheet ${rowName} to the app so it can be edited`}
                          onClick={() => onImportRow(r.row)}
                        >
                          {importingRow === r.row
                            ? "Adding…"
                            : "Add to app to edit"}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Spreadsheet rows follow the same stock rule as app items (Josh,
// 9 Dec 2026): sold → Sold, not sold but with a listed date → Uploaded
// (live), everything else → Bought. The server sends each row's stage;
// this mirrors the rule client-side as a fallback so older cached rows
// still split correctly.
function sheetRowStage(r: SheetRow): "bought" | "uploaded" | "sold" {
  if (r.stage) return r.stage;
  const s = (r.sold ?? "").trim().toUpperCase();
  if (s === "TRUE" || s === "YES" || s === "1") return "sold";
  const ld = (r.listedDate ?? "").trim();
  if (ld !== "" && ld !== "—" && ld !== "-") return "uploaded";
  return "bought";
}

// The spreadsheet view: a header with the update button, then two
// sections — "Already on spreadsheet", the mirror of the Listings tab
// split by the tab you're on (sold rows under Sold, listed-but-unsold
// rows under Uploaded, the rest under Bought; Prospects and Potential
// have no spreadsheet rows of their own, so they show the whole sheet),
// and "To be uploaded to spreadsheet", this tab's app items with no
// sheet row yet.
function TaxesSpreadsheetSections({
  items,
  allItems,
  tab,
  onEditItem,
}: {
  items: Item[];
  allItems: Item[];
  tab: Stage;
  onEditItem: (item: Item) => void;
}) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["taxesSyncStatus"],
    queryFn: async () => await api.taxesSyncStatus({}),
    refetchInterval: (query) => (query.state.data?.running ? 4000 : false),
  });
  const mirror = useQuery({
    queryKey: ["taxesSheetRows"],
    queryFn: async () => await api.listTaxesSheetRows({}),
  });
  const wasRunning = useRef(false);
  useEffect(() => {
    const running = status.data?.running ?? false;
    if (wasRunning.current && !running) {
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
      queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
    }
    wasRunning.current = running;
  }, [status.data, queryClient]);

  const start = useMutation({
    mutationFn: async () => await api.syncTaxesSheet({}),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["taxesSyncStatus"] });
      // The update now reads and saves in one go, so when it settles the
      // mirror and the item rows are already new — refetch both straight
      // away rather than waiting for a "finished running" transition
      // that no longer happens.
      queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });

  const sheetRows = mirror.data?.rows ?? [];
  const itemsByRef = useMemo(() => {
    const m = new Map<string, Item>();
    for (const i of allItems) {
      if (i.ref) m.set(i.ref, i);
    }
    return m;
  }, [allItems]);
  // Split the mirror by stock stage so each tab shows only its own
  // spreadsheet rows: Bought tab → rows not sold and not listed yet,
  // Uploaded tab → rows listed but not sold, Sold tab → rows marked
  // sold. Prospects/Potential aren't stock stages, so they keep the
  // whole sheet as a reference.
  const isStockTab = tab === "bought" || tab === "uploaded" || tab === "sold";
  const sheetCounts = useMemo(() => {
    const c: Record<"bought" | "uploaded" | "sold", number> = {
      bought: 0,
      uploaded: 0,
      sold: 0,
    };
    for (const r of sheetRows) c[sheetRowStage(r)] += 1;
    return c;
  }, [sheetRows]);
  const filteredSheetRows = useMemo(
    () =>
      isStockTab
        ? sheetRows.filter((r) => sheetRowStage(r) === tab)
        : sheetRows,
    [sheetRows, isStockTab, tab],
  );
  const tabLabel = STAGES.find((s) => s.key === tab)?.label ?? tab;
  const linkedCount = filteredSheetRows.filter(
    (r) => r.itemRef != null,
  ).length;
  const toUpload = items.filter((i) => i.taxesRow == null);
  const st = status.data;
  const syncing = (st?.running ?? false) || start.isPending;
  const syncedAt = mirror.data?.syncedAt ?? st?.asOf ?? null;
  const [showAlready, setShowAlready] = useState(true);
  const [showToUpload, setShowToUpload] = useState(true);
  const [confirmToSheet, setConfirmToSheet] = useState(false);
  const [toSheetResult, setToSheetResult] = useState<{
    written: number;
    updated: number;
    unchangedCount: number;
    skipped: { itemRef: string | null; name: string; reason: string }[];
  } | null>(null);
  const [toSheetFailed, setToSheetFailed] = useState<string | null>(null);
  const updateToSheet = useMutation({
    mutationFn: async () => await api.updateToSpreadsheet({}),
    onSuccess: (res) => {
      setConfirmToSheet(false);
      if (res.ok) {
        setToSheetFailed(null);
        setToSheetResult({
          written: res.written.length,
          updated: res.updated.length,
          unchangedCount: res.unchangedCount,
          skipped: res.skipped,
        });
      } else {
        setToSheetResult(null);
        setToSheetFailed(res.error ?? "Couldn't update the spreadsheet.");
      }
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
      queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
    },
    onError: (error) => {
      setConfirmToSheet(false);
      setToSheetResult(null);
      setToSheetFailed(
        error instanceof Error && error.message.trim() !== ""
          ? `Couldn't update the spreadsheet. ${error.message}`
          : "Couldn't update the spreadsheet — try again in a moment.",
      );
    },
  });
  const [confirmImportAll, setConfirmImportAll] = useState(false);
  const [importAllResult, setImportAllResult] = useState<{
    added: number;
    alreadyInApp: number;
    addedByStage: { bought: number; uploaded: number; sold: number };
  } | null>(null);
  const [importAllFailed, setImportAllFailed] = useState<string | null>(null);
  const importAll = useMutation({
    mutationFn: async () => await api.importAllSheetRows({}),
    onSuccess: (res) => {
      setConfirmImportAll(false);
      if (res.ok) {
        setImportAllFailed(null);
        setImportAllResult({
          added: res.added,
          alreadyInApp: res.alreadyInApp,
          addedByStage: res.addedByStage,
        });
      } else {
        setImportAllResult(null);
        setImportAllFailed(res.error ?? "Couldn't add the rows to the app.");
      }
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
      queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
    },
    onError: () => {
      setConfirmImportAll(false);
      setImportAllResult(null);
      setImportAllFailed(
        "Couldn't add the rows to the app — try again in a moment.",
      );
    },
  });
  const [importError, setImportError] = useState<string | null>(null);
  const importRow = useMutation({
    mutationFn: async (row: number) => await api.importSheetRow({ row }),
    onSuccess: (res) => {
      if (res.ok) {
        setImportError(null);
        queryClient.invalidateQueries({ queryKey: ["flipping"] });
        queryClient.invalidateQueries({ queryKey: ["taxesSheetRows"] });
      } else {
        setImportError(res.error ?? "Couldn't add that row to the app.");
      }
    },
    onError: () =>
      setImportError(
        "Couldn't add that row to the app — try again in a moment.",
      ),
  });
  const writableCount = allItems.filter(
    (i) =>
      (i.stage === "bought" || i.stage === "uploaded") &&
      i.taxesRow == null &&
      !i.dropped &&
      i.idApproved &&
      i.priceApproved &&
      (i.manufacturer?.trim() ?? "") !== "" &&
      (i.brand?.trim() ?? "") !== "" &&
      (i.listedPrice ?? i.joshPrice ?? i.priceMid) != null,
  ).length;
  const onSheetCount = allItems.filter(
    (i) => i.taxesRow != null && !i.dropped,
  ).length;
  const notInAppCount = sheetRows.filter((r) => r.itemRef == null).length;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="min-w-48 flex-1">
          <h2 className="text-lg font-semibold text-[var(--text)]">
            Taxes spreadsheet
          </h2>
          <p className="text-sm text-[var(--dim)]">
            {syncing
              ? "Reading your Taxes spreadsheet now — this usually takes a few seconds."
              : syncedAt
                ? `Showing your spreadsheet as it was at ${fmtWhen(syncedAt)}.`
                : "Your spreadsheet hasn't been pulled into the app yet."}
          </p>
          <p className="text-sm text-[var(--dim)]">
            Updating also brings the listing and sale details recorded on
            the spreadsheet — sold, sold price, sold date, sold on,
            shipping, protection, VAT — into the items linked to those
            rows, so a sale you fill in on the sheet shows on the item
            here and moves it to Sold.
          </p>
          {st?.error && !syncing && (
            <p className="text-sm text-[var(--bad)]">{st.error}</p>
          )}
          {start.isError && !st?.error && (
            <p className="text-sm text-[var(--bad)]">
              The update failed — try again.
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={btnPrimaryCls}
            disabled={syncing}
            onClick={() => start.mutate()}
          >
            {syncing ? "Updating…" : "Update from the Taxes spreadsheet"}
          </button>
          <button
            type="button"
            className={btnCls}
            disabled={updateToSheet.isPending}
            onClick={() => {
              setToSheetResult(null);
              setToSheetFailed(null);
              setConfirmToSheet((v) => !v);
            }}
            aria-label="Update to spreadsheet"
          >
            {updateToSheet.isPending ? "Writing…" : "Update to spreadsheet"}
          </button>
          <button
            type="button"
            className={btnCls}
            disabled={importAll.isPending || notInAppCount === 0}
            onClick={() => {
              setImportAllResult(null);
              setImportAllFailed(null);
              setConfirmImportAll((v) => !v);
            }}
            aria-label="Add everything not in the app to the app"
          >
            {importAll.isPending
              ? "Adding…"
              : notInAppCount > 0
                ? `Add everything to the app (${notInAppCount})`
                : "Everything is in the app"}
          </button>
        </div>
      </div>
      {confirmImportAll && (
        <div className="mb-3 rounded-xl border border-[var(--accent)] bg-[var(--surface)] p-3">
          <p className="text-sm text-[var(--text)]">
            Add all {notInAppCount} spreadsheet row
            {notInAppCount === 1 ? "" : "s"} that{" "}
            {notInAppCount === 1 ? "isn't" : "aren't"} in the app yet? Each
            one becomes an app item with the spreadsheet's values, linked
            to its spreadsheet row and sitting in the tab it belongs to
            (sold rows in Sold, listed rows in Uploaded, the rest in
            Bought), so it can be edited here and pushed back with "Update
            to spreadsheet". Rows already in the app are left alone, and
            nothing is written to the spreadsheet.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className={btnPrimaryCls}
              disabled={importAll.isPending}
              onClick={() => importAll.mutate()}
              aria-label="Confirm add everything to the app"
            >
              {importAll.isPending
                ? "Adding…"
                : "Yes, add everything to the app"}
            </button>
            <button
              type="button"
              className={btnCls}
              onClick={() => setConfirmImportAll(false)}
              aria-label="Cancel add everything to the app"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {importAllFailed && (
        <p className="mb-3 text-sm text-[var(--bad)]">{importAllFailed}</p>
      )}
      {importAllResult && (
        <div className="mb-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-sm text-[var(--text)]">
          <p>
            {importAllResult.added > 0 ? (
              <>
                Added {importAllResult.added} spreadsheet row
                {importAllResult.added === 1 ? "" : "s"} to the app —{" "}
                {importAllResult.addedByStage.bought} in Bought,{" "}
                {importAllResult.addedByStage.uploaded} in Uploaded and{" "}
                {importAllResult.addedByStage.sold} in Sold.
              </>
            ) : (
              "Nothing new to add — every spreadsheet row is already in the app."
            )}
            {importAllResult.alreadyInApp > 0 &&
              ` ${importAllResult.alreadyInApp} row${importAllResult.alreadyInApp === 1 ? " was" : "s were"} already in the app and left as they are.`}
          </p>
        </div>
      )}
      {confirmToSheet && (
        <div className="mb-3 rounded-xl border border-[var(--accent)] bg-[var(--surface)] p-3">
          <p className="text-sm text-[var(--text)]">
            Write to your Taxes spreadsheet now? This writes{" "}
            {writableCount} new item{writableCount === 1 ? "" : "s"} that{" "}
            {writableCount === 1 ? "is" : "are"} ready (ID and price
            approved, manufacturer and brand filled in), and pushes any
            changes you've made in the app — in the cards, the editor or
            the spreadsheet table — for the {onSheetCount} item
            {onSheetCount === 1 ? "" : "s"} already on the spreadsheet.
            Items that aren't ready yet are skipped and listed afterwards
            — nothing is written twice.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className={btnPrimaryCls}
              disabled={updateToSheet.isPending}
              onClick={() => updateToSheet.mutate()}
              aria-label="Confirm update to spreadsheet"
            >
              {updateToSheet.isPending
                ? "Writing…"
                : "Yes, update the spreadsheet"}
            </button>
            <button
              type="button"
              className={btnCls}
              onClick={() => setConfirmToSheet(false)}
              aria-label="Cancel update to spreadsheet"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {toSheetFailed && (
        <p className="mb-3 text-sm text-[var(--bad)]">{toSheetFailed}</p>
      )}
      {importError && (
        <p className="mb-3 text-sm text-[var(--bad)]">{importError}</p>
      )}
      {toSheetResult && (
        <div className="mb-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-sm text-[var(--text)]">
          <p>
            Spreadsheet updated: {toSheetResult.written} new item
            {toSheetResult.written === 1 ? "" : "s"} written,{" "}
            {toSheetResult.updated} item
            {toSheetResult.updated === 1 ? "" : "s"} already on the
            spreadsheet updated with your changes,{" "}
            {toSheetResult.unchangedCount} already up to date.
          </p>
          {toSheetResult.skipped.length > 0 && (
            <>
              <p className="mt-2 font-medium">
                Skipped — not ready to write yet:
              </p>
              <ul className="mt-1 list-disc pl-5 text-[var(--dim)]">
                {toSheetResult.skipped.map((s, idx) => (
                  <li key={`${s.itemRef ?? "item"}-${idx}`}>
                    {s.name}
                    {s.itemRef ? ` (${s.itemRef})` : ""} — {s.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <p className="mb-2 text-sm text-[var(--dim)]">
        Your Taxes spreadsheet's Listings tab is split across the tabs the
        same way your stock is: rows marked sold sit under Sold, rows
        listed but not sold sit under Uploaded, and everything else sits
        under Bought — including rows that were never in this app.
        {sheetRows.length > 0 &&
          ` Right now that's Bought ${sheetCounts.bought} · Uploaded ${sheetCounts.uploaded} · Sold ${sheetCounts.sold} (${sheetRows.length} rows in total).`}{" "}
        Updating only reads the spreadsheet. Rows that are in the app
        can be edited right here in this table — the edits save to the
        app item, and "Update to spreadsheet" pushes them back to the
        sheet. A row that isn't in the app yet has an "Add to app to
        edit" button on it: adding it brings the row into the app,
        linked to its spreadsheet row and sitting in the tab it belongs
        to, ready to edit the same way — or use "Add everything to the
        app" above to bring in every row that isn't in the app yet in
        one go. Writing goes the other way: "Update to spreadsheet"
        above writes every ready Bought item that isn't on the sheet yet
        (ID and price both approved, manufacturer and brand filled in)
        and pushes any changes you've made in the app for items already
        on the sheet; a single Bought item can also be written on its own
        with its "Write to spreadsheet" button (on its card, in its
        editor, and in the table below). Either way, writing pulls the
        sheet's generated eBay and Vinted titles and descriptions back
        onto the item. In the "to be uploaded" table further down, every
        field is edited right here and saves when you tap out of a cell;
        changing a Bought item's listed price there takes its price
        approval off until you re-approve it.
      </p>

      <div
        className="mt-4 flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Choose which spreadsheet sections to show"
      >
        <span className="text-sm font-medium text-[var(--dim)]">Show:</span>
        <label
          className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium ${
            showAlready
              ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--text)]"
              : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] opacity-70"
          }`}
        >
          <input
            type="checkbox"
            checked={showAlready}
            onChange={(e) => setShowAlready(e.target.checked)}
            aria-label="Show Already on spreadsheet"
          />
          Already on spreadsheet
          {isStockTab
            ? ` — ${tabLabel} (${filteredSheetRows.length} of ${sheetRows.length})`
            : ` (${sheetRows.length})`}
        </label>
        <label
          className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium ${
            showToUpload
              ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--text)]"
              : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] opacity-70"
          }`}
        >
          <input
            type="checkbox"
            checked={showToUpload}
            onChange={(e) => setShowToUpload(e.target.checked)}
            aria-label="Show Not already on spreadsheet"
          />
          Not already on spreadsheet — to be uploaded ({toUpload.length})
        </label>
        {!showAlready && !showToUpload && (
          <span className="text-sm text-[var(--dim)]">
            Both sections are hidden — tick one above to show it again.
          </span>
        )}
      </div>

      {showAlready && (
        <>
      <div className="mt-5 mb-1 flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-[var(--text)]">
          Already on spreadsheet
          {isStockTab
            ? ` — ${tabLabel} (${filteredSheetRows.length})`
            : ` (${sheetRows.length})`}
        </h3>
        <button
          type="button"
          className="text-sm text-[var(--dim)] underline underline-offset-2"
          onClick={() => setShowAlready(false)}
          aria-label="Hide Already on spreadsheet"
        >
          Hide
        </button>
      </div>
      <p className="mb-2 text-sm text-[var(--dim)]">
        {isStockTab
          ? tab === "sold"
            ? "Spreadsheet rows marked as sold, as of the last update. Switch to Bought or Uploaded to see the rest of the sheet."
            : tab === "uploaded"
              ? "Spreadsheet rows with a listed date that aren't sold yet — live listings, as of the last update. Switch to Bought or Sold to see the rest of the sheet."
              : "Spreadsheet rows that aren't sold and have no listed date yet, as of the last update. Switch to Uploaded or Sold to see the rest of the sheet."
          : "The whole Listings tab as of the last update."}
        {filteredSheetRows.length > 0 &&
          ` ${linkedCount} of ${filteredSheetRows.length} rows shown are in the app and can be edited right here; the rest are marked "Not in the app yet" — add one to the app from its row to edit it.`}
        {sheetRows.length > 0 &&
          ` Across the whole sheet: Bought ${sheetCounts.bought} · Uploaded ${sheetCounts.uploaded} · Sold ${sheetCounts.sold}.`}
      </p>
      {mirror.isPending ? (
        <p className="mb-5 text-sm text-[var(--dim)]">
          Loading your spreadsheet…
        </p>
      ) : sheetRows.length === 0 ? (
        <p className="mb-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-6 text-center text-sm text-[var(--dim)]">
          Nothing here yet — tap "Update from the Taxes spreadsheet" above
          and everything on the Listings tab will show here, exactly as it
          is on the sheet.
        </p>
      ) : filteredSheetRows.length > 0 ? (
        <SheetMirrorTable
          rows={filteredSheetRows}
          itemsByRef={itemsByRef}
          onEditItem={onEditItem}
          onImportRow={(row) => importRow.mutate(row)}
          importingRow={importRow.isPending ? (importRow.variables ?? null) : null}
        />
      ) : (
        <p className="mb-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-6 text-center text-sm text-[var(--dim)]">
          No spreadsheet rows in {tabLabel} yet. Rows are split as: sold
          → Sold, listed but not sold → Uploaded, everything else →
          Bought. Check the Bought, Uploaded and Sold tabs to see the
          rest of your spreadsheet.
        </p>
      )}

        </>
      )}

      {showToUpload && (
        <>
      <div className="mt-5 mb-1 flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-[var(--text)]">
          To be uploaded to spreadsheet ({toUpload.length})
        </h3>
        <button
          type="button"
          className="text-sm text-[var(--dim)] underline underline-offset-2"
          onClick={() => setShowToUpload(false)}
          aria-label="Hide Not already on spreadsheet"
        >
          Hide
        </button>
      </div>
      <p className="mb-2 text-sm text-[var(--dim)]">
        This tab's app items that aren't on the spreadsheet yet. A Bought
        item goes on the spreadsheet when you press its "Write to
        spreadsheet" button — only once its ID and price are both approved
        — and it leaves this list as soon as its Listings row is recorded:
        by the write, by the update above finding it there, or by you
        filling in its Taxes row in the table. The eBay and Vinted title
        and description columns stay blank here — the spreadsheet
        generates them when the item is written, and they're pulled back
        onto the item then.
      </p>
      <TaxesTable
        items={toUpload}
        emptyText="Everything in this tab is already on the spreadsheet."
      />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Check selected items from uploaded photos
// ---------------------------------------------------------------------------

type PhotoCheckResult =
  ApiResponse<typeof api, "checkItemsFromPhotos">["results"][number];

const VERDICT_TEXT: Record<PhotoCheckResult["verdict"], string> = {
  matches: "Matches its current identification",
  different: "Looks different",
  not_visible: "Not in the photos",
  unclear: "Couldn't tell from the photos",
};

// Select items, upload photos of them, and Muse checks what each item
// actually is against its current identification (Josh, 9 Dec 2026 —
// handiest in Prospects, available in every tab). Nothing is changed or
// approved automatically: each result is shown for review, and a
// suggested identification is only applied when Josh taps the button on
// that result — applying it also takes the ID approval back off so the
// new identification gets reviewed like any other.
function PhotoCheckPanel({
  items,
  onClose,
}: {
  items: Item[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState<Set<number>>(new Set());

  const check = useMutation({
    mutationFn: async () => {
      const images: { dataBase64: string; mimeType: string }[] = [];
      for (const f of files.slice(0, 6)) {
        const { dataBase64, mimeType } = await fileToBase64(f);
        images.push({ dataBase64, mimeType });
      }
      return await api.checkItemsFromPhotos({
        itemIds: items.map((i) => i.id),
        images,
      });
    },
    onError: (e) =>
      setError(
        e instanceof Error ? e.message : "The check couldn't be run — try again.",
      ),
    onSuccess: (res) => {
      if (!res.ok) {
        setError(res.error ?? "The check couldn't be run — try again.");
        return;
      }
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });

  const applyId = useMutation({
    mutationFn: async (r: PhotoCheckResult) => {
      const name = [r.identifiedCharacter, r.identifiedSeries]
        .filter((p) => p != null && p !== "")
        .join(" ");
      return await api.updateItem({
        id: r.itemId,
        fields: {
          idApproved: false,
          ...(name !== "" ? { item: name } : {}),
          ...(r.identifiedCharacter != null
            ? { character: r.identifiedCharacter }
            : {}),
          ...(r.identifiedSeries != null ? { series: r.identifiedSeries } : {}),
          ...(r.identifiedManufacturer != null
            ? { manufacturer: r.identifiedManufacturer }
            : {}),
          ...(r.identifiedBrand != null ? { brand: r.identifiedBrand } : {}),
          ...(r.identifiedYear != null ? { year: r.identifiedYear } : {}),
        },
      });
    },
    onError: (e) =>
      setError(
        e instanceof Error
          ? e.message
          : "That identification couldn't be applied — try again.",
      ),
    onSuccess: (_res, r) => {
      setApplied((prev) => new Set(prev).add(r.itemId));
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });

  const results = check.data?.ok ? check.data.results : [];
  const identifiedAs = (r: PhotoCheckResult): string =>
    [
      [r.identifiedCharacter, r.identifiedSeries]
        .filter((p) => p != null && p !== "")
        .join(" — "),
      [r.identifiedManufacturer, r.identifiedBrand]
        .filter((p) => p != null && p !== "")
        .join(" "),
      r.identifiedYear != null ? String(r.identifiedYear) : "",
    ]
      .filter((p) => p !== "")
      .join(" · ");

  return (
    <div className="mb-4 rounded-xl border border-[var(--accent)] bg-[var(--surface)] p-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-base font-semibold text-[var(--text)]">
          Check {items.length} selected item{items.length === 1 ? "" : "s"}{" "}
          from photos
        </h3>
        <button
          type="button"
          className={btnCls}
          onClick={onClose}
          aria-label="Close photo check"
        >
          Close
        </button>
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Upload photos of these items and Muse will check what each one is
        against its current identification. Nothing is changed or approved
        automatically — you review each result below, and a suggestion is
        only applied when you tap its button. Photos of items from one
        bundle are saved to that bundle's photo pool.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label className={btnCls}>
          {files.length === 0
            ? "Choose photos"
            : `${files.length} photo${files.length === 1 ? "" : "s"} chosen`}
          <input
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            aria-label="Photos to check the selected items against"
            onChange={(e) => {
              setFiles(Array.from(e.target.files ?? []).slice(0, 6));
              setError(null);
            }}
          />
        </label>
        <button
          type="button"
          className={btnPrimaryCls}
          disabled={files.length === 0 || check.isPending}
          onClick={() => check.mutate()}
        >
          {check.isPending
            ? "Checking…"
            : `Run check on ${items.length} item${items.length === 1 ? "" : "s"}`}
        </button>
        {files.length > 0 && (
          <span className="text-sm text-[var(--dim)]">
            {files.map((f) => f.name).join(", ")}
          </span>
        )}
      </div>
      {error && (
        <p className="mt-2 text-sm text-[var(--bad)]" role="alert">
          {error}
        </p>
      )}
      {check.data?.ok && check.data.photosNote && (
        <p className="mt-2 text-sm text-[var(--dim)]">{check.data.photosNote}</p>
      )}
      {results.length > 0 && (
        <ul className="mt-3 space-y-2">
          {results.map((r) => {
            const suggestion = identifiedAs(r);
            const canApply =
              r.verdict === "different" &&
              r.identifiedCharacter != null &&
              !applied.has(r.itemId);
            return (
              <li
                key={r.itemId}
                className="rounded-lg border border-[var(--border)] p-3"
              >
                <p className="text-sm font-medium text-[var(--text)]">
                  {r.name}
                  {r.itemRef ? (
                    <span className="ml-2 font-mono text-xs text-[var(--dim)]">
                      {r.itemRef}
                    </span>
                  ) : null}
                </p>
                <p className="mt-1 text-sm text-[var(--text)]">
                  <span className="font-medium">{VERDICT_TEXT[r.verdict]}</span>
                  <span className="text-[var(--dim)]">
                    {" "}
                    · confidence: {r.confidence}
                  </span>
                </p>
                {suggestion !== "" && r.verdict === "different" && (
                  <p className="mt-1 text-sm text-[var(--text)]">
                    Looks like: {suggestion}
                  </p>
                )}
                {r.notes && (
                  <p className="mt-1 text-sm text-[var(--dim)]">{r.notes}</p>
                )}
                {canApply && (
                  <button
                    type="button"
                    className={`${btnCls} mt-2`}
                    disabled={applyId.isPending}
                    onClick={() => applyId.mutate(r)}
                    aria-label={`Use the suggested identification for ${r.name}`}
                  >
                    Use this identification
                  </button>
                )}
                {applied.has(r.itemId) && (
                  <p className="mt-2 text-sm text-[var(--accent)]">
                    Identification updated — it needs approving again now
                    it's changed.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// eBay sync — read-only, through Josh's V27 eBay backend. The settings
// (backend URL + API key) are entered here and stored server-side; the
// key is never shown back, only whether one is saved. "Check eBay" pulls
// the Vault 27 live listings and orders and proposes changes — live
// listings for Uploaded, orders for Sold — and nothing on an item
// changes until Josh approves a proposal. If one half of the check
// can't be read, the other half still runs and the problem is shown as
// a warning, not a failure. Nothing is ever sent to eBay.
// ---------------------------------------------------------------------------

type EbayProposal = ApiResponse<
  typeof api,
  "listEbayProposals"
>["proposals"][number];

const EBAY_KIND_LABELS: Record<EbayProposal["kind"], string> = {
  offer_live: "Live on eBay",
  offer_ended: "Listing ended",
  order_sold: "Sold on eBay",
};

const EBAY_BASIS_LABELS: Record<EbayProposal["matchBasis"], string> = {
  listing_id: "Matched by eBay listing ID",
  sku: "Matched by listing SKU = item reference",
  title_price: "Matched by title + price",
  title_live: "Matched by title + already live",
};

function EbaySyncPanel({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["ebaySettings"],
    queryFn: async () => await api.getEbaySettings({}),
  });
  const proposals = useQuery({
    queryKey: ["ebayProposals"],
    queryFn: async () => await api.listEbayProposals({}),
  });
  const [backendUrl, setBackendUrl] = useState("");
  const [urlTouched, setUrlTouched] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [syncMsg, setSyncMsg] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const [decideError, setDecideError] = useState<string | null>(null);

  const savedUrl = settings.data?.backendUrl ?? "";
  const urlValue = urlTouched ? backendUrl : savedUrl;
  const keySaved = settings.data?.apiKeySaved ?? false;

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["ebaySettings"] });
    queryClient.invalidateQueries({ queryKey: ["ebayProposals"] });
    queryClient.invalidateQueries({ queryKey: ["flipping"] });
  };

  const saveSettings = useMutation({
    mutationFn: async () =>
      await api.saveEbaySettings({
        backendUrl: urlValue,
        apiKey: apiKey.trim() === "" ? null : apiKey,
        clearApiKey: false,
      }),
    onSuccess: (res) => {
      if (res.ok) {
        setApiKey("");
        setUrlTouched(false);
        setSettingsMsg("Settings saved.");
      } else {
        setSettingsMsg(res.error ?? "Couldn't save the settings.");
      }
      queryClient.invalidateQueries({ queryKey: ["ebaySettings"] });
    },
    onError: () =>
      setSettingsMsg("Couldn't save the settings — try again in a moment."),
  });

  const clearKey = useMutation({
    mutationFn: async () =>
      await api.saveEbaySettings({
        backendUrl: urlValue || savedUrl,
        apiKey: null,
        clearApiKey: true,
      }),
    onSuccess: (res) => {
      setSettingsMsg(
        res.ok
          ? "Saved API key removed — the eBay check can't run until a key is saved again."
          : (res.error ?? "Couldn't remove the key."),
      );
      queryClient.invalidateQueries({ queryKey: ["ebaySettings"] });
    },
    onError: () => setSettingsMsg("Couldn't remove the key — try again."),
  });

  const testConnection = useMutation({
    mutationFn: async () => await api.testEbayConnection({}),
    onSuccess: (res) =>
      setTestMsg(
        res.ok
          ? { ok: true, text: "Connected — the backend answered and the saved key works." }
          : { ok: false, text: res.error ?? "The test failed." },
      ),
    onError: () =>
      setTestMsg({ ok: false, text: "The test failed — try again in a moment." }),
  });

  const runSync = useMutation({
    mutationFn: async () => await api.syncEbay({}),
    onSuccess: (res) => {
      if (res.ok) {
        setSyncMsg({
          ok: true,
          text: `Checked ${res.listingsSeen} live eBay listings and ${res.ordersSeen} order lines: ${res.newProposals} new change${res.newProposals === 1 ? "" : "s"} to approve below, ${res.alreadyRecorded} already recorded, ${res.unmatchedListings + res.unmatchedOrders} on eBay with no confident match in the app (left alone).`,
        });
        setSyncWarning(res.warning);
      } else {
        setSyncMsg({ ok: false, text: res.error ?? "The eBay check failed." });
        setSyncWarning(null);
      }
      invalidateAll();
    },
    onError: () => {
      setSyncMsg({
        ok: false,
        text: "The eBay check failed — try again in a moment.",
      });
      setSyncWarning(null);
    },
  });

  const applyProposal = useMutation({
    mutationFn: async (id: number) => await api.applyEbayProposal({ id }),
    onSuccess: (res) => {
      if (res.ok) {
        setDecideError(null);
      } else {
        setDecideError(res.error ?? "Couldn't apply that change.");
      }
      invalidateAll();
    },
    onError: () =>
      setDecideError("Couldn't apply that change — try again in a moment."),
  });

  const dismissProposal = useMutation({
    mutationFn: async (id: number) => await api.dismissEbayProposal({ id }),
    onSuccess: (res) => {
      if (res.ok) {
        setDecideError(null);
      } else {
        setDecideError(res.error ?? "Couldn't dismiss that change.");
      }
      invalidateAll();
    },
    onError: () =>
      setDecideError("Couldn't dismiss that change — try again in a moment."),
  });

  const allProposals = proposals.data?.proposals ?? [];
  const pending = allProposals.filter((p) => p.status === "pending");
  const decided = allProposals.filter((p) => p.status !== "pending");
  const st = settings.data;

  return (
    <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-[var(--text)]">
            eBay sync — Vault 27
          </h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Read-only: checking eBay never changes anything there, and
            nothing here changes until you approve it below. Live eBay
            listings are proposed for Uploaded; eBay orders are proposed
            as sales for Sold. A match is never made on a title alone —
            it needs the listing ID recorded on the item, the listing's
            SKU being the item's reference, or the title plus the price
            (or the item already being live, for an auction).
          </p>
          {st?.lastSyncAt && (
            <p className="mt-1 text-sm text-[var(--dim)]">
              Last check: {fmtWhen(st.lastSyncAt)}
              {st.lastSyncSummary ? ` — ${st.lastSyncSummary}` : ""}
            </p>
          )}
        </div>
        <button
          type="button"
          className={btnCls}
          onClick={onClose}
          aria-label="Close eBay sync"
        >
          Close
        </button>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div>
          <span className={labelCls}>eBay backend URL</span>
          <input
            {...FIELDS.saveEbaySettings.backendUrl}
            className={inputCls}
            aria-label="eBay backend URL"
            value={urlValue}
            onChange={(e) => {
              setUrlTouched(true);
              setBackendUrl(e.target.value);
            }}
          />
        </div>
        <div>
          <span className={labelCls}>
            Backend API key{" "}
            {keySaved ? "(saved — leave blank to keep it)" : "(not saved yet)"}
          </span>
          <input
            {...FIELDS.saveEbaySettings.apiKey}
            type="password"
            autoComplete="off"
            className={inputCls}
            aria-label="eBay backend API key"
            placeholder={keySaved ? "Saved — type a new key to replace it" : "Paste the APP_API_KEY"}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </div>
      </div>
      <p className="mt-2 text-sm text-[var(--dim)]">
        The key is stored on the server only — it isn't shown back here
        or sent anywhere except to your backend as the sign-in for each
        check. It's the APP_API_KEY you set on the backend in Netlify.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimaryCls}
          disabled={saveSettings.isPending}
          onClick={() => saveSettings.mutate()}
        >
          {saveSettings.isPending ? "Saving…" : "Save settings"}
        </button>
        <button
          type="button"
          className={btnCls}
          disabled={testConnection.isPending || !keySaved}
          onClick={() => testConnection.mutate()}
          aria-label="Test the eBay backend connection"
        >
          {testConnection.isPending ? "Testing…" : "Test connection"}
        </button>
        {keySaved && (
          <button
            type="button"
            className={btnCls}
            disabled={clearKey.isPending}
            onClick={() => clearKey.mutate()}
            aria-label="Remove the saved eBay backend API key"
          >
            Remove saved key
          </button>
        )}
      </div>
      {settingsMsg && (
        <p className="mt-2 text-sm text-[var(--text)]">{settingsMsg}</p>
      )}
      {testMsg && (
        <p
          className={`mt-2 text-sm ${testMsg.ok ? "text-[var(--accent)]" : "text-[var(--bad)]"}`}
        >
          {testMsg.text}
        </p>
      )}

      <div className="mt-5 border-t border-[var(--border)] pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={btnPrimaryCls}
            disabled={runSync.isPending || !keySaved}
            onClick={() => runSync.mutate()}
          >
            {runSync.isPending ? "Checking eBay…" : "Check eBay for changes"}
          </button>
          {!keySaved && (
            <span className="text-sm text-[var(--dim)]">
              Save the backend API key above first — the check signs in
              with it.
            </span>
          )}
          {pending.length > 0 && (
            <span className="text-sm font-medium text-[var(--text)]">
              {pending.length} change{pending.length === 1 ? "" : "s"} waiting
              for your approval
            </span>
          )}
        </div>
        {syncMsg && (
          <p
            className={`mt-2 text-sm ${syncMsg.ok ? "text-[var(--text)]" : "text-[var(--bad)]"}`}
          >
            {syncMsg.text}
          </p>
        )}
        {syncWarning && (
          <p className="mt-2 text-sm font-medium text-[var(--warn)]">
            {syncWarning}
          </p>
        )}
        {decideError && (
          <p className="mt-2 text-sm text-[var(--bad)]">{decideError}</p>
        )}

        {proposals.isPending && (
          <p className="mt-3 text-sm text-[var(--dim)]">Loading changes…</p>
        )}
        {!proposals.isPending && pending.length === 0 && (
          <p className="mt-3 text-sm text-[var(--dim)]">
            No changes are waiting. Run a check and anything eBay shows
            that the app doesn't yet — a listing gone live, a sale — will
            appear here for your approval first.
          </p>
        )}
        {pending.length > 0 && (
          <ul className="mt-3 space-y-3">
            {pending.map((p) => (
              <li
                key={p.id}
                className="rounded-xl border border-[var(--border)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Chip tone={p.kind === "order_sold" ? "ok" : undefined}>
                    {EBAY_KIND_LABELS[p.kind]}
                  </Chip>
                  <span className="font-medium text-[var(--text)]">
                    {p.itemName ?? "Unnamed item"}
                  </span>
                  {p.itemRef && (
                    <span className="font-mono text-xs text-[var(--dim)]">
                      {p.itemRef}
                    </span>
                  )}
                  <Chip tone="dim">{EBAY_BASIS_LABELS[p.matchBasis]}</Chip>
                </div>
                {p.ebayTitle && p.kind === "order_sold" && (
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    On eBay: “{p.ebayTitle}”
                    {p.ebayPrice != null ? ` · ${gbp(p.ebayPrice)}` : ""}
                    {p.ebayOrderId ? ` · order ${p.ebayOrderId}` : ""}
                  </p>
                )}
                {p.kind !== "order_sold" && p.ebayListingId && (
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    eBay listing {p.ebayListingId}
                    {p.ebayPrice != null ? ` · ${gbp(p.ebayPrice)}` : ""}
                  </p>
                )}
                <p className="mt-1 text-sm text-[var(--text)]">{p.detail}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={btnPrimaryCls}
                    disabled={applyProposal.isPending || dismissProposal.isPending}
                    onClick={() => applyProposal.mutate(p.id)}
                    aria-label={`Approve this change for ${p.itemName ?? "the item"}`}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className={btnCls}
                    disabled={applyProposal.isPending || dismissProposal.isPending}
                    onClick={() => dismissProposal.mutate(p.id)}
                    aria-label={`Dismiss this change for ${p.itemName ?? "the item"}`}
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {decided.length > 0 && (
          <div className="mt-4">
            <h3 className="text-sm font-semibold text-[var(--text)]">
              Recently decided
            </h3>
            <ul className="mt-2 space-y-1">
              {decided.map((p) => (
                <li key={p.id} className="text-sm text-[var(--dim)]">
                  <span className="font-medium text-[var(--text)]">
                    {EBAY_KIND_LABELS[p.kind]}
                  </span>{" "}
                  — {p.itemName ?? "Unnamed item"}
                  {p.itemRef ? ` (${p.itemRef})` : ""} ·{" "}
                  {p.status === "applied" ? "approved & applied" : "dismissed"}
                  {p.decidedAt ? ` · ${fmtWhen(p.decidedAt)}` : ""}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Stage>("bought");
  const [view, setView] = useState<"cards" | "spreadsheet">("cards");
  const [editing, setEditing] = useState<Item | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [showAddBundle, setShowAddBundle] = useState(false);
  const [showAddItem, setShowAddItem] = useState(false);
  const [itemFilter, setItemFilter] = useState<
    | "all"
    | "unapproved"
    | "needs-id"
    | "needs-price"
    | "approved"
    | "ready-to-write"
    | "no-photos"
    | "not-on-sheet"
    | "on-sheet"
  >("all");
  const [combineTitle, setCombineTitle] = useState("");
  const [combineConfirm, setCombineConfirm] = useState(false);
  const [showPhotoCheck, setShowPhotoCheck] = useState(false);
  const [showEbaySync, setShowEbaySync] = useState(false);
  const seededRef = useRef(false);

  const data = useQuery({
    queryKey: ["flipping"],
    queryFn: () => api.listItems({}),
  });

  // Pending eBay changes waiting for approval — shown as a count on the
  // eBay sync button so they're visible without opening the panel. The
  // panel uses the same query key, so this is one shared fetch.
  const ebayProposalsQuery = useQuery({
    queryKey: ["ebayProposals"],
    queryFn: async () => await api.listEbayProposals({}),
  });
  const pendingEbayCount = (
    ebayProposalsQuery.data?.proposals ?? []
  ).filter((p) => p.status === "pending").length;

  const seed = useMutation({
    mutationFn: async () => await api.seedBoughtBaseline({}),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["flipping"] }),
  });

  useEffect(() => {
    if (data.data && data.data.bundles.length === 0 && !seededRef.current) {
      seededRef.current = true;
      seed.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.data]);

  const batchApprove = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.batchApprove({ itemIds: ids, approveId: true, approvePrice: true }),
    onSuccess: () => {
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });
  const batchUnapprove = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.batchApprove({ itemIds: ids, approveId: false, approvePrice: false }),
    onSuccess: () => {
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });
  const combine = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.mergeItems({
        itemIds: ids,
        title: combineTitle,
      }),
    onSuccess: () => {
      setSelected(new Set());
      setCombineTitle("");
      setCombineConfirm(false);
      queryClient.invalidateQueries({ queryKey: ["flipping"] });
    },
  });

  const toggleSelect = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const all = data.data;
  const counts = useMemo(() => {
    const c: Record<Stage, number> = { prospects: 0, potential: 0, bought: 0, uploaded: 0, sold: 0 };
    if (all) for (const i of all.items) if (!i.dropped) c[i.stage] += 1;
    return c;
  }, [all]);

  const boughtValue = useMemo(() => {
    if (!all) return 0;
    return all.items
      .filter((i) => i.stage === "bought" && !i.dropped)
      .reduce((sum, i) => sum + (i.joshPrice ?? i.priceMid ?? i.listedPrice ?? 0), 0);
  }, [all]);
  const uploadedValue = useMemo(() => {
    if (!all) return 0;
    return all.items
      .filter((i) => i.stage === "uploaded" && !i.dropped)
      .reduce((sum, i) => sum + (i.listedPrice ?? i.joshPrice ?? i.priceMid ?? 0), 0);
  }, [all]);
  const soldNet = useMemo(() => {
    if (!all) return 0;
    return all.items
      .filter((i) => i.stage === "sold")
      .reduce((sum, i) => sum + (i.total ?? 0), 0);
  }, [all]);

  const tabItems = useMemo(
    () => (all ? all.items.filter((i) => i.stage === tab) : []),
    [all, tab],
  );
  // Item filters (Josh, 9 Dec 2026): slice the current tab by approval
  // state, photos and spreadsheet state, so e.g. everything still
  // unapproved — or everything ready to write — is one tap away. The
  // filter applies to both the cards and the spreadsheet view's
  // "to be uploaded" table; the sheet mirror is split by tab on its own
  // stock rule (sold → Sold, listed → Uploaded, else Bought).
  const photoCountByItem = useMemo(() => {
    const m = new Map<number, number>();
    for (const p of all?.photos ?? []) {
      if (p.itemId != null) m.set(p.itemId, (m.get(p.itemId) ?? 0) + 1);
    }
    return m;
  }, [all]);
  const filteredTabItems = useMemo(
    () =>
      tabItems.filter((i) => {
        switch (itemFilter) {
          case "unapproved":
            return !i.idApproved || !i.priceApproved;
          case "needs-id":
            return !i.idApproved;
          case "needs-price":
            return !i.priceApproved;
          case "approved":
            return i.idApproved && i.priceApproved;
          case "ready-to-write":
            return (
              (i.stage === "bought" || i.stage === "uploaded") &&
              i.idApproved &&
              i.priceApproved &&
              i.taxesRow == null &&
              !i.dropped
            );
          case "no-photos":
            return (photoCountByItem.get(i.id) ?? 0) === 0;
          case "not-on-sheet":
            return i.taxesRow == null;
          case "on-sheet":
            return i.taxesRow != null;
          default:
            return true;
        }
      }),
    [tabItems, itemFilter, photoCountByItem],
  );
  const tabBundles = useMemo(() => {
    if (!all) return [];
    const ids = new Set(filteredTabItems.map((i) => i.bundleId).filter((x) => x != null));
    return all.bundles.filter((b) => b.stage === tab || ids.has(b.id));
  }, [all, filteredTabItems, tab]);
  const looseItems = filteredTabItems.filter((i) => i.bundleId == null);
  const listingsById = useMemo(
    () => new Map((all?.listings ?? []).map((l) => [l.id, l])),
    [all],
  );
  const itemsById = useMemo(
    () => new Map((all?.items ?? []).map((i) => [i.id, i])),
    [all],
  );
  const unapprovedIds = tabItems
    .filter((i) => !i.dropped && (!i.idApproved || !i.priceApproved))
    .map((i) => i.id);
  // Combining merges the selected items into ONE item (the individual
  // rows stop existing), so any selected item in this tab counts —
  // including ones still grouped under an old combined listing.
  const selectedForMerge = Array.from(selected).filter((id) => {
    const it = itemsById.get(id);
    return it && it.stage === tab && !it.dropped;
  });
  const selectedItems = Array.from(selected)
    .map((id) => itemsById.get(id))
    .filter((it): it is Item => it != null && it.stage === tab && !it.dropped);
  const selectedBundleIds = new Set(
    selectedForMerge.map((id) => itemsById.get(id)?.bundleId ?? 0),
  );
  const combineCrossBundle =
    selectedForMerge.length >= 2 && selectedBundleIds.size > 1;
  const listingsForItems = (list: Item[]): Listing[] => {
    if (!all) return [];
    const ids = new Set(list.map((i) => i.id));
    return all.listings.filter(
      (l) => l.itemIds.length > 0 && l.itemIds.every((id) => ids.has(id)),
    );
  };

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main
        className={`mx-auto px-4 pb-10 ${view === "spreadsheet" ? "max-w-none" : "max-w-3xl"}`}
      >
        <div className="flex gap-2 overflow-x-auto py-3" role="tablist" aria-label="Flipping stages">
          {STAGES.map((s) => (
            <button
              key={s.key}
              role="tab"
              aria-selected={tab === s.key}
              className={`flex-1 rounded-xl border px-3 py-2 text-left ${
                tab === s.key
                  ? "border-[var(--accent)] bg-[var(--surface)]"
                  : "border-[var(--border)] bg-[var(--surface)] opacity-70"
              }`}
              onClick={() => {
                setTab(s.key);
                setSelected(new Set());
                setShowAddBundle(false);
                setShowAddItem(false);
                setShowPhotoCheck(false);
              }}
            >
              <span className="block text-sm font-semibold text-[var(--text)]">{s.label}</span>
              <span className="block font-mono text-xs text-[var(--dim)]">
                {counts[s.key]} items
                {s.key === "bought" && boughtValue > 0 && ` · ${gbp(boughtValue)} stock`}
                {s.key === "uploaded" && uploadedValue > 0 && ` · ${gbp(uploadedValue)} listed`}
                {s.key === "sold" && soldNet !== 0 && ` · ${gbp(soldNet)} net`}
              </span>
            </button>
          ))}
        </div>

        {data.isPending && <p className="py-8 text-center text-[var(--dim)]">Loading…</p>}
        {data.error && (
          <p className="py-8 text-center text-[var(--bad)]">
            Couldn't load your items. Pull to retry or reopen the app.
          </p>
        )}

        {all && (
          <>
            <div className="mb-3 flex flex-wrap gap-2">
              <button type="button" className={btnPrimaryCls} onClick={() => { setShowAddBundle((v) => !v); setShowAddItem(false); }}>
                Add bundle
              </button>
              <button type="button" className={btnCls} onClick={() => { setShowAddItem((v) => !v); setShowAddBundle(false); }}>
                Add item (no bundle)
              </button>
              <div
                className="flex overflow-hidden rounded-lg border border-[var(--border)]"
                role="group"
                aria-label="Item view"
              >
                <button
                  type="button"
                  aria-pressed={view === "cards"}
                  className={`px-3 py-2 text-sm font-medium ${
                    view === "cards"
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--surface)] text-[var(--text)]"
                  }`}
                  onClick={() => setView("cards")}
                >
                  Cards
                </button>
                <button
                  type="button"
                  aria-pressed={view === "spreadsheet"}
                  className={`px-3 py-2 text-sm font-medium ${
                    view === "spreadsheet"
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--surface)] text-[var(--text)]"
                  }`}
                  onClick={() => setView("spreadsheet")}
                >
                  Spreadsheet
                </button>
              </div>
              <button
                type="button"
                className={btnCls}
                aria-pressed={showEbaySync}
                onClick={() => setShowEbaySync((v) => !v)}
              >
                eBay sync
                {pendingEbayCount > 0
                  ? ` (${pendingEbayCount} to approve)`
                  : ""}
              </button>
              {unapprovedIds.length > 0 && (
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => setSelected(new Set(unapprovedIds))}
                >
                  Select all needing review ({unapprovedIds.length})
                </button>
              )}
              {selected.size > 0 && (
                <>
                  <button
                    type="button"
                    className={btnCls}
                    disabled={batchApprove.isPending}
                    onClick={() => batchApprove.mutate(Array.from(selected))}
                  >
                    Approve selected ID + price ({selected.size})
                  </button>
                  <button
                    type="button"
                    className={btnCls}
                    disabled={batchUnapprove.isPending}
                    onClick={() => batchUnapprove.mutate(Array.from(selected))}
                  >
                    Unapprove selected ({selected.size})
                  </button>
                  <button
                    type="button"
                    className={btnCls}
                    aria-pressed={showPhotoCheck}
                    onClick={() => setShowPhotoCheck((v) => !v)}
                  >
                    Check from photos ({selectedItems.length})
                  </button>
                </>
              )}
            </div>

            {showAddBundle && (
              <AddBundleForm stage={tab} onDone={() => setShowAddBundle(false)} />
            )}

            {showAddItem && (
              <AddLooseItemForm stage={tab} onDone={() => setShowAddItem(false)} />
            )}

            {showPhotoCheck && selectedItems.length > 0 && (
              <PhotoCheckPanel
                items={selectedItems}
                onClose={() => setShowPhotoCheck(false)}
              />
            )}

            {showEbaySync && (
              <EbaySyncPanel onClose={() => setShowEbaySync(false)} />
            )}

            <div className="mb-3 flex flex-wrap items-center gap-2">
              <label
                className="text-sm font-medium text-[var(--dim)]"
                htmlFor="item-filter"
              >
                Show
              </label>
              <div className="min-w-52 max-w-xs flex-1">
                <select
                  id="item-filter"
                  className={inputCls}
                  value={itemFilter}
                  onChange={(e) =>
                    setItemFilter(e.target.value as typeof itemFilter)
                  }
                  aria-label="Filter items in this tab"
                >
                  <option value="all">All items</option>
                  <option value="unapproved">Not fully approved</option>
                  <option value="needs-id">ID not approved</option>
                  <option value="needs-price">Price not approved</option>
                  <option value="approved">ID + price approved</option>
                  <option value="ready-to-write">
                    Ready to write to spreadsheet
                  </option>
                  <option value="no-photos">No photos yet</option>
                  <option value="not-on-sheet">Not on spreadsheet yet</option>
                  <option value="on-sheet">On the spreadsheet</option>
                </select>
              </div>
              <span className="text-sm text-[var(--dim)]">
                Showing {filteredTabItems.length} of {tabItems.length} in{" "}
                {STAGES.find((s) => s.key === tab)?.label}
              </span>
            </div>

            {selectedForMerge.length >= 2 && !combineCrossBundle && (
              <div className="mb-4 rounded-xl border border-[var(--accent)] bg-[var(--surface)] p-3">
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    {...FIELDS.mergeItems.title}
                    className={inputCls}
                    placeholder="Name for the combined item (optional — blank uses Character + Series)"
                    aria-label="Combined item name"
                    value={combineTitle}
                    onChange={(e) => setCombineTitle(e.target.value)}
                  />
                  <button
                    type="button"
                    className={btnPrimaryCls}
                    disabled={combine.isPending}
                    onClick={() => setCombineConfirm(true)}
                  >
                    Combine {selectedForMerge.length} into one item
                  </button>
                </div>
                {combineConfirm && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-[var(--bad)]">
                      Combine into one item? The {selectedForMerge.length}{" "}
                      individual items will be replaced by a single item
                      with their prices added together and their photos
                      moved over — this can't be split back afterwards.
                    </span>
                    <button
                      type="button"
                      className={btnCls}
                      disabled={combine.isPending}
                      onClick={() => combine.mutate(selectedForMerge)}
                      aria-label="Confirm combine into one item"
                    >
                      {combine.isPending ? "Combining…" : "Combine into one item"}
                    </button>
                    <button
                      type="button"
                      className={btnCls}
                      onClick={() => setCombineConfirm(false)}
                      aria-label="Cancel combine"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )}

            {combineCrossBundle && (
              <p className="mb-4 rounded-xl border border-[var(--warn)] bg-[var(--surface)] p-3 text-sm text-[var(--text)]">
                Those items are in different bundles — combining has to stay
                within one bundle. Select items from a single bundle to
                combine them into one item.
              </p>
            )}

            {view === "spreadsheet" ? (
              <TaxesSpreadsheetSections
                items={filteredTabItems}
                allItems={all.items}
                tab={tab}
                onEditItem={setEditing}
              />
            ) : (
              <>
                {tabBundles.map((b) => (
              <BundleSection
                key={b.id}
                bundle={b}
                items={filteredTabItems.filter((i) => i.bundleId === b.id)}
                photos={all.photos}
                listings={listingsForItems(
                  filteredTabItems.filter((i) => i.bundleId === b.id),
                )}
                itemsById={itemsById}
                listingsById={listingsById}
                selected={selected}
                onToggleSelect={toggleSelect}
                onEdit={setEditing}
              />
            ))}

            {looseItems.length > 0 && (
              <BundleSection
                bundle={null}
                items={looseItems}
                photos={all.photos}
                listings={listingsForItems(looseItems)}
                itemsById={itemsById}
                listingsById={listingsById}
                selected={selected}
                onToggleSelect={toggleSelect}
                onEdit={setEditing}
              />
            )}
              </>
            )}

            {view === "cards" && tabItems.length === 0 && tabBundles.length === 0 && (
              <p className="py-6 text-center text-sm text-[var(--dim)]">
                Nothing in {STAGES.find((s) => s.key === tab)?.label} yet. Add a
                bundle above to get started — nothing you enter is mandatory, so
                a name alone is enough.
              </p>
            )}
            {view === "cards" &&
              tabItems.length > 0 &&
              filteredTabItems.length === 0 && (
                <p className="py-6 text-center text-sm text-[var(--dim)]">
                  No items in this tab match that filter — pick "All items"
                  above to see everything again.
                </p>
              )}
          </>
        )}
      </main>

      {editing && (
        <ItemEditor
          item={itemsById.get(editing.id) ?? editing}
          photos={(data.data?.photos ?? []).filter(
            (p) => p.itemId === editing.id,
          )}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
