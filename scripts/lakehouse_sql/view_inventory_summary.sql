-- view_inventory_summary — single flat Layer 2 source of truth for on-hand stock,
-- 14-day consumption, variance windows, and PO refill suggestions.
--
-- Replaces the duplicated multi-scan logic previously split across view_current_inventory
-- and view_stock_stats. Reads ONLY Layer 1 primitives (view_pos_sales_resolved +
-- view_inventory_movements) plus audit/dim base tables.
--
-- Key fixes baked in:
--   - MSK-aligned audit cutoffs: audit_timestamp ending in 'Z' (UTC) is shifted +3h to
--     Europe/Moscow so it aligns with naive MSK POS transactions.datetime.
--   - Transfers & POs read exclusively from view_inventory_movements (zero missing/duplicate
--     partially_received transfer rows).
--   - Production consumption (quantity < 0) counted cleanly in consumed_tx_14d & sparklines.
CREATE OR REPLACE VIEW inventory_tabular.view_inventory_summary (
  store_id,
  store_code,
  store_name,
  ingredient_id,
  ingredient_name,
  unit,
  item_class,
  product_id,
  is_warehouse_only,
  is_hidden,
  last_audit_id,
  last_audit_date,
  last_audit_count,
  prev_audit_date,
  prev_audit_count,
  transfers_since_audit,
  other_tx_since_audit,
  net_movement_since_audit,
  pos_consumption_since_audit,
  po_receipts_since_audit,
  current_on_hand,
  current_on_hand_as_of_date,
  consumed_sales_14d,
  consumed_tx_14d,
  consumed_14d,
  daily_avg,
  consumed_daily_14d,
  sales_consumption_window,
  direct_consumption_window,
  adj_delta_window,
  transfer_net_window,
  po_in_window,
  expected_at_audit,
  actual_consumed,
  unexplained_variance,
  variance_pct,
  days_left,
  order_qty_raw)
