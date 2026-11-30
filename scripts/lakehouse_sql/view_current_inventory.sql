-- view_current_inventory — per store × ingredient current on-hand, view-prioritized.
-- Source of record recovered via SHOW CREATE TABLE 2026-11-15.
--
-- 2026-11-15 (LIVE): the pos_consumption CTE previously joined ONLY
-- recipe_type='retail', so finished goods (mochi/blini — sold-as markers live
-- as all-finished production rows) never depleted between audits (Моти
-- банан-шоколад id=172 at RSQ stayed at its Nov-12 audit count of 5 despite
-- 5 units sold Nov 13-14). The live join now accepts retail rows OR
-- all-finished production rows (sold_as), matched by product NAME.
--
-- product_id revision, 2026-11-15 — DEPLOYED.
-- This file switches the sale bridge to product_id and covers EVERY dim_product
-- product: bronze spelling → gold.dim_product (normalized key, active row
-- preferred) → fact_recipe_ingredients.product_id; (A) retail recipes by
-- product_id; (B) finished direct link — dim_ingredients.item_class='finished'
-- row with the same product_id depletes 1 шт per sale, ONLY when the product
-- has NO retail recipe (retail precedence); (C) recipes with NULL product_id
-- (POS pseudo-products) fall back to a normalized-name match, retail only.
-- Validated read-only vs live over 2026-11-01..15: all diffs are pure gains
-- (finished SKUs + case-drifted drink spellings), no losses, no double paths.
-- Business rule revision: pos_consumption now reads directly from
-- inventory_tabular.view_pos_sales_resolved (single source of truth; POS returns
-- credit inventory back; inherits Path A/B/B_PKG/C/D and hyphen normalization).
-- Deploy by running this file in Databricks (after view_pos_sales_resolved.sql).
CREATE OR REPLACE VIEW inventory_tabular.view_current_inventory (
  store_id,
  store_code,
  store_name,
  ingredient_id,
  ingredient_name,
  unit,
  is_hidden,
  is_warehouse_only,
  last_audit_id,
  last_audit_date,
  audit_quantity,
  net_movement_since_audit,
  pos_consumption_since_audit,
  po_receipts_since_audit,
  current_on_hand,
  current_on_hand_as_of_date,
  item_class,
  product_id)
