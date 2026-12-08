// Flipping Management App — Prospects / Potential / Bought / Sold pipeline.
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
type Stage = "prospects" | "potential" | "bought" | "sold";

const STAGES: { key: Stage; label: string }[] = [
  { key: "prospects", label: "Prospects" },
  { key: "potential", label: "Potential" },
  { key: "bought", label: "Bought" },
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
      item.stage === "bought"
        ? (item.listedPrice ?? item.joshPrice ?? item.priceMid)
        : item.listedPrice,
    ),
    soldPrice: n(item.soldPrice),
    soldDate: s(item.soldDate),
    shippingCosts: n(item.shippingCosts),
    protection: n(item.protection),
    vat: n(item.vat),
    soldOn: s(item.soldOn),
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

        {f.stage === "bought" ? (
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
          {f.stage !== "bought" && (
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
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3">
          <AreaField label="eBay description" value={f.ebayDescription} onChange={(v) => { set("ebayDescription")(v); setEbayManual(true); }} />
          <AreaField label="Vinted description" value={f.vintedDescription} onChange={(v) => { set("vintedDescription")(v); setVintedManual(true); }} />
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
          link it to its eBay and Vinted listings once they exist. Nothing
          here is written out automatically yet — these are the links the
          Taxes and sold syncs will use.
        </p>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField label="Taxes spreadsheet row" value={f.taxesRow} onChange={set("taxesRow")} />
          <TextField label="Money received date (YYYY-MM-DD)" value={f.payoutDate} onChange={set("payoutDate")} maxLength={10} />
          <TextField label="eBay listing ID" value={f.ebayListingId} onChange={set("ebayListingId")} maxLength={64} />
          <TextField label="Vinted listing ID" value={f.vintedListingId} onChange={set("vintedListingId")} maxLength={64} />
        </div>
        <p className="mt-2 text-sm text-[var(--dim)]">
          Last synced to the Taxes spreadsheet:{" "}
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
        : item.stage === "bought"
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
            {item.stage === "bought" && item.listedState === "live" && (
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
            {item.stage === "bought" && item.listedState === "ended" && (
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
          {item.stage === "bought" ? (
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
          {item.stage === "bought" && !item.dropped && (
            <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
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
                  const order: Stage[] = ["prospects", "potential", "bought", "sold"];
                  const next = order[order.indexOf(bundle.stage) + 1];
                  if (next) moveBundle.mutate(next);
                }}
              >
                Move bundle to{" "}
                {bundle.stage === "prospects"
                  ? "Potential"
                  : bundle.stage === "potential"
                    ? "Bought"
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

function TaxesTable({ items }: { items: Item[] }) {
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
      <p className="mb-2 text-sm text-[var(--dim)]">
        Every field from the Taxes Listings tab, edited right here — changes
        save when you tap out of a cell. Days Since Listing and Total work
        themselves out from the other fields. Each item's FLIP- ID is shown
        under its name — that ID never changes, and the Taxes row and
        listing ID columns at the end link the item to its spreadsheet row
        and its eBay/Vinted listings. Changing a Bought item's
        listed price takes its price approval off until you re-approve it,
        and typing your own eBay or Vinted title or description stops the
        generated wording overwriting it.
      </p>
      <div className="overflow-x-auto rounded-xl border border-[var(--border)] bg-[var(--surface)]">
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-[var(--border)]">
              <th scope="col" className={`${thCls} sticky left-0 z-10 bg-[var(--surface)]`}>
                Item
              </th>
              <th scope="col" className={thCls}>Manufacturer</th>
              <th scope="col" className={thCls}>Brand</th>
              <th scope="col" className={thCls}>Character</th>
              <th scope="col" className={thCls}>Series</th>
              <th scope="col" className={thCls}>Year</th>
              <th scope="col" className={thCls}>Accessories</th>
              <th scope="col" className={thCls}>Packaging</th>
              <th scope="col" className={thCls}>Condition</th>
              <th scope="col" className={thCls}>Condition Notes</th>
              <th scope="col" className={thCls}>Additional Comments</th>
              <th scope="col" className={thCls}>eBay Title</th>
              <th scope="col" className={thCls}>eBay Description</th>
              <th scope="col" className={thCls}>Vinted Title</th>
              <th scope="col" className={thCls}>Vinted Description</th>
              <th scope="col" className={thCls}>Internal description</th>
              <th scope="col" className={thCls}>Listed Date</th>
              <th scope="col" className={thCls}>Days Since Listing</th>
              <th scope="col" className={thCls}>eBay?</th>
              <th scope="col" className={thCls}>Vinted?</th>
              <th scope="col" className={thCls}>Listed Price</th>
              <th scope="col" className={thCls}>Sold?</th>
              <th scope="col" className={thCls}>Sold Price</th>
              <th scope="col" className={thCls}>Sold Date</th>
              <th scope="col" className={thCls}>Shipping Costs</th>
              <th scope="col" className={thCls}>Protection</th>
              <th scope="col" className={thCls}>VAT</th>
              <th scope="col" className={thCls}>Total</th>
              <th scope="col" className={thCls}>Sold On</th>
              <th scope="col" className={thCls}>ID approved</th>
              <th scope="col" className={thCls}>Price approved</th>
              <th scope="col" className={thCls}>Taxes row</th>
              <th scope="col" className={thCls}>eBay listing ID</th>
              <th scope="col" className={thCls}>Vinted listing ID</th>
              <th scope="col" className={thCls}>Money received</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const name = displayName(item) || "Unnamed item";
              // On a Bought item the listed price starts from Josh's price
              // where he set one, otherwise Muse's suggested price.
              const listedShown =
                item.stage === "bought"
                  ? (item.listedPrice ?? item.joshPrice ?? item.priceMid)
                  : item.listedPrice;
              return (
                <tr
                  key={item.id}
                  className={`border-b border-[var(--border)] last:border-0 ${
                    item.dropped ? "opacity-60" : ""
                  }`}
                >
                  <td
                    className={`${tdCls} sticky left-0 z-10 min-w-44 bg-[var(--surface)]`}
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
                  </td>
                  <td className={tdCls}>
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
                  </td>
                  <td className={tdCls}>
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
                  </td>
                  <td className={tdCls}>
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
                  colSpan={35}
                  className="px-3 py-6 text-center text-sm text-[var(--dim)]"
                >
                  No items in this tab yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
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
  const [combineTitle, setCombineTitle] = useState("");
  const [combineConfirm, setCombineConfirm] = useState(false);
  const seededRef = useRef(false);

  const data = useQuery({
    queryKey: ["flipping"],
    queryFn: () => api.listItems({}),
  });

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
    const c: Record<Stage, number> = { prospects: 0, potential: 0, bought: 0, sold: 0 };
    if (all) for (const i of all.items) if (!i.dropped) c[i.stage] += 1;
    return c;
  }, [all]);

  const boughtValue = useMemo(() => {
    if (!all) return 0;
    return all.items
      .filter((i) => i.stage === "bought" && !i.dropped)
      .reduce((sum, i) => sum + (i.joshPrice ?? i.priceMid ?? i.listedPrice ?? 0), 0);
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
  const tabBundles = useMemo(() => {
    if (!all) return [];
    const ids = new Set(tabItems.map((i) => i.bundleId).filter((x) => x != null));
    return all.bundles.filter((b) => b.stage === tab || ids.has(b.id));
  }, [all, tabItems, tab]);
  const looseItems = tabItems.filter((i) => i.bundleId == null);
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
              }}
            >
              <span className="block text-sm font-semibold text-[var(--text)]">{s.label}</span>
              <span className="block font-mono text-xs text-[var(--dim)]">
                {counts[s.key]} items
                {s.key === "bought" && boughtValue > 0 && ` · ${gbp(boughtValue)} stock`}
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
              <button type="button" className={btnPrimaryCls} onClick={() => setShowAddBundle((v) => !v)}>
                Add bundle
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
                </>
              )}
            </div>

            {showAddBundle && (
              <AddBundleForm stage={tab} onDone={() => setShowAddBundle(false)} />
            )}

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
              <TaxesTable items={tabItems} />
            ) : (
              <>
                {tabBundles.map((b) => (
              <BundleSection
                key={b.id}
                bundle={b}
                items={tabItems.filter((i) => i.bundleId === b.id)}
                photos={all.photos}
                listings={listingsForItems(
                  tabItems.filter((i) => i.bundleId === b.id),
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
