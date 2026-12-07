# Data Plan

## Context provenance
- `Flipping management app agreed 7 Dec 2026` spec in `~/workspace/goals/flipping-management-app/GOAL.md` (handed-off goal file; read in full during Plan) — defines the four tabs, batch + individual approval, separate identification/price approval, one recheck with reason, reference-image slot, drop/add/combine listings, bulk photo upload then assignment, Taxes Listings field mirror, no mandatory fields.
- Seed data: `~/workspace/goals/flipping-management-app/hidden_files/bought-seed-transformers-baseline.json` (read in full during Plan) — Transformers bundle bought on eBay for £493.48, 29 grouped entries, Muse asking-price suggestions totalling £887.70 vs Josh's quick-note prices totalling £793. Prices are public asking prices, NOT sold prices, and are labelled as such in the UI.
- `Continue without logging in` / eBay ToS finding (prior user exchange in parent conversation) — no eBay login, no sold-price claims, no live eBay/Vinted/Taxes automation in this build.
- Josh's quick-note prices have no series recorded; series comes only from Muse's identification string in the seed, with confidence carried over and `uncertain` allowed.

## Tested sources
### Local seed file (Transformers baseline)
**Used by**: `seedBoughtBaseline` action (post-submit, idempotent — runs only when the bundles table is empty)
**Test command**: `muse.read ~/workspace/goals/flipping-management-app/hidden_files/bought-seed-transformers-baseline.json`
**Sample output**: bundle_id `baseline-transformers-2026-12-07`, canonical_url `https://www.ebay.co.uk/itm/307224693832`, purchase_price_gbp 493.48, 29 item entries each with name, muse_identification, confidence, muse_price_gbp, josh_price_gbp, quantity.
**Processing**: Grouped entries are expanded into individual item rows per the goal spec: Reflector quantity 3 → 3 rows (combined prices split evenly, remainder on last row so totals reconcile to £74.99 Muse / £80 Josh); `Thundercracker and Skywarp` → 2 rows (£34.99 Muse / £27.50 Josh each, from the £69.98 / £55 pair prices, note kept that Josh priced the pair together); `Blaster and Eject` → 2 rows (combined price split, split noted on each row). All other entries map 1:1. Series is parsed from the Muse identification string (e.g. `Siege`, `Earthrise`, `Studio Series 86`) plus class where present; confidence stored per item. Items land in stage `bought`, identification and price unapproved so Josh reviews them in the app.

## Web-search sources
None — no live external data in this build. Reference images are user-uploaded or a URL Josh pastes; no image search (credit-conscious core build).

## Agent-task sources
None.

## Long-term data behavior
- **Refresh policy**: None. All data is user-entered or the one-time seed; no schedules, no external sync.
- **Growth**: Items accumulate across the four stages; bundles group items; photos stored as blobs keyed per item/bundle.
- **Ordering**: Items newest-first within a stage; bundles newest-first.
- **Time semantics**: Dates (listed date, sold date, auction end) stored as plain date/timestamp fields the user sets; Days Since Listing computed from Listed Date at read time, mirroring the Taxes sheet formula behaviour (0 when sold).

## Rejected approaches
- **Live eBay/Vinted/Taxes-sheet automation**:
  **Why rejected**: Explicitly out of scope for this credit-conscious core build; eBay login would breach eBay's terms per the earlier finding, and Vinted has no general public seller API.
- **Sourcing reference images via web/image search at build time**:
  **Why rejected**: Adds usage cost and licensing/accuracy risk; the slot accepts an upload or a pasted image URL instead, clearly labelled as a reference, not Josh's item.