WITH SCHEMA COMPENSATION
AS WITH audits_raw AS (
  SELECT c.store_id, c.ingredient_id, c.count_quantity, c.audit_id, c.audit_date,
         CASE
           WHEN raw_ts_msk IS NOT NULL AND CAST(raw_ts_msk AS DATE) = CAST(c.audit_date AS DATE)
             THEN raw_ts_msk
           ELSE CAST(concat(c.audit_date, 'T23:59:59') AS TIMESTAMP)
         END AS cut_ts
  FROM (
    SELECT c.store_id, c.ingredient_id, c.count_quantity, c.audit_id, c.audit_date,
           CASE
             WHEN h.audit_timestamp LIKE '%Z'
               THEN CAST(h.audit_timestamp AS TIMESTAMP) + INTERVAL 3 HOURS
             ELSE try_cast(h.audit_timestamp AS TIMESTAMP)
           END AS raw_ts_msk
    FROM workspace.inventory_tabular.fact_audit_counts c
    JOIN workspace.inventory_tabular.fact_audit_headers h ON h.audit_id = c.audit_id
    WHERE h.status = 'approved'
  ) c
),
audits AS (
  SELECT store_id, ingredient_id, count_quantity, audit_id, audit_date, cut_ts,
         ROW_NUMBER() OVER (
           PARTITION BY store_id, ingredient_id
           ORDER BY audit_date DESC, cut_ts DESC, audit_id DESC
         ) AS rn
  FROM audits_raw
),
audited_baseline AS (
  SELECT store_id, ingredient_id, count_quantity, audit_id, audit_date, cut_ts
  FROM audits WHERE rn = 1
),
pos_events AS (
  SELECT store_id, ingredient_id, event_ts AS pos_ts, date,
         SUM(consumed_qty) AS consumed_qty
  FROM workspace.inventory_tabular.view_pos_sales_resolved
  GROUP BY store_id, ingredient_id, event_ts, date
),
-- Synthesize a 0-count baseline anchor for store × ingredient pairs that have movements
-- but have never been audited, matching view_inventory_events_last_audit.
unaudited_pairs AS (
  SELECT store_id, ingredient_id,
         CAST(0.0 AS DOUBLE) AS count_quantity,
         'INIT' AS audit_id,
         CAST(MIN(event_ts) AS DATE) AS audit_date,
         MIN(event_ts) - INTERVAL 1 SECOND AS cut_ts
  FROM (
    SELECT store_id, ingredient_id, pos_ts AS event_ts FROM pos_events
    UNION ALL
    SELECT store_id, ingredient_id, event_ts FROM workspace.inventory_tabular.view_inventory_movements
  ) m
  WHERE store_id IS NOT NULL AND ingredient_id IS NOT NULL AND event_ts IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM audited_baseline a
      WHERE a.store_id = m.store_id AND a.ingredient_id = m.ingredient_id
    )
  GROUP BY store_id, ingredient_id
),
baseline AS (
  SELECT store_id, ingredient_id, count_quantity, audit_id, audit_date, cut_ts FROM audited_baseline
  UNION ALL
  SELECT store_id, ingredient_id, count_quantity, audit_id, audit_date, cut_ts FROM unaudited_pairs
),
-- Post-audit non-POS movements from canonical Layer 1 view_inventory_movements
mov_since AS (
  SELECT b.store_id, b.ingredient_id,
         COALESCE(SUM(CASE WHEN m.event_ts > b.cut_ts AND m.movement_group = 'transfer'   THEN m.qty_change END), 0.0) AS transfers_since_audit,
         COALESCE(SUM(CASE WHEN m.event_ts > b.cut_ts AND m.movement_group = 'tx'         THEN m.qty_change END), 0.0) AS other_tx_since_audit,
         COALESCE(SUM(CASE WHEN m.event_ts > b.cut_ts AND m.movement_group IN ('transfer', 'tx') THEN m.qty_change END), 0.0) AS net_movement_since_audit,
         COALESCE(SUM(CASE WHEN m.event_ts > b.cut_ts AND m.movement_group = 'po_receipt' THEN m.qty_change END), 0.0) AS po_receipts_since_audit,
         MAX(CASE WHEN m.event_ts > b.cut_ts THEN m.event_ts END) AS last_mov_ts
  FROM baseline b
  LEFT JOIN workspace.inventory_tabular.view_inventory_movements m
    ON m.store_id = b.store_id AND m.ingredient_id = b.ingredient_id
  GROUP BY b.store_id, b.ingredient_id
),
pos_since AS (
  SELECT b.store_id, b.ingredient_id,
         COALESCE(SUM(CASE WHEN p.pos_ts > b.cut_ts THEN p.consumed_qty END), 0.0) AS pos_consumption_since_audit,
         MAX(CASE WHEN p.pos_ts > b.cut_ts THEN p.pos_ts END) AS last_pos_ts
  FROM baseline b
  LEFT JOIN pos_events p
    ON p.store_id = b.store_id AND p.ingredient_id = b.ingredient_id
  GROUP BY b.store_id, b.ingredient_id
),
w14 AS (
  SELECT to_date, date_add(to_date, -14) AS from_date FROM (
    SELECT CAST(COALESCE(MAX(CAST(date AS DATE)), current_date()) AS DATE) AS to_date
    FROM workspace.default.transactions
    WHERE (COALESCE(is_return, FALSE) AND qty != 0)
       OR (NOT COALESCE(is_return, FALSE) AND qty > 0)
  )
),
sales_daily AS (
  SELECT store_id, ingredient_id, date, SUM(consumed_qty) AS consumed_qty
  FROM pos_events
  GROUP BY store_id, ingredient_id, date
),
sales14 AS (
  SELECT s.store_id, s.ingredient_id, ROUND(SUM(s.consumed_qty), 1) AS consumed_sales_14d
  FROM sales_daily s CROSS JOIN w14
  WHERE s.date > w14.from_date AND s.date <= w14.to_date
  GROUP BY s.store_id, s.ingredient_id
),
dates14 AS (
  SELECT explode(sequence(date_add(w14.to_date, -13), w14.to_date)) AS d FROM w14
),
-- Direct/production usage (excluding adjustments & transfers) over 14d spine
tx_daily14 AS (
  SELECT m.store_id, m.ingredient_id, CAST(m.event_ts AS DATE) AS d,
         SUM(CASE WHEN m.transaction_type = 'production'
                  THEN CASE WHEN m.qty_change < 0 THEN -m.qty_change ELSE 0.0 END
                  ELSE m.qty_change END) AS consumed_qty
  FROM workspace.inventory_tabular.view_inventory_movements m
  CROSS JOIN w14
  WHERE m.movement_group = 'tx'
    AND m.transaction_type != 'adjustment'
    AND CAST(m.event_ts AS DATE) > w14.from_date
    AND CAST(m.event_ts AS DATE) <= w14.to_date
  GROUP BY m.store_id, m.ingredient_id, CAST(m.event_ts AS DATE)
),
daily14 AS (
  SELECT b.store_id, b.ingredient_id,
         array_sort(collect_list(named_struct(
           'd', dates14.d,
           'v', COALESCE(dd.consumed_qty, 0.0) + COALESCE(td.consumed_qty, 0.0)
         ))) AS arr
  FROM baseline b
  CROSS JOIN dates14
  LEFT JOIN sales_daily dd ON dd.store_id = b.store_id AND dd.ingredient_id = b.ingredient_id AND dd.date = dates14.d
  LEFT JOIN tx_daily14  td ON td.store_id = b.store_id AND td.ingredient_id = b.ingredient_id AND td.d    = dates14.d
  GROUP BY b.store_id, b.ingredient_id
),
prev_audit_prior_day AS (
  -- Pick the latest approved audit on a strictly earlier audit_date than rn=1,
  -- so historical same-day duplicate audits never collapse the variance window to 0.
  SELECT store_id, ingredient_id, audit_date, cut_ts, count_quantity FROM (
    SELECT a1.store_id, a1.ingredient_id, a2.audit_date, a2.cut_ts, a2.count_quantity,
           ROW_NUMBER() OVER (
             PARTITION BY a1.store_id, a1.ingredient_id
             ORDER BY a2.audit_date DESC, a2.cut_ts DESC, a2.audit_id DESC
           ) AS prn
    FROM audits a1
    JOIN audits a2
      ON a2.store_id = a1.store_id
     AND a2.ingredient_id = a1.ingredient_id
     AND a2.audit_date < a1.audit_date
    WHERE a1.rn = 1
  ) x WHERE prn = 1
),
win AS (
  SELECT b.store_id, b.ingredient_id,
         CAST(COALESCE(o.audit_date, '0000-01-01') AS DATE) AS open_date,
         o.cut_ts AS open_ts,
         o.count_quantity AS open_count,
         CAST(c.audit_date AS DATE) AS close_date,
         c.cut_ts AS close_ts,
         c.count_quantity AS close_count
  FROM baseline b
  LEFT JOIN prev_audit_prior_day o ON o.store_id = b.store_id AND o.ingredient_id = b.ingredient_id
  LEFT JOIN audits c ON c.store_id = b.store_id AND c.ingredient_id = b.ingredient_id AND c.rn = 1
),
mov_win AS (
  SELECT m.store_id, m.ingredient_id,
         ROUND(SUM(CASE WHEN m.movement_group = 'tx' AND m.transaction_type != 'adjustment'
                         AND CAST(m.event_ts AS DATE) > w14.from_date
                         AND CAST(m.event_ts AS DATE) <= w14.to_date
                        THEN CASE WHEN m.transaction_type = 'production'
                                  THEN CASE WHEN m.qty_change < 0 THEN -m.qty_change ELSE 0.0 END
                                  ELSE m.qty_change END
                        ELSE 0.0 END), 1) AS consumed_tx_14d,
         ROUND(SUM(CASE WHEN m.movement_group = 'tx' AND m.transaction_type != 'adjustment'
                         AND win.open_ts IS NOT NULL AND m.event_ts > win.open_ts AND m.event_ts <= win.close_ts
                        THEN CASE WHEN m.transaction_type = 'production'
                                  THEN CASE WHEN m.qty_change < 0 THEN -m.qty_change ELSE 0.0 END
                                  ELSE m.qty_change END
                        ELSE 0.0 END), 1) AS direct_consumption_window,
         ROUND(SUM(CASE WHEN m.movement_group = 'tx' AND m.transaction_type = 'adjustment'
                         AND win.open_ts IS NOT NULL AND m.event_ts > win.open_ts AND m.event_ts <= win.close_ts
                        THEN m.qty_change ELSE 0.0 END), 1) AS adj_delta_window,
         ROUND(SUM(CASE WHEN m.movement_group = 'transfer'
                         AND win.open_ts IS NOT NULL AND m.event_ts > win.open_ts AND m.event_ts <= win.close_ts
                        THEN m.qty_change ELSE 0.0 END), 1) AS transfer_net_window,
         ROUND(SUM(CASE WHEN m.movement_group = 'po_receipt'
                         AND win.open_ts IS NOT NULL AND m.event_ts > win.open_ts AND m.event_ts <= win.close_ts
                        THEN m.qty_change ELSE 0.0 END), 1) AS po_in_window
  FROM workspace.inventory_tabular.view_inventory_movements m
  JOIN win ON win.store_id = m.store_id AND win.ingredient_id = m.ingredient_id
  CROSS JOIN w14
  WHERE CAST(m.event_ts AS DATE) >= LEAST(w14.from_date, win.open_date)
    AND CAST(m.event_ts AS DATE) <= GREATEST(w14.to_date, COALESCE(win.close_date, w14.to_date))
  GROUP BY m.store_id, m.ingredient_id
),
sales_win AS (
  SELECT p.store_id, p.ingredient_id,
         SUM(CASE WHEN win.open_ts IS NOT NULL AND p.pos_ts > win.open_ts AND p.pos_ts <= win.close_ts
                  THEN p.consumed_qty ELSE 0.0 END) AS sales_consumption_window
  FROM pos_events p
  JOIN win ON win.store_id = p.store_id AND win.ingredient_id = p.ingredient_id
  GROUP BY p.store_id, p.ingredient_id
)
SELECT
  b.store_id,
  s.store_code,
  s.store_name,
  b.ingredient_id,
  i.ingredient_name,
  i.unit,
  i.item_class,
  i.product_id,
  i.is_warehouse_only,
  i.is_hidden,
  b.audit_id AS last_audit_id,
  b.audit_date AS last_audit_date,
  b.count_quantity AS last_audit_count,
  win.open_date AS prev_audit_date,
  win.open_count AS prev_audit_count,
  mv.transfers_since_audit,
  mv.other_tx_since_audit,
  mv.net_movement_since_audit,
  ps.pos_consumption_since_audit,
  mv.po_receipts_since_audit,
  (b.count_quantity + mv.net_movement_since_audit - ps.pos_consumption_since_audit + mv.po_receipts_since_audit) AS current_on_hand,
  CAST(COALESCE(GREATEST(mv.last_mov_ts, ps.last_pos_ts), CAST(b.audit_date AS TIMESTAMP)) AS DATE) AS current_on_hand_as_of_date,
  s14.consumed_sales_14d,
  mw.consumed_tx_14d,
  GREATEST(0.0, ROUND(COALESCE(s14.consumed_sales_14d, 0.0) + COALESCE(mw.consumed_tx_14d, 0.0), 1)) AS consumed_14d,
  GREATEST(0.0, ROUND((COALESCE(s14.consumed_sales_14d, 0.0) + COALESCE(mw.consumed_tx_14d, 0.0)) / 14.0, 2)) AS daily_avg,
  transform(d14.arr, x -> x.v) AS consumed_daily_14d,
  ROUND(COALESCE(sw.sales_consumption_window, 0.0), 1) AS sales_consumption_window,
  mw.direct_consumption_window,
  mw.adj_delta_window,
  mw.transfer_net_window,
  mw.po_in_window,
  CASE WHEN win.open_count IS NULL THEN NULL
       ELSE ROUND(win.open_count + COALESCE(mw.po_in_window, 0.0)
                  + COALESCE(mw.transfer_net_window, 0.0)
                  + COALESCE(mw.adj_delta_window, 0.0)
                  - COALESCE(sw.sales_consumption_window, 0.0)
                  - COALESCE(mw.direct_consumption_window, 0.0), 1) END AS expected_at_audit,
  CASE WHEN win.open_count IS NULL THEN NULL
       ELSE ROUND(win.open_count - win.close_count + COALESCE(mw.po_in_window, 0.0)
                  + COALESCE(mw.transfer_net_window, 0.0)
                  + COALESCE(mw.adj_delta_window, 0.0), 1) END AS actual_consumed,
  CASE WHEN win.open_count IS NULL THEN NULL
       ELSE ROUND(win.open_count - win.close_count + COALESCE(mw.po_in_window, 0.0)
                  + COALESCE(mw.transfer_net_window, 0.0)
                  + COALESCE(mw.adj_delta_window, 0.0)
                  - COALESCE(sw.sales_consumption_window, 0.0)
                  - COALESCE(mw.direct_consumption_window, 0.0), 1) END AS unexplained_variance,
  CASE WHEN win.open_count IS NULL
            OR (COALESCE(sw.sales_consumption_window, 0.0) + COALESCE(mw.direct_consumption_window, 0.0)) <= 0
       THEN 0.0
       ELSE ROUND((win.open_count - win.close_count + COALESCE(mw.po_in_window, 0.0)
                  + COALESCE(mw.transfer_net_window, 0.0)
                  + COALESCE(mw.adj_delta_window, 0.0)
                  - COALESCE(sw.sales_consumption_window, 0.0)
                  - COALESCE(mw.direct_consumption_window, 0.0))
                  / (COALESCE(sw.sales_consumption_window, 0.0) + COALESCE(mw.direct_consumption_window, 0.0)) * 100.0, 1) END AS variance_pct,
  CASE WHEN (COALESCE(s14.consumed_sales_14d, 0.0) + COALESCE(mw.consumed_tx_14d, 0.0)) / 14.0 > 0
       THEN ROUND((b.count_quantity + mv.net_movement_since_audit - ps.pos_consumption_since_audit + mv.po_receipts_since_audit)
                  / ((COALESCE(s14.consumed_sales_14d, 0.0) + COALESCE(mw.consumed_tx_14d, 0.0)) / 14.0), 1) END AS days_left,
  ROUND(GREATEST(0.0, COALESCE(s14.consumed_sales_14d, 0.0) + COALESCE(mw.consumed_tx_14d, 0.0)) * 1.05
        - (b.count_quantity + mv.net_movement_since_audit - ps.pos_consumption_since_audit + mv.po_receipts_since_audit), 1) AS order_qty_raw
FROM baseline b
JOIN workspace.inventory_tabular.dim_stores s ON s.store_id = b.store_id
JOIN workspace.inventory_tabular.dim_ingredients i ON i.ingredient_id = b.ingredient_id
JOIN mov_since mv ON mv.store_id = b.store_id AND mv.ingredient_id = b.ingredient_id
JOIN pos_since ps ON ps.store_id = b.store_id AND ps.ingredient_id = b.ingredient_id
LEFT JOIN win ON win.store_id = b.store_id AND win.ingredient_id = b.ingredient_id
LEFT JOIN sales14 s14 ON s14.store_id = b.store_id AND s14.ingredient_id = b.ingredient_id
LEFT JOIN daily14 d14 ON d14.store_id = b.store_id AND d14.ingredient_id = b.ingredient_id
LEFT JOIN mov_win mw ON mw.store_id = b.store_id AND mw.ingredient_id = b.ingredient_id
LEFT JOIN sales_win sw ON sw.store_id = b.store_id AND sw.ingredient_id = b.ingredient_id
WHERE s.is_active;
