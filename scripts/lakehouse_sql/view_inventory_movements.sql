-- view_inventory_movements — canonical non-POS inventory movement stream (Layer 1).
--
-- Single source of truth for ALL non-POS movements:
--   1. Vendor PO receipts: directly from fact_purchase_orders + fact_purchase_order_lines
--      (status IN ('received', 'partially_received'), NOT inter-store transfers).
--   2. Inter-store transfers: directly from fact_purchase_orders + fact_purchase_order_lines
--      (from_store_id IS NOT NULL AND to_store_id IS NOT NULL, status IN ('received',
--      'partially_received')). Emits +qty at to_store_id and -qty at from_store_id.
--   3. Non-PO manual/production transactions: from fact_inventory_transactions EXCLUDING
--      any row whose po_id exists in fact_purchase_orders (keeps PROD-... production batches
--      and ADJ-... manual adjustments while permanently eliminating missing/duplicate
--      shadow transfer rows in fact_inventory_transactions).
--
-- All timestamps are normalized to naive Moscow time (Europe/Moscow) so they align with
-- SBIS POS transactions.datetime and MSK-aligned audit cutoffs.
CREATE OR REPLACE VIEW inventory_tabular.view_inventory_movements (
  store_id,
  ingredient_id,
  event_ts,
  source,
  movement_group,
  qty_change,
  po_id,
  transaction_type)
WITH SCHEMA COMPENSATION
AS WITH po_lines_effective AS (
  SELECT po.po_id, po.store_id, po.from_store_id, po.to_store_id, po.status,
         pol.ingredient_id,
         CASE
           WHEN po.received_at LIKE '%Z'
             THEN CAST(po.received_at AS TIMESTAMP) + INTERVAL 3 HOURS
           WHEN try_cast(po.received_at AS TIMESTAMP) IS NOT NULL
             THEN CAST(po.received_at AS TIMESTAMP)
           ELSE CAST(concat(po.received_date, 'T12:00:00') AS TIMESTAMP)
         END AS event_ts,
         CAST(CASE
           WHEN po.status = 'partially_received'
             THEN COALESCE(pol.received_quantity, 0)
           ELSE COALESCE(pol.received_quantity, pol.ordered_quantity, 0)
         END AS DOUBLE) AS eff_qty
  FROM workspace.inventory_tabular.fact_purchase_orders po
  JOIN workspace.inventory_tabular.fact_purchase_order_lines pol ON pol.po_id = po.po_id
  WHERE po.status IN ('received', 'partially_received')
    AND pol.ingredient_id IS NOT NULL
),
po_receipts AS (
  SELECT store_id, ingredient_id, event_ts,
         'po_receipt' AS source,
         'po_receipt' AS movement_group,
         eff_qty AS qty_change,
         CAST(po_id AS STRING) AS po_id,
         CAST(status AS STRING) AS transaction_type
  FROM po_lines_effective
  WHERE eff_qty > 0
    AND NOT (from_store_id IS NOT NULL AND to_store_id IS NOT NULL)
),
transfers AS (
  SELECT to_store_id AS store_id, ingredient_id, event_ts,
         'transfer_in' AS source,
         'transfer' AS movement_group,
         eff_qty AS qty_change,
         CAST(po_id AS STRING) AS po_id,
         CAST(status AS STRING) AS transaction_type
  FROM po_lines_effective
  WHERE eff_qty > 0
    AND from_store_id IS NOT NULL AND to_store_id IS NOT NULL
  UNION ALL
  SELECT from_store_id AS store_id, ingredient_id, event_ts,
         'transfer_out' AS source,
         'transfer' AS movement_group,
         -eff_qty AS qty_change,
         CAST(po_id AS STRING) AS po_id,
         CAST(status AS STRING) AS transaction_type
  FROM po_lines_effective
  WHERE eff_qty > 0
    AND from_store_id IS NOT NULL AND to_store_id IS NOT NULL
),
tx_manual AS (
  -- Production batches (PROD-...) and manual adjustments (NULL or ADJ-... po_id).
  -- Excludes shadow transfer rows whose po_id exists in fact_purchase_orders.
  SELECT t.store_id, t.ingredient_id,
         CASE
           WHEN t.transaction_timestamp LIKE '%Z'
             THEN CAST(t.transaction_timestamp AS TIMESTAMP) + INTERVAL 3 HOURS
           WHEN try_cast(t.transaction_timestamp AS TIMESTAMP) IS NOT NULL
             THEN CAST(t.transaction_timestamp AS TIMESTAMP)
           ELSE CAST(concat(t.transaction_date, 'T12:00:00') AS TIMESTAMP)
         END AS event_ts,
         'inventory_tx' AS source,
         'tx' AS movement_group,
         CAST(t.quantity AS DOUBLE) AS qty_change,
         CAST(t.po_id AS STRING) AS po_id,
         CAST(t.transaction_type AS STRING) AS transaction_type
  FROM workspace.inventory_tabular.fact_inventory_transactions t
  LEFT JOIN workspace.inventory_tabular.fact_purchase_orders po ON po.po_id = t.po_id
  WHERE po.po_id IS NULL
    AND t.ingredient_id IS NOT NULL
)
SELECT store_id, ingredient_id, event_ts, source, movement_group, qty_change, po_id, transaction_type FROM po_receipts
UNION ALL
SELECT store_id, ingredient_id, event_ts, source, movement_group, qty_change, po_id, transaction_type FROM transfers
UNION ALL
SELECT store_id, ingredient_id, event_ts, source, movement_group, qty_change, po_id, transaction_type FROM tx_manual;