WITH SCHEMA COMPENSATION
AS WITH latest_audit AS (
  SELECT c.store_id, c.ingredient_id, c.count_quantity, c.audit_id, c.audit_date, h.audit_timestamp,
         ROW_NUMBER() OVER (PARTITION BY c.store_id, c.ingredient_id
                            ORDER BY c.audit_date DESC, c.audit_id DESC) AS rn
  FROM workspace.inventory_tabular.fact_audit_counts c
  JOIN workspace.inventory_tabular.fact_audit_headers h ON h.audit_id = c.audit_id
  WHERE h.status != 'rejected'
),
baseline AS (
  SELECT store_id, ingredient_id, count_quantity, audit_id, audit_date,
         CAST(CASE WHEN audit_timestamp LIKE concat(audit_date, '%')
                   THEN audit_timestamp
                   ELSE concat(audit_date, 'T23:59:59') END AS TIMESTAMP) AS cut_ts
  FROM latest_audit WHERE rn = 1
),
pos_consumption AS (
  SELECT store_id, ingredient_id, event_ts AS pos_ts,
         SUM(consumed_qty) AS consumed_qty
  FROM workspace.inventory_tabular.view_pos_sales_resolved
  GROUP BY store_id, ingredient_id, event_ts
),
po_receipts AS (
  SELECT po.store_id, pol.ingredient_id,
         COALESCE(try_cast(po.received_at AS TIMESTAMP),
                  CAST(concat(po.received_date, 'T12:00:00') AS TIMESTAMP)) AS po_ts,
         COALESCE(pol.received_quantity, pol.ordered_quantity, 0) AS received_qty
  FROM workspace.inventory_tabular.fact_purchase_orders po
  JOIN workspace.inventory_tabular.fact_purchase_order_lines pol ON pol.po_id = po.po_id
  LEFT JOIN (SELECT DISTINCT po_id FROM workspace.inventory_tabular.fact_inventory_transactions
             WHERE po_id IS NOT NULL) tx ON tx.po_id = po.po_id
  WHERE po.status IN ('received', 'partially_received')
    AND tx.po_id IS NULL
    AND NOT (po.from_store_id IS NOT NULL AND po.to_store_id IS NOT NULL)
),
tx_movements AS (
  SELECT b.store_id, b.ingredient_id,
         COALESCE(SUM(CASE
           WHEN CASE WHEN t.transaction_type = 'adjustment' AND t.po_id IS NOT NULL
                     THEN COALESCE(try_cast(po.received_at AS TIMESTAMP),
                                  CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP))
                     ELSE CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP) END > b.cut_ts
           THEN t.quantity END), 0) AS net_movement_since_audit,
         MAX(CASE
           WHEN CASE WHEN t.transaction_type = 'adjustment' AND t.po_id IS NOT NULL
                     THEN COALESCE(try_cast(po.received_at AS TIMESTAMP),
                                  CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP))
                     ELSE CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP) END > b.cut_ts
           THEN CASE WHEN t.transaction_type = 'adjustment' AND t.po_id IS NOT NULL
                     THEN COALESCE(try_cast(po.received_at AS TIMESTAMP),
                                  CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP))
                     ELSE CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP) END
           END) AS last_tx_ts
  FROM baseline b
  LEFT JOIN workspace.inventory_tabular.fact_inventory_transactions t
    ON t.store_id = b.store_id AND t.ingredient_id = b.ingredient_id
  LEFT JOIN workspace.inventory_tabular.fact_purchase_orders po ON po.po_id = t.po_id
  GROUP BY b.store_id, b.ingredient_id
),
pos_movements AS (
  SELECT b.store_id, b.ingredient_id,
         COALESCE(SUM(CASE WHEN p.pos_ts > b.cut_ts THEN p.consumed_qty END), 0) AS pos_consumption_since_audit,
         MAX(CASE WHEN p.pos_ts > b.cut_ts THEN p.pos_ts END) AS last_pos_ts
  FROM baseline b
  LEFT JOIN pos_consumption p
    ON p.store_id = b.store_id AND p.ingredient_id = b.ingredient_id
  GROUP BY b.store_id, b.ingredient_id
),
po_movements AS (
  SELECT b.store_id, b.ingredient_id,
         COALESCE(SUM(CASE WHEN pr.po_ts > b.cut_ts THEN pr.received_qty END), 0) AS po_receipts_since_audit,
         MAX(CASE WHEN pr.po_ts > b.cut_ts THEN pr.po_ts END) AS last_po_ts
  FROM baseline b
  LEFT JOIN po_receipts pr
    ON pr.store_id = b.store_id AND pr.ingredient_id = b.ingredient_id
  GROUP BY b.store_id, b.ingredient_id
)
SELECT
  b.store_id,
  s.store_code,
  s.store_name,
  b.ingredient_id,
  i.ingredient_name,
  i.unit,
  i.is_hidden,
  i.is_warehouse_only,
  b.audit_id AS last_audit_id,
  b.audit_date AS last_audit_date,
  b.count_quantity AS audit_quantity,
  tx.net_movement_since_audit,
  pos.pos_consumption_since_audit,
  po.po_receipts_since_audit,
  b.count_quantity + tx.net_movement_since_audit - pos.pos_consumption_since_audit + po.po_receipts_since_audit AS current_on_hand,
  CAST(COALESCE(GREATEST(tx.last_tx_ts, pos.last_pos_ts, po.last_po_ts), CAST(b.audit_date AS TIMESTAMP)) AS DATE) AS current_on_hand_as_of_date,
  i.item_class AS item_class,
  i.product_id AS product_id
FROM baseline b
JOIN workspace.inventory_tabular.dim_stores s ON s.store_id = b.store_id
JOIN workspace.inventory_tabular.dim_ingredients i ON i.ingredient_id = b.ingredient_id
JOIN tx_movements tx ON tx.store_id = b.store_id AND tx.ingredient_id = b.ingredient_id
JOIN pos_movements pos ON pos.store_id = b.store_id AND pos.ingredient_id = b.ingredient_id
JOIN po_movements po ON po.store_id = b.store_id AND po.ingredient_id = b.ingredient_id
-- Only active stores belong in "current" inventory; closed stores' closing stock stays in the base tables
WHERE s.is_active
