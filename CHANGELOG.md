# Changelog

All notable changes to the Bobacafe inventory & PO suite are documented here.
Format follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`).

## [1.2.2] - 2026-12-21

**TL;DR:** Fixed Daily Ledger unnecessarily re-querying Databricks on every store switch after any write, added lazy stale-flag cache invalidation so other stores only refresh if visited after an edit, and replaced the misleading empty `"No audit"` flash with a loading state on first load.

### Fixed
- **Daily Ledger read/write cache decoupling (`apps/stores-tabular/src/context/ConfigContext.jsx`):** Split store-switch reads (`force = false`) from post-write refreshes (`lhRefreshTick`), eliminating the bug where `lhRefreshTick > 0` stayed `true` permanently and forced a Databricks refetch on every store switch. Writes now lazily mark inactive cached stores `stale: true` (0 queries unless visited) and refresh only the active store while keeping cached rows visible.
- **Daily Ledger loading state (`stores-tabular` & `warehouse-tabular`, `Ledger.jsx`):** Display a `Загрузка журнала…` / `Loading ledger…` indicator instead of the empty `"No audit"` box while a store's ledger is loading for the first time.

## [1.2.1] - 2026-12-21

**TL;DR:** Fixed a bug where editing a past audit overwrote its `audit_timestamp` with the current date/time, which caused post-audit POS sales to be skipped (e.g. Bon Passage cups showing `0` sales since Dec 14 and `0` PO suggestion). Existing audits now keep immutable `audit_date` & `audit_timestamp` across `audit-app` and the proxy worker, and Lakehouse SQL views clamp mismatched timestamps to `audit_date 23:59:59`.

### Fixed
- **Immutable date/time on audit edits (`apps/audit-app`, `apps/databricks-proxy/worker.js`):**
  - Updated `/lh/audit` `MERGE` in `worker.js` (`WHEN MATCHED THEN UPDATE SET status = s.status`) so editing an existing `audit_id` never overwrites `store_id`, `audit_date`, or `audit_timestamp`.
  - Updated `saveAudit()` in `apps/audit-app/src/services/d1.js` and `App.jsx` to look up and lock existing `audit_date` & `audit_timestamp` when editing, prevent same-day auto-fetch from overriding an explicitly edited historical audit, and stamp brand-new backdated audits as `${auditDate}T23:59:59` instead of `now()`.
- **SQL timestamp date-clamp guard (`view_inventory_summary.sql`, `view_ledger_daily.sql`, `audit_po_oracle.py`):** Clamped `cut_ts` to `audit_date 23:59:59` whenever `audit_timestamp`'s MSK date does not match `audit_date`, protecting against historical edited/backdated audits ever skipping post-audit POS sales.
- **Data repair (`BON-010`):** Restored `BON-010` (`audit_date = 2026-12-14`) `audit_timestamp` from `2026-12-21T01:55:17Z` back to `2026-12-14T15:17:31Z`.

## [1.2.0] - 2026-12-20

**TL;DR:** Fixed every root cause behind wrong Purchase Orders (MSK vs. UTC audit cutoffs, missing corn dog trays, `partially_received` transfers, duplicate recipes/products), cut the Lakehouse from 15 tangled views down to 6 clean auto-deployed views, added a Variance tab + DQ warning banner + ingredient Scope (`item_class`) selector, and foolproofed the audit app with 1-audit-per-day enforcement, blind two-strike recount popups, and risk-gated manager approval.

### Fixed
- **Automatic corn dog tray depletion (`Подложка для корн-дога`, `id=95`):** Restored `packaging_ingredient_id = 95` on all 5 corn dog SKUs, corrected `id=95` `product_type` from `'corndogs'` to `'other'`, and updated `view_pos_sales_resolved.sql` so any `finished` item with `product_type = 'corndogs'` automatically depletes `1 × id=95` even when `packaging_ingredient_id` is `NULL` (prevents recurrence on newly added corn dog SKUs).
- **Unmapped finished goods & catalog duplicates:** Linked `Моти клубника в белом шоколаде` (`id=183` → `finished`, `mochi`, `product_id = 446`) and `Корн-дог двойной сыр` (`id=187` → `product_id = 458`), deduplicated 22 duplicate retail rows in `fact_recipe_ingredients` (`pid = 70, 181, 366`), and deactivated all 6 duplicate active `dim_product` rows (`366, 435, 211, 294, 335, 445` → `0` remaining `duplicate_product` DQ alerts). Added `GROUP BY` deduplication inside `view_pos_sales_resolved.sql` so duplicate recipe rows can never double-count consumption again.
- **UTC vs. MSK audit timestamp bug:** Standardized all audit, PO, and transaction timestamp cutoffs in `view_inventory_summary.sql`, `view_ledger_daily.sql`, and `view_inventory_movements.sql` to naive Moscow time (`Europe/Moscow`, shifting `...Z` UTC timestamps by `+3h`) to match SBIS POS `transactions.datetime`. Fixes systematic pre-audit sale double-subtraction across 12+ BON and 28+ RSQ items (eliminated phantom `Моти банан-шоколад` and `+1` pack inflation on `Газированная вода` / `Моти`).
- **Missing `partially_received` & duplicate transfer transactions:** Switched `view_inventory_movements.sql` to derive all vendor PO receipts and inter-store transfers directly from `fact_purchase_orders` + `fact_purchase_order_lines` (ignoring shadow PO rows in `fact_inventory_transactions` while preserving `PROD-...` production batches and manual `ADJ-...` adjustments), and removed shadow transfer writes from `stores-tabular` and `warehouse-tabular` `ConfigContext.jsx`.
- **PO DraftForm race & slow-mover precision:** Disabled `"Apply Suggested"` while `view_inventory_summary` is loading in both tabular apps, fixed `stores-tabular/DraftForm.jsx` to compute suggestions from `toLocation || store`, and removed premature 1-decimal `daily_avg` truncation in `useInventoryCalcs.jsx`.

### Changed
- **Pruned Lakehouse from 15 views → 6 core views (max depth = 2):**
  - **Layer 1 (2 primitives):** `view_pos_sales_resolved`, `view_inventory_movements`.
  - **Layer 2 (3 app views):** `view_inventory_summary` (replaces `view_current_inventory`, `view_store_stock`, `view_whs_stock`, `view_stock_stats`), `view_ledger_daily` (inlines `view_inventory_events_last_audit`), `view_inventory_dq` (inlines fixed nkey-matched `view_pos_sales_unmapped_dq`).
  - **Costing (1 view):** `view_ingredient_wac_30d`.
  - **Dropped 9 legacy/redundant views** from repo & Databricks (`view_current_inventory`, `view_store_stock`, `view_whs_stock`, `view_stock_stats`, `view_inventory_events_last_audit`, `view_pos_sales_unmapped_dq`, `view_production_boms`, `view_item_unit_cost`, `view_product_recipe_cogs`), repointed `mv_inventory` to `view_inventory_summary`, and switched both `stores-tabular` and `warehouse-tabular` to a single `fetchInventorySummary` query (cutting 1 redundant Databricks SQL query per load).

### Added
- **Ingredient Scope (`item_class`) selector (`stores-tabular` & `warehouse-tabular`, Recipes → Ingredients):** Replaced the legacy `W.H. Only` toggle with a color-coded `Scope / Класс` dropdown (`Stores only`, `WHS only`, `WHS + Stores`, `Intermediate`, and `Finished (POS)` when linked to `dim_product`), syncing both `item_class` and `is_warehouse_only` cleanly to Databricks & D1 (and updating `scripts/sync_d1_to_databricks_tabular.py` to preserve UI-set `item_class`/`product_id` during nightly sync). Updated `Кролик маршмеллоу` (`id=188`) to `intermediate` so it appears in both WHS production/stock and store drink recipes/audits.
- **Post-Audit Variance tab (`stores-tabular`, `/variance`):** Reuses the existing `view_inventory_summary` fetch (0 new views, 0 extra SQL queries) with new `expected_at_audit` column and strictly-earlier-date opening-audit windowing. Displays per-store shortages (actual audit vs. live expected stock, `%` over recipe, expandable balance card, 1-click Ledger jump, audit-typo tag) plus an **All Stores (Chain)** view that aggregates systemic recipe under-estimates across the network (excluding typo stores from chain totals).
- **1-stop Data Quality alarm view & UI banner (`view_inventory_dq.sql`, `packages/inventory-shared/components/DqWarningBanner.jsx`):** Surfaces unmapped 14d POS sales, duplicate recipes, duplicate active products, and suspected audit unit/spike/duplicate-day anomalies directly at the top of Purchase Orders and Recipes in both `stores-tabular` and `warehouse-tabular`.
- **Automated Databricks view deployment (`scripts/deploy_views.py`, `.github/workflows/deploy-lakehouse-views.yml`):** Automatically deploys all 6 Lakehouse views in topological order on every push to `main` touching `scripts/lakehouse_sql/*.sql`, eliminating live-vs-repo SQL drift.
- **Independent Raw-Table PO Oracle CLI (`scripts/audit_po_oracle.py`):** Verifies raw Lakehouse base tables (zero `view_*` queries) against live `view_inventory_summary` and `view_ledger_daily` for any store (`python scripts/audit_po_oracle.py BON RSQ WHS`).

- **Audit-app store names (`dim_stores`):** Corrected canonical Russian/English store names directly in Databricks `dim_stores` and `scripts/sync_d1_to_databricks_tabular.py` (`2 → ГРИН ПАРК`, `4 → ЧЕРНОМОРСКИЙ`, `5 → СОВЕТОВ`).
- **Audit-app 1-audit-per-store-per-day enforcement:** Both baristas and managers now auto-load any existing non-rejected audit for `(store, date)` into edit mode instead of creating duplicate 2nd/3rd daily audits (`BON-008/009/010`, `RSQ-015/017`), backed by a server-lookup merge guard in `saveAudit()` + Russian decimal-comma (`1,5`) parsing.
- **Audit-app blind guardrails & risk-gated manager approval:**
  - Added `apps/audit-app/src/utils/auditGuardrails.js` checking live expected stock (`view_inventory_summary`) silently in the background (blind count preserved — baristas never see expected numbers): flags **High risk** (`unit_typo` `<50 мл/гр` vs `≥500`, `spike_typo` `>3×` or `≥100k мл/гр` / `≥2k шт`, `zero_drop` `0` vs `≥2k мл/гр` / `≥15 шт`) and **Medium risk** (`≥30%` variance with noise floor).
  - **Two-strike employee recount gate:** On the first submission with flagged items, a blocking popup lists every at-risk item with its **name, unit, and blind reason** (no push-through button), clears those entries on `"Очистить и пересчитать"`, marks them `🔄 Пересчитайте`, and blocks submitting if left blank. After recounting: if clean → auto-approves immediately; if still flagged → pops up again keeping their entries and offers `"Всё равно отправить (на проверку)"` (`status = 'pending'`) for manager review.
  - Updated `view_inventory_summary.sql`, `view_ledger_daily.sql`, and `view_inventory_dq.sql` to `WHERE h.status = 'approved'` so unapproved `pending` audits never distort stock balances or PO recommendations.
  - Added a Pending count badge + filter toggle and top-sorted **At-Risk Items Requiring Review** panel (with exact counted vs. expected & `%` delta) inside Manager → Past Audits.

### Pending (Next)
- Store recounts for the historical Dec 14 BON (10 L/kg typo items + corn dog trays) and RSQ (`Молоко` `222,662 мл` typo) counts.

## [1.1.0] - 2026-12-19

**TL;DR:** Made Databricks the sole source of truth for inventory & POs (removing parallel JS calculations), sped up Daily Ledger switching to instant, fixed proxy-mode stock loading, mobile overflow, and Ledger grouping, and protected `packaging_ingredient_id` from being wiped during nightly sync.

### Fixed
- **Corn dog tray PO refills (`Подложка для корн-дога`):** Removed leftover PAT-token guards in `stores-tabular` so `view_store_stock` and `view_stock_stats` load in default proxy mode.
- **Sync data wipe protection:** Updated `scripts/sync_d1_to_databricks_tabular.py` so `dim_ingredients` merges preserve `packaging_ingredient_id` via `COALESCE` instead of overwriting it with `NULL`.
- **Packaging type misclassification:** Guarded `detectProductType` in `packages/inventory-shared/utils/productTypes.js` so packaging items (`подложка`, `контейнер`, etc.) are not auto-classified as finished snacks (`corndogs`/`mochi`).
- **Stores Ledger category grouping:** Fixed left-panel grouping in `stores-tabular` Ledger (was collapsing all items under one `RAW INGREDIENTS` bucket).
- **Mobile horizontal overflow:** Fixed 52px overflow on 390px phone screens in `stores-tabular` header.
- **Proxy status indicator:** Fixed yellow warning dot and amber `"Live data as of"` badge in `stores-tabular` header when connected via proxy without a manual PAT.
- **No 4xx retry hangs:** Stopped `runDatabricksSql` from retrying non-retryable `400/401/403/404` responses.

### Changed
- **Lakehouse-only accounting:** Removed parallel JS fallback loops (`useInventoryCalcs`, `Ledger`, `InventoryLevels`) across `stores-tabular` and `warehouse-tabular`. Databricks views are now the sole source of truth, with automatic view refresh after writes and explicit error/retry notices on failure.
- **Warehouse PO suggestions:** Wired `view_stock_stats` into `warehouse-tabular` for transfer and supplier PO recommendations, and updated `scripts/lakehouse_sql/view_stock_stats.sql` to count WHS production usage (`quantity < 0`) and daily transaction sparklines.

### Performance
- **Instant Daily Ledger switching:** Switched `view_ledger_daily` to a single store-wide background fetch cached by `ingredient_id` (0 ms item switching, 0 extra SQL queries per click).

### Databricks Deploy Notes
1. Re-run `scripts/lakehouse_sql/view_stock_stats.sql` in Databricks.
2. Verify/restore `packaging_ingredient_id = 95` on corn dog rows in `workspace.inventory_tabular.dim_ingredients` (and update `product_type` for `ingredient_id = 95` if still `'corndogs'`).
