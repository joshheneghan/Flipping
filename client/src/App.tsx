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
  "rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-semibold text-white";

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
    listedPrice: n(item.listedPrice),
    soldPrice: n(item.soldPrice),
    soldDate: s(item.soldDate),
    shippingCosts: n(item.shippingCosts),
    protection: n(item.protection),
    vat: n(item.vat),
    soldOn: s(item.soldOn),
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
          <TextField label="Accessories (Muse fills in — correct if wrong)" value={f.accessories} onChange={set("accessories")} />
          <TextField label="Packaging (yours to set)" value={f.packaging} onChange={set("packaging")} maxLength={500} />
          <TextField label="Condition (yours to set)" value={f.condition} onChange={set("condition")} maxLength={200} />
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3">
          <AreaField label="Condition Notes (optional — yours to set)" value={f.conditionNotes} onChange={set("conditionNotes")} />
          <AreaField label="Additional Comments (optional — your notes, e.g. missing an item)" value={f.additionalComments} onChange={set("additionalComments")} />
        </div>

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
          <TextField label="Listed price (£)" value={f.listedPrice} onChange={set("listedPrice")} />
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
            {item.seriesUncertain && "Series uncertain · "}
            {item.year != null && `${item.year} · `}
            {item.confidence && `confidence: ${item.confidence}`}
            {!item.series && "Series not set"}
          </p>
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
          {item.stage === "bought" && item.daysSinceListing != null && item.listedDate && (
            <p className="text-xs text-[var(--dim)]">
              Listed {item.daysSinceListing} day{item.daysSinceListing === 1 ? "" : "s"} ago
              {item.onEbay && " · eBay"}
              {item.onVinted && " · Vinted"}
              {item.listedPrice != null && ` · ${gbp(item.listedPrice)}`}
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
        {items.map((item) => (
          <ItemCard
            key={item.id}
            item={item}
            photos={photos.filter((p) => p.itemId === item.id)}
            listingTitle={
              item.listingId != null
                ? (listingsById.get(item.listingId)?.title ?? "combined")
                : null
            }
            selected={selected.has(item.id)}
            onToggleSelect={onToggleSelect}
            onEdit={onEdit}
          />
        ))}
        {items.length === 0 && (
          <p className="text-sm text-[var(--dim)]">No items here yet.</p>
        )}
      </div>

      <ListingsSection listings={listings} itemsById={itemsById} />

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
// Combined listings — rendered inside the bundle section their items belong
// to, so a combined listing never appears outside its bundle.
// ---------------------------------------------------------------------------

function ListingsSection({
  listings,
  itemsById,
}: {
  listings: Listing[];
  itemsById: Map<number, Item>;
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
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  if (listings.length === 0) return null;
  return (
    <section className="mb-5">
      <h3 className="mb-2 text-base font-semibold text-[var(--text)]">
        Combined listings
      </h3>
      <div className="flex flex-col gap-2">
        {listings.map((l) => (
          <div
            key={l.id}
            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text)]">
                {l.title || "Combined listing"}
              </span>
              <Chip tone={l.state === "live" ? "ok" : "dim"}>{l.state}</Chip>
              {l.listedPrice != null && (
                <span className="font-mono text-sm">{gbp(l.listedPrice)}</span>
              )}
              {l.onEbay && <Chip tone="dim">eBay</Chip>}
              {l.onVinted && <Chip tone="dim">Vinted</Chip>}
            </div>
            <p className="mt-1 text-sm text-[var(--dim)]">
              {l.itemIds
                .map((id) => {
                  const it = itemsById.get(id);
                  return it ? displayName(it) : `#${id}`;
                })
                .join(" + ")}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {l.state !== "live" ? (
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => update.mutate({ id: l.id, state: "live" })}
                >
                  Mark live
                </button>
              ) : (
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => update.mutate({ id: l.id, state: "ended" })}
                >
                  Mark ended
                </button>
              )}
              <button
                type="button"
                className={btnCls}
                onClick={() => update.mutate({ id: l.id, onEbay: !l.onEbay })}
              >
                {l.onEbay ? "Remove eBay" : "Add eBay"}
              </button>
              <button
                type="button"
                className={btnCls}
                onClick={() => update.mutate({ id: l.id, onVinted: !l.onVinted })}
              >
                {l.onVinted ? "Remove Vinted" : "Add Vinted"}
              </button>
              <button
                type="button"
                className={btnCls}
                onClick={() => dissolve.mutate(l.id)}
              >
                Split back into singles
              </button>
              {confirmDeleteId === l.id ? (
                <>
                  <span className="self-center text-sm font-medium text-[var(--bad)]">
                    Delete this listing? The items stay, as individual
                    listings.
                  </span>
                  <button
                    type="button"
                    className={btnCls}
                    disabled={dissolve.isPending}
                    onClick={() => dissolve.mutate(l.id)}
                    aria-label={`Confirm delete listing ${l.title || "combined listing"}`}
                  >
                    {dissolve.isPending ? "Deleting…" : "Delete listing"}
                  </button>
                  <button
                    type="button"
                    className={btnCls}
                    onClick={() => setConfirmDeleteId(null)}
                    aria-label="Cancel delete listing"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => setConfirmDeleteId(l.id)}
                  aria-label={`Delete listing ${l.title || "combined listing"}`}
                >
                  Delete listing
                </button>
              )}
            </div>
          </div>
        ))}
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
// App
// ---------------------------------------------------------------------------

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Stage>("bought");
  const [editing, setEditing] = useState<Item | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [showAddBundle, setShowAddBundle] = useState(false);
  const [combineTitle, setCombineTitle] = useState("");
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
    mutationFn: async () =>
      await api.createListing({
        itemIds: Array.from(selected),
        title: combineTitle,
        listedPrice: null,
      }),
    onSuccess: () => {
      setSelected(new Set());
      setCombineTitle("");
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
  const selectedUngrouped = Array.from(selected).filter((id) => {
    const it = itemsById.get(id);
    return it && it.stage === tab && it.listingId == null && !it.dropped;
  });
  const selectedBundleIds = new Set(
    selectedUngrouped.map((id) => itemsById.get(id)?.bundleId ?? 0),
  );
  const combineCrossBundle =
    selectedUngrouped.length >= 2 && selectedBundleIds.size > 1;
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
      <main className="mx-auto max-w-3xl px-4 pb-10">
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

            {selectedUngrouped.length >= 2 && !combineCrossBundle && (
              <div className="mb-4 flex flex-col gap-2 rounded-xl border border-[var(--accent)] bg-[var(--surface)] p-3 sm:flex-row">
                <input
                  {...FIELDS.createListing.title}
                  className={inputCls}
                  placeholder="Listing title for the combined items (e.g. Thundercracker + Skywarp)"
                  aria-label="Combined listing title"
                  value={combineTitle}
                  onChange={(e) => setCombineTitle(e.target.value)}
                />
                <button
                  type="button"
                  className={btnPrimaryCls}
                  disabled={combine.isPending}
                  onClick={() => combine.mutate()}
                >
                  Combine {selectedUngrouped.length} into one listing
                </button>
              </div>
            )}

            {combineCrossBundle && (
              <p className="mb-4 rounded-xl border border-[var(--warn)] bg-[var(--surface)] p-3 text-sm text-[var(--text)]">
                Those items are in different bundles — a combined listing has
                to stay within one bundle. Select items from a single bundle
                to combine them.
              </p>
            )}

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

            {tabItems.length === 0 && tabBundles.length === 0 && (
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
