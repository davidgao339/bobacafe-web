# Changelog

All notable changes to the Bobacafe inventory & PO suite are documented here.
Format follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`).

## [1.1.0] - 2026-12-19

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
